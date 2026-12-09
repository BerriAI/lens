use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State, rejection::JsonRejection},
    http::{HeaderMap, Method, StatusCode, header},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use lens_auth::{Authentication, SessionRepository};
use lens_contract::{
    agent_config::{
        DeploymentEvent, History, Label, Promotion, PromptIdentity, PromptSummary, ReleaseRequest,
        Revision, RevisionInfo, SaveConfig,
    },
    auth::{Identity, Role},
};
use litellm_storage_clickhouse::state::{Change, ClickHouseState, Snapshot};
use serde::{Deserialize, de::DeserializeOwned};

use crate::{
    optimizations::{Model, Optimizations},
    storage::TraceApi,
};

mod chat;
mod error;
mod evidence;
mod pickup_cache;
mod trial;
use error::Error;

const DASHBOARD_TEAM: &str = "litellm-dashboard";

fn validate_parameters<'a>(
    model: Option<&Model>,
    parameters: impl IntoIterator<Item = (&'a String, &'a serde_json::Value)>,
) -> Result<(), String> {
    let Some(model) = model else { return Ok(()) };
    let supported = model
        .supported_openai_params
        .as_ref()
        .filter(|params| !params.is_empty());
    for (key, value) in parameters {
        if value.is_null() {
            continue;
        }
        if model.supports_sampling_params == Some(false)
            && matches!(key.as_str(), "temperature" | "top_p")
        {
            if key == "temperature"
                && value.as_f64() == Some(1.0)
                && supported.is_some_and(|params| params.contains(key))
            {
                continue;
            }
            return Err(format!(
                "{} does not support custom {key}. Leave it unset to use the model default.",
                model.model_group
            ));
        }
        if supported.is_some_and(|params| !params.contains(key)) {
            return Err(format!(
                "{} does not support {key}. Leave it unset.",
                model.model_group
            ));
        }
    }
    Ok(())
}

struct App<R> {
    authentication: Arc<Authentication<R>>,
    store: ClickHouseState,
    optimizations: Optimizations,
    traces: TraceApi,
    pickup_cache: pickup_cache::Invalidation,
}

#[derive(Deserialize)]
struct Selection {
    agent: Option<String>,
    name: Option<String>,
    team: Option<String>,
    label: Option<Label>,
    version: Option<u32>,
}

impl Selection {
    fn name(&self) -> Result<&str, Error> {
        self.name
            .as_deref()
            .or(self.agent.as_deref())
            .filter(|name| !name.trim().is_empty() && name.len() <= 256)
            .ok_or_else(|| Error::Invalid("Prompt name must have 1–256 bytes".into()))
    }

    fn agent(&self) -> Result<&str, Error> {
        self.agent
            .as_deref()
            .filter(|agent| !agent.trim().is_empty() && agent.len() <= 256)
            .ok_or_else(|| Error::Invalid("Link a traced agent to use trace context.".into()))
    }
}

pub(crate) fn router<R: SessionRepository + 'static>(
    authentication: Arc<Authentication<R>>,
    store: ClickHouseState,
    optimizations: Optimizations,
    state: Arc<crate::State>,
) -> Router {
    Router::new()
        .route("/lens/agents/config", get(resolve::<R>))
        .route(
            "/lens/admin/agents/config",
            get(history::<R>).post(save::<R>),
        )
        .route(
            "/lens/admin/agents/config/labels",
            axum::routing::put(promote::<R>),
        )
        .route(
            "/lens/admin/agents/config/versions/{version}",
            get(revision::<R>),
        )
        .route(
            "/lens/admin/agents/config/detected",
            get(evidence::detect::<R>),
        )
        .route("/lens/admin/agents/config/teams", get(evidence::teams::<R>))
        .route("/lens/admin/agents/config/chat", post(chat::chat::<R>))
        .route("/lens/admin/agents/config/try", post(trial::run::<R>))
        .route("/lens/admin/agents/config/review", post(trial::review::<R>))
        .route("/lens/admin/agents/config/pickup", get(pickup::<R>))
        .route(
            "/lens/admin/agents/config/approval",
            axum::routing::put(approval_policy::<R>),
        )
        .route("/lens/admin/agents/config/list", get(list::<R>))
        .layer(DefaultBodyLimit::max(128 * 1024))
        .with_state(Arc::new(App {
            authentication,
            store,
            optimizations,
            traces: TraceApi(state),
            pickup_cache: pickup_cache::Invalidation::from_env(),
        }))
}

