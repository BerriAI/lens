use crate::routing::PublicRoutes;
mod json_diagnostics;
pub(crate) mod validation;

use std::sync::Arc;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, RawQuery, State},
    http::{HeaderMap, Method, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::Utc;
use lens_auth::{Authentication, SessionRepository};
use lens_contract::{
    auth::{Identity, Role},
    datasets::{
        BuildRequest, BuildResult, Dataset, DatasetCreate, DatasetSummary, EvalCases, RevisionSave,
    },
};
use lens_datasets::{
    DatasetReader, DatasetRepository, Limits, Scope, build_cases, can_access, export_jsonl,
    included_cases, revision_cases, revision_problem,
};
use sha2::{Digest, Sha256};

use crate::{auth, error::DatasetError};

#[derive(Clone, Copy, Debug)]
pub struct DatasetConfig {
    pub limits: Limits,
    pub trace_retry_after_seconds: i64,
}

impl Default for DatasetConfig {
    fn default() -> Self {
        Self {
            limits: Limits::default(),
            trace_retry_after_seconds: 2,
        }
    }
}

struct App<R, D, B> {
    authentication: Arc<Authentication<R>>,
    datasets: D,
    reader: B,
    config: DatasetConfig,
}

pub fn router<R, D, B>(
    authentication: Arc<Authentication<R>>,
    datasets: D,
    reader: B,
    config: DatasetConfig,
) -> Router
where
    R: SessionRepository + 'static,
    D: DatasetRepository + 'static,
    B: DatasetReader + 'static,
{
    Router::new()
        .admin_route(
            &authentication,
            "/datasets",
            get(list::<R, D, B>).post(create::<R, D, B>),
        )
        .sdk_admin_route(&authentication, "/datasets", get(list::<R, D, B>))
        .sdk_admin_route(
            &authentication,
            "/datasets/{dataset_id}",
            get(read::<R, D, B>),
        )
        .admin_route(&authentication, "/datasets/build", post(build::<R, D, B>))
        .admin_route(
            &authentication,
            "/datasets/{dataset_id}",
            get(read::<R, D, B>),
        )
        .admin_route(
            &authentication,
            "/datasets/{dataset_id}/revisions",
            post(save::<R, D, B>),
        )
        .admin_route(
            &authentication,
            "/datasets/{dataset_id}/export",
            get(export::<R, D, B>),
        )
        .admin_route(
            &authentication,
            "/datasets/{dataset_id}/revisions/{revision}/cases",
            get(cases::<R, D, B>),
        )
        .layer(DefaultBodyLimit::max(crate::routing::MAX_REQUEST_BYTES))
        .layer(axum::middleware::from_fn(
            crate::routing::redirect_trailing_slash,
        ))
        .with_state(Arc::new(App {
            authentication,
            datasets,
            reader,
            config,
        }))
}

fn user_scope(identity: &Identity, write: bool) -> Result<Scope, DatasetError> {
    if write && identity.user_role != Role::ProxyAdmin {
        return Err(DatasetError::ForbiddenWrite);
    }
    if matches!(
        identity.user_role,
        Role::ProxyAdmin | Role::ProxyAdminViewer
    ) {
        return Ok(Scope {
            all_teams: true,
            ..Scope::default()
        });
    }
    Err(DatasetError::ForbiddenRead)
}

async fn get_dataset<D: DatasetRepository>(
    datasets: &D,
    id: &str,
    scope: &Scope,
    revision: Option<i64>,
) -> Result<Dataset, DatasetError> {
    datasets
        .get(id, revision)
        .await?
        .filter(|dataset| {
            can_access(
                scope,
                &Scope {
                    team_id: dataset.team_id.clone(),
                    ..Scope::default()
                },
            )
        })
        .ok_or(DatasetError::NotFound)
}

async fn list<R: SessionRepository, D: DatasetRepository, B: DatasetReader>(
    State(app): State<Arc<App<R, D, B>>>,
    headers: HeaderMap,
    method: Method,
) -> Result<Json<Vec<DatasetSummary>>, DatasetError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let scope = user_scope(&identity, false)?;
    let summaries = app
        .datasets
        .summaries()
        .await?
        .into_iter()
        .filter(|entry| {
            can_access(
                &scope,
                &Scope {
                    team_id: entry.team_id.clone(),
                    ..Scope::default()
                },
            )
        })
        .map(|entry| entry.summary)
        .collect();
    Ok(Json(summaries))
}

