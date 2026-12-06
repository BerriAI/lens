pub(crate) mod validation;

use crate::{
    auth,
    datasets::validation as body_validation,
    error::{InvestigationError, SignalError},
    routing::PublicRoutes,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, Method},
    routing::{get, post},
};
use chrono::{TimeDelta, Utc};
use lens_auth::{Authentication, SessionRepository};
use lens_contract::{
    auth::Role,
    feedback::{TraceFeedbackRequest, TraceIdentity},
    signals::{SignalConfig, SignalFlag, SignalOverview, TraceSignalStatus, TraceSignals},
};
use lens_signals::{SignalRepository, trace_signals};
use std::{collections::BTreeMap, sync::Arc};

use crate::models::ModelCatalog;

struct App<R, S, M> {
    authentication: Arc<Authentication<R>>,
    repository: S,
    models: M,
}

pub fn router<R, S>(
    authentication: Arc<Authentication<R>>,
    repository: S,
    models: Vec<String>,
) -> Router
where
    R: SessionRepository + 'static,
    S: SignalRepository + 'static,
{
    with_catalog(
        authentication,
        repository,
        models
            .into_iter()
            .map(|model_group| lens_contract::activity::AnalysisModelInfo {
                model_group,
                providers: Vec::new(),
                mode: "evaluation".into(),
                supported_openai_params: None,
            })
            .collect::<Vec<_>>(),
    )
}

pub fn with_catalog<R, S, M>(
    authentication: Arc<Authentication<R>>,
    repository: S,
    models: M,
) -> Router
where
    R: SessionRepository + 'static,
    S: SignalRepository + 'static,
    M: ModelCatalog,
{
    Router::new()
        .admin_route(
            &authentication,
            "/signals",
            get(read::<R, S, M>).put(save::<R, S, M>),
        )
        .admin_route(
            &authentication,
            "/signals/overview",
            get(overview::<R, S, M>),
        )
        .admin_route(&authentication, "/traces/signals", post(traces::<R, S, M>))
        .layer(DefaultBodyLimit::max(crate::routing::MAX_REQUEST_BYTES))
        .layer(axum::middleware::from_fn(
            crate::routing::redirect_trailing_slash,
        ))
        .with_state(Arc::new(App {
            authentication,
            repository,
            models,
        }))
}

pub(crate) fn authorize(role: Role, write: bool) -> Result<(), InvestigationError> {
    match (role, write) {
        (Role::ProxyAdmin, _) | (Role::ProxyAdminViewer, false) => Ok(()),
        (_, true) => Err(InvestigationError::ForbiddenWrite),
        (_, false) => Err(InvestigationError::ForbiddenRead),
    }
}

async fn read<R: SessionRepository, S: SignalRepository, M: ModelCatalog>(
    State(app): State<Arc<App<R, S, M>>>,
    headers: HeaderMap,
    method: Method,
) -> Result<Json<SignalConfig>, SignalError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    authorize(identity.user_role, false)?;
    Ok(Json(app.repository.get_config().await?))
}

async fn save<R: SessionRepository, S: SignalRepository, M: ModelCatalog>(
    State(app): State<Arc<App<R, S, M>>>,
    headers: HeaderMap,
    method: Method,
    body: Bytes,
) -> Result<Json<SignalConfig>, SignalError> {
    let parsed = body_validation::parse_body(&body, &headers)?;
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let config: SignalConfig = body_validation::request(
        parsed,
        body_validation::Model::Signals(validation::Model::Config),
    )?;
    authorize(identity.user_role, true)?;
    let models = app.models.model_groups();
    if std::iter::once(config.model.as_str())
        .chain(
            config
                .signals
                .iter()
                .filter_map(|signal| signal.model.as_deref()),
        )
        .filter(|model| !model.is_empty())
        .any(|requested| {
            !models.iter().any(|model| {
                (lens_contract::activity::is_decisions_mode(&model.mode) || model.mode == "chat")
                    && model.model_group == requested
            })
        })
    {
        return Err(SignalError::Model);
    }
    app.repository.save_config(&config).await?;
    Ok(Json(config))
}

async fn overview<R: SessionRepository, S: SignalRepository, M: ModelCatalog>(
    State(app): State<Arc<App<R, S, M>>>,
    headers: HeaderMap,
    method: Method,
) -> Result<Json<SignalOverview>, SignalError> {
    const LIMIT: u32 = 500;
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    authorize(identity.user_role, false)?;
    let since = Utc::now() - TimeDelta::hours(24);
    let config = app.repository.get_config().await?;
    let rows = if lens_signals::enabled(&config) {
        app.repository
            .recent_results(&config, since, LIMIT + 1)
            .await?
    } else {
        Vec::new()
    };
    let mut result = SignalOverview {
        since,
        limit: LIMIT,
        truncated: rows.len() > LIMIT as usize,
        evaluated: 0,
        failed: 0,
        partial: 0,
        matches: Vec::new(),
    };
    for row in rows.iter().take(LIMIT as usize) {
        let trace = TraceIdentity {
            trace_id: row.trace_id.clone(),
            trace_ref: row.trace_ref.clone(),
        };
        let signals = trace_signals(&trace, Some(row), &config)?;
        match signals.status {
            TraceSignalStatus::Classified => {
                result.evaluated += 1;
                result.partial += u32::from(signals.partial);
                if !signals.flags.is_empty() {
                    result.matches.push(TraceSignals {
                        flags: signals
                            .flags
                            .into_iter()
                            .map(|flag| SignalFlag {
                                evidence: None,
                                ..flag
                            })
                            .collect(),
                        ..signals
                    });
                }
            }
            TraceSignalStatus::Failed => result.failed += 1,
            TraceSignalStatus::Pending | TraceSignalStatus::Unclassified => (),
        }
    }
    Ok(Json(result))
}

async fn traces<R: SessionRepository, S: SignalRepository, M: ModelCatalog>(
    State(app): State<Arc<App<R, S, M>>>,
    headers: HeaderMap,
    method: Method,
    body: Bytes,
) -> Result<Json<Vec<TraceSignals>>, SignalError> {
    let parsed = body_validation::parse_body(&body, &headers)?;
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let request: TraceFeedbackRequest = body_validation::request(
        parsed,
        body_validation::Model::Feedback(crate::feedback::validation::Model::Summary),
    )?;
    authorize(identity.user_role, false)?;
    Ok(Json(
        read_trace_signals(&app.repository, &request.traces).await?,
    ))
}

pub async fn read_trace_signals<S: SignalRepository>(
    repository: &S,
    traces: &[TraceIdentity],
) -> Result<Vec<TraceSignals>, SignalError> {
    let config = repository.get_config().await?;
    let existing = repository.traces(traces).await?;
    let rows: BTreeMap<_, _> = existing
        .iter()
        .map(|row| ((row.trace_id.as_str(), row.trace_ref.as_str()), row))
        .collect();
    traces
        .iter()
        .map(|trace| {
            trace_signals(
                trace,
                rows.get(&(trace.trace_id.as_str(), trace.trace_ref.as_str()))
                    .copied(),
                &config,
            )
        })
        .collect::<Result<_, _>>()
        .map_err(Into::into)
}