async fn identity<R: SessionRepository>(
    app: &App<R>,
    headers: &HeaderMap,
    method: &Method,
    admin: bool,
) -> Result<Identity, Error> {
    let caller = lens_server::auth::identity(&app.authentication, headers, method).await?;
    if caller.user_role == Role::SlackInvestigator
        || (admin
            && caller.user_role != Role::ProxyAdmin
            && !(method == Method::GET && caller.user_role == Role::ProxyAdminViewer)
            && !(method != Method::PUT
                && caller
                    .team_id
                    .as_deref()
                    .is_some_and(|team| !team.is_empty() && team != DASHBOARD_TEAM)
                && matches!(
                    caller.user_role,
                    Role::InternalUser | Role::OrgAdmin | Role::Team
                )))
    {
        return Err(Error::Forbidden);
    }
    Ok(caller)
}

fn author(caller: Identity) -> Result<String, Error> {
    caller
        .user_name
        .filter(|name| !name.trim().is_empty())
        .or(caller.user_id)
        .ok_or(Error::Forbidden)
}

fn namespace(caller: &Identity, team: Option<&str>) -> Result<String, Error> {
    if matches!(caller.user_role, Role::ProxyAdmin | Role::ProxyAdminViewer) {
        let team = team.or(caller.team_id.as_deref()).unwrap_or("");
        if team.len() > 256 {
            return Err(Error::Invalid("team ID is too long".into()));
        }
        return Ok(team.to_owned());
    }
    let owned = caller
        .team_id
        .as_deref()
        .filter(|team| !team.is_empty())
        .ok_or(Error::Forbidden)?;
    if team.is_some_and(|team| team != owned) {
        return Err(Error::Forbidden);
    }
    Ok(owned.to_owned())
}

fn prefix(caller: &Identity, team: Option<&str>, agent: &str) -> Result<String, Error> {
    if agent.trim().is_empty() || agent.len() > 256 {
        return Err(Error::Invalid("agent name must have 1–256 bytes".into()));
    }
    let team = namespace(caller, team)?;
    Ok(format!(
        "agent-config/{}/{}",
        URL_SAFE_NO_PAD.encode(team),
        URL_SAFE_NO_PAD.encode(agent)
    ))
}

fn typed<T: DeserializeOwned>(snapshot: Snapshot) -> Result<T, Error> {
    if snapshot.value.is_null() {
        return Err(Error::NotFound);
    }
    Ok(serde_json::from_value(snapshot.value)?)
}

async fn load_history(store: &ClickHouseState, prefix: &str) -> Result<(Snapshot, History), Error> {
    let snapshot = store.read(&format!("{prefix}/history")).await?;
    let history = if snapshot.value.is_null() {
        History::default()
    } else {
        serde_json::from_value(snapshot.value.clone())?
    };
    Ok((snapshot, history))
}

async fn load_revision(
    store: &ClickHouseState,
    prefix: &str,
    version: u32,
) -> Result<Revision, Error> {
    typed(store.read(&format!("{prefix}/v{version}")).await?)
}

#[derive(Deserialize)]
struct ListQuery {
    team: Option<String>,
    agent: Option<String>,
}

fn key_part(value: &str) -> Option<String> {
    String::from_utf8(URL_SAFE_NO_PAD.decode(value).ok()?).ok()
}

async fn list<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(query): Query<ListQuery>,
) -> Result<Json<Vec<PromptSummary>>, Error> {
    let caller = identity(&app, &headers, &Method::GET, true).await?;
    let range = if query.team.is_none()
        && matches!(caller.user_role, Role::ProxyAdmin | Role::ProxyAdminViewer)
    {
        "agent-config/".to_owned()
    } else {
        format!(
            "agent-config/{}/",
            URL_SAFE_NO_PAD.encode(namespace(&caller, query.team.as_deref())?)
        )
    };
    let mut cursor = String::new();
    let mut rows = Vec::new();
    loop {
        let keys = app.store.keys(&range, &cursor, 128).await?;
        let Some(last) = keys.last() else {
            break;
        };
        cursor.clone_from(last);
        let histories: Vec<_> = keys
            .iter()
            .filter(|key| key.ends_with("/history"))
            .map(String::as_str)
            .collect();
        for snapshot in app.store.read_many(&histories).await? {
            let Some((team, name)) = snapshot
                .head
                .key
                .strip_prefix("agent-config/")
                .and_then(|key| key.strip_suffix("/history"))
                .and_then(|key| key.split_once('/'))
            else {
                continue;
            };
            let (Some(team), Some(name)) = (key_part(team), key_part(name)) else {
                continue;
            };
            if snapshot.value.is_null() {
                continue;
            }
            let history: History = serde_json::from_value(snapshot.value)?;
            let prompt = history.prompt.unwrap_or_else(|| PromptIdentity {
                agent: Some(name.clone()),
                name,
            });
            if query
                .agent
                .as_ref()
                .is_some_and(|filter| prompt.agent.as_ref() != Some(filter))
            {
                continue;
            }
            let Some(latest) = history.versions.last() else {
                continue;
            };
            let production = history.labels.get(&Label::Production).copied();
            let prefix = snapshot.head.key.trim_end_matches("/history");
            let revision =
                load_revision(&app.store, prefix, production.unwrap_or(latest.version)).await?;
            rows.push(PromptSummary {
                prompt,
                team,
                production,
                model: revision.config.model,
                updated_at: latest.created_at,
                author: latest.author.clone(),
            });
        }
        if keys.len() < 128 {
            break;
        }
    }
    Ok(Json(rows))
}