async fn create<R: SessionRepository, D: DatasetRepository, B: DatasetReader>(
    State(app): State<Arc<App<R, D, B>>>,
    headers: HeaderMap,
    method: Method,
    body: Bytes,
) -> Result<Json<Dataset>, DatasetError> {
    let parsed = validation::parse_body(&body, &headers)?;
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let request: DatasetCreate = validation::request(parsed, validation::Model::Create)?;
    user_scope(&identity, true)?;
    let cases = revision_cases(&request.cases);
    if let Some(problem) = revision_problem(&cases, app.config.limits) {
        return Err(problem.into());
    }
    let now = Utc::now();
    let team = identity.team_id.unwrap_or_default();
    let user = identity.user_id.unwrap_or_default();
    let id = match &request.upload_id {
        Some(key) => format!(
            "upload-{:x}",
            Sha256::digest(serde_json::json!([team, user, key]).to_string())
        ),
        None => uuid::Uuid::new_v4().to_string(),
    };
    let dataset = Dataset {
        id,
        name: request.name,
        agent_name: request.agent_name,
        team_id: team,
        created_at: now,
        revision: i64::from(!cases.is_empty() || request.upload_id.is_some()),
        created_by: user,
        cases,
    };
    if !app.datasets.insert(&dataset, now).await? {
        if request.upload_id.is_some()
            && let Some(existing) = app
                .datasets
                .get(&dataset.id, Some(dataset.revision))
                .await?
            && existing.name == dataset.name
            && existing.cases == dataset.cases
            && existing.agent_name == dataset.agent_name
            && existing.created_by == dataset.created_by
            && existing.team_id == dataset.team_id
        {
            return Ok(Json(existing));
        }
        return Err(DatasetError::AlreadyExists);
    }
    Ok(Json(dataset))
}

async fn build<R: SessionRepository, D: DatasetRepository, B: DatasetReader>(
    State(app): State<Arc<App<R, D, B>>>,
    headers: HeaderMap,
    method: Method,
    body: Bytes,
) -> Result<Json<BuildResult>, DatasetError> {
    let parsed = validation::parse_body(&body, &headers)?;
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let request: BuildRequest = validation::request(parsed, validation::Model::Build)?;
    let scope = user_scope(&identity, false)?;
    let existing = if request.dataset_id.is_empty() {
        Vec::new()
    } else {
        get_dataset(&app.datasets, &request.dataset_id, &scope, None)
            .await?
            .cases
    };
    let result = build_cases(&request, &app.reader, &existing, &scope, app.config.limits)
        .await
        .map_err(|source| DatasetError::Read {
            source,
            retry_after_seconds: app.config.trace_retry_after_seconds,
        })?;
    Ok(Json(result))
}

async fn read<R: SessionRepository, D: DatasetRepository, B: DatasetReader>(
    State(app): State<Arc<App<R, D, B>>>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    method: Method,
) -> Result<Json<Dataset>, DatasetError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let revision = validation::revision_query(query.as_deref())?;
    let scope = user_scope(&identity, false)?;
    let revision = revision
        .map(|revision| revision.exact().ok_or(DatasetError::NotFound))
        .transpose()?;
    Ok(Json(
        get_dataset(&app.datasets, &id, &scope, revision).await?,
    ))
}

async fn save<R: SessionRepository, D: DatasetRepository, B: DatasetReader>(
    State(app): State<Arc<App<R, D, B>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    method: Method,
    body: Bytes,
) -> Result<Json<Dataset>, DatasetError> {
    let parsed = validation::parse_body(&body, &headers)?;
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let (request, base_revision): (RevisionSave, _) = validation::revision_request(parsed)?;
    let latest = get_dataset(&app.datasets, &id, &user_scope(&identity, true)?, None).await?;
    if base_revision.exact() != Some(latest.revision) {
        return Err(DatasetError::Changed);
    }
    let cases = revision_cases(&request.cases);
    if let Some(problem) = revision_problem(&cases, app.config.limits) {
        return Err(problem.into());
    }
    let saved = Dataset {
        revision: latest
            .revision
            .checked_add(1)
            .ok_or(DatasetError::Changed)?,
        cases,
        created_by: identity.user_id.unwrap_or_default(),
        ..latest
    };
    if !app.datasets.insert(&saved, Utc::now()).await? {
        return Err(DatasetError::Changed);
    }
    Ok(Json(saved))
}

async fn export<R: SessionRepository, D: DatasetRepository, B: DatasetReader>(
    State(app): State<Arc<App<R, D, B>>>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    method: Method,
) -> Result<Response, DatasetError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let revision = validation::revision_query(query.as_deref())?;
    let scope = user_scope(&identity, false)?;
    let revision = revision
        .map(|revision| revision.exact().ok_or(DatasetError::NotFound))
        .transpose()?;
    let dataset = get_dataset(&app.datasets, &id, &scope, revision).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/x-ndjson".to_owned()),
            (
                header::CONTENT_DISPOSITION,
                format!(
                    "attachment; filename=\"dataset-{}-r{}.jsonl\"",
                    dataset.id, dataset.revision
                ),
            ),
        ],
        export_jsonl(&dataset.cases),
    )
        .into_response())
}

async fn cases<R: SessionRepository, D: DatasetRepository, B: DatasetReader>(
    State(app): State<Arc<App<R, D, B>>>,
    Path((id, revision)): Path<(String, String)>,
    headers: HeaderMap,
    method: Method,
) -> Result<Json<EvalCases>, DatasetError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let revision = validation::revision_path(&revision)?;
    let scope = user_scope(&identity, false)?;
    let revision = revision.exact().ok_or(DatasetError::NotFound)?;
    let dataset = get_dataset(&app.datasets, &id, &scope, Some(revision)).await?;
    Ok(Json(EvalCases {
        dataset_id: dataset.id,
        revision: dataset.revision,
        cases: included_cases(&dataset.cases),
    }))
}