async fn resolve<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
) -> Result<([(axum::http::HeaderName, &'static str); 1], Json<Revision>), Error> {
    let caller = identity(&app, &headers, &Method::GET, false).await?;
    let team = namespace(&caller, selection.team.as_deref())?;
    let prefix = prefix(&caller, Some(&team), selection.name()?)?;
    let not_found = || {
        Error::RuntimeNotFound(if team.is_empty() {
            "the unscoped prompt registry".into()
        } else {
            format!("team {team:?}")
        })
    };
    let version = match selection.version {
        Some(version) => version,
        None => {
            let (_, history) = load_history(&app.store, &prefix).await?;
            *history
                .labels
                .get(&selection.label.unwrap_or_default())
                .ok_or_else(not_found)?
        }
    };
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(
            load_revision(&app.store, &prefix, version)
                .await
                .map_err(|error| match error {
                    Error::NotFound => not_found(),
                    other => other,
                })?,
        ),
    ))
}

async fn history<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
) -> Result<Json<History>, Error> {
    let caller = identity(&app, &headers, &Method::GET, true).await?;
    let prefix = prefix(&caller, selection.team.as_deref(), selection.name()?)?;
    Ok(Json(load_history(&app.store, &prefix).await?.1))
}

async fn revision<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Path(version): Path<u32>,
    Query(selection): Query<Selection>,
) -> Result<Json<Revision>, Error> {
    let caller = identity(&app, &headers, &Method::GET, true).await?;
    let prefix = prefix(&caller, selection.team.as_deref(), selection.name()?)?;
    Ok(Json(load_revision(&app.store, &prefix, version).await?))
}

async fn save<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
    request: Result<Json<SaveConfig>, JsonRejection>,
) -> Result<(StatusCode, Json<Revision>), Error> {
    let caller = identity(&app, &headers, &Method::POST, true).await?;
    let Json(request) = request.map_err(|error| Error::Invalid(error.body_text()))?;
    let name = selection.name()?.to_owned();
    let prefix = prefix(&caller, selection.team.as_deref(), &name)?;
    request.config.validate().map_err(Error::Invalid)?;
    if request.message.trim().is_empty() || request.message.len() > 1024 {
        return Err(Error::Invalid(
            "version message must have 1–1024 bytes".into(),
        ));
    }
    let parameters = serde_json::to_value(&request.config.params)?;
    if let Ok(models) = app.optimizations.models().await {
        let model = models
            .iter()
            .find(|model| model.model_group == request.config.model)
            .ok_or_else(|| Error::Invalid("Choose a model from the gateway catalog.".into()))?;
        validate_parameters(Some(model), parameters.as_object().into_iter().flatten())
            .map_err(Error::Invalid)?;
    }
    let (previous, mut history) = load_history(&app.store, &prefix).await?;
    let newest = history.versions.last().map_or(0, |info| info.version);
    if request.base_version != newest {
        return Err(Error::StaleVersion);
    }
    let version = newest + 1;
    if version > 1000 {
        return Err(Error::Invalid(
            "configuration has reached the version limit".into(),
        ));
    }
    let info = RevisionInfo {
        version,
        author: author(caller)?,
        created_at: Utc::now(),
        message: request.message,
    };
    history.versions.push(info.clone());
    if selection.name.is_some() {
        if selection.agent.is_some() {
            selection.agent()?;
        }
        history.prompt = Some(PromptIdentity {
            name: name.clone(),
            agent: selection.agent.clone(),
        });
    }
    let revision = Revision {
        id: prefix.clone(),
        agent: name.clone(),
        name: history.prompt.as_ref().map(|_| name),
        linked_agent: history
            .prompt
            .as_ref()
            .and_then(|prompt| prompt.agent.clone()),
        info,
        config: request.config,
    };
    let revision_key = format!("{prefix}/v{version}");
    app.store
        .commit(vec![
            Change {
                previous,
                value: serde_json::to_value(history)?,
            },
            Change {
                previous: Snapshot::empty(revision_key),
                value: serde_json::to_value(&revision)?,
            },
        ])
        .await?;
    Ok((StatusCode::CREATED, Json(revision)))
}

async fn promote<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
    Json(request): Json<Promotion>,
) -> Result<Json<History>, Error> {
    let caller = identity(&app, &headers, &Method::PUT, true).await?;
    let prefix = prefix(&caller, selection.team.as_deref(), selection.name()?)?;
    let (previous, mut history) = load_history(&app.store, &prefix).await?;
    if request.base_version.is_some_and(|expected| {
        expected != history.labels.get(&request.label).copied().unwrap_or(0)
    }) {
        return Err(Error::DeploymentConflict);
    }
    if !history
        .versions
        .iter()
        .any(|info| info.version == request.version)
    {
        return Err(Error::NotFound);
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty());
    if reason.is_some_and(|reason| reason.len() > 1024) {
        return Err(Error::Invalid(
            "Deployment reason must have at most 1024 bytes".into(),
        ));
    }
    let current = history.labels.get(&request.label).copied().unwrap_or(0);
    let mut requested_by = None;
    let mut reason = reason.map(str::to_owned);
    if history.require_approval && current != request.version {
        let id = caller
            .user_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or(Error::Forbidden)?;
        if request.approve {
            let pending = history
                .pending_release
                .take()
                .ok_or(Error::DeploymentConflict)?;
            if pending.version != request.version
                || pending.label != request.label
                || pending.base_version != current
            {
                return Err(Error::DeploymentConflict);
            }
            if pending.requester_id == id {
                return Err(Error::SelfApproval);
            }
            let release_author = history
                .versions
                .iter()
                .find(|info| info.version == request.version);
            let approver = caller
                .user_name
                .as_deref()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(id);
            if release_author.is_some_and(|info| info.author == approver) {
                return Err(Error::SelfApproval);
            }
            requested_by = Some(pending.requester);
            reason = pending.reason;
        } else {
            if history.pending_release.is_some() {
                return Err(Error::DeploymentConflict);
            }
            history.pending_release = Some(ReleaseRequest {
                label: request.label,
                version: request.version,
                base_version: current,
                requester_id: id.to_owned(),
                requester: author(caller)?,
                reason,
            });
            app.store
                .commit(vec![Change {
                    previous,
                    value: serde_json::to_value(&history)?,
                }])
                .await?;
            return Ok(Json(history));
        }
    } else if request.approve {
        return Err(Error::DeploymentConflict);
    }
    if current == request.version {
        return Ok(Json(history));
    }
    let revision = load_revision(&app.store, &prefix, request.version).await?;
    trial::check_model(&app.optimizations, &revision.config).await?;
    let previous_version = history.labels.insert(request.label, request.version);
    history.deployments.push(DeploymentEvent {
        label: request.label,
        previous_version,
        version: request.version,
        author: author(caller)?,
        created_at: Utc::now(),
        reason,
        requested_by,
    });
    app.store
        .commit(vec![Change {
            previous,
            value: serde_json::to_value(&history)?,
        }])
        .await?;
    app.pickup_cache.publish(&prefix, request.label).await;
    Ok(Json(history))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovalPolicy {
    require_approval: bool,
    #[serde(default)]
    cancel_request: bool,
}

async fn pickup<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
) -> Result<Json<Vec<litellm_traces_clickhouse::query::lens::PromptPickupRow>>, Error> {
    let caller = identity(&app, &headers, &Method::GET, true).await?;
    let team = namespace(&caller, selection.team.as_deref())?;
    let config_id = prefix(&caller, Some(&team), selection.name()?)?;
    Ok(Json(app.traces.prompt_pickup(config_id, team).await?))
}

async fn approval_policy<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
    Json(request): Json<ApprovalPolicy>,
) -> Result<Json<History>, Error> {
    let caller = identity(&app, &headers, &Method::PUT, true).await?;
    let prefix = prefix(&caller, selection.team.as_deref(), selection.name()?)?;
    let (previous, mut history) = load_history(&app.store, &prefix).await?;
    if request.cancel_request {
        history.pending_release = None;
    } else {
        if history.pending_release.is_some() {
            return Err(Error::DeploymentConflict);
        }
        history.require_approval = request.require_approval;
    }
    app.store
        .commit(vec![Change {
            previous,
            value: serde_json::to_value(&history)?,
        }])
        .await?;
    Ok(Json(history))
}
