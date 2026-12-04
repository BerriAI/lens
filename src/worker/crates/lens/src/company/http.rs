use super::{CONFIG, Config, Mode, POLICY, Policy, Rule, configuration, dashboard};
use axum::{
    Json, Router,
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use lens_auth::Authentication;
use lens_contract::auth::{Identity, Role};
use litellm_storage_clickhouse::{sessions::Sessions, state::Change};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::Arc};

pub(super) struct App {
    auth: Arc<Authentication<Sessions>>,
    worker: Arc<crate::State>,
}
pub fn models_router(
    auth: Arc<Authentication<Sessions>>,
    models: crate::gateway::Models,
) -> Router {
    let config_auth = auth.clone();
    let config_models = models.clone();
    Router::new().route("/lens/company/config",axum::routing::put(move |headers:HeaderMap,Json(input):Json<Save>|save(config_auth.clone(),config_models.clone(),headers,input)))
    .route("/lens/company/models",get(move |headers:HeaderMap|{
        let auth=auth.clone();let models=models.clone();
        async move {
            lens_server::auth::identity(&auth,&headers,&Method::GET).await.map_err(|_|forbidden())?;
            Ok::<_,Failure>(Json(json!({"decision":models.evaluation().models(),"chat":models.analysis().models()})))
        }
    }))
}
pub fn router(auth: Arc<Authentication<Sessions>>, worker: Arc<crate::State>) -> Router {
    Router::new()
        .route("/lens/workspace/experience", get(experience).put(select))
        .route("/lens/company/dashboard", get(usage))
        .route("/lens/company/config", get(config))
        .with_state(Arc::new(App { auth, worker }))
}

#[derive(Debug)]
pub(super) struct Failure(StatusCode, &'static str);
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"detail": self.1}))).into_response()
    }
}
impl From<crate::Error> for Failure {
    fn from(_: crate::Error) -> Self {
        Self(
            StatusCode::SERVICE_UNAVAILABLE,
            "Lens could not read company usage",
        )
    }
}
impl From<litellm_storage_clickhouse::Error> for Failure {
    fn from(error: litellm_storage_clickhouse::Error) -> Self {
        if matches!(error, litellm_storage_clickhouse::Error::StateConflict) {
            conflict()
        } else {
            Self(
                StatusCode::SERVICE_UNAVAILABLE,
                "Lens storage is unavailable",
            )
        }
    }
}
fn conflict() -> Failure {
    Failure(
        StatusCode::CONFLICT,
        "Settings changed. Refresh and try again.",
    )
}
fn forbidden() -> Failure {
    Failure(
        StatusCode::FORBIDDEN,
        "This scope is unavailable to your account",
    )
}
async fn identity(app: &App, headers: &HeaderMap, method: Method) -> Result<Identity, Failure> {
    lens_server::auth::identity(&app.auth, headers, &method)
        .await
        .map_err(|_| Failure(StatusCode::UNAUTHORIZED, "Sign in to Lens"))
}
fn admin(identity: &Identity) -> bool {
    matches!(
        identity.user_role,
        Role::ProxyAdmin | Role::ProxyAdminViewer
    )
}
fn scope(identity: &Identity, requested: &str) -> Result<(String, String), Failure> {
    if !admin(identity) {
        let user = identity
            .user_id
            .clone()
            .filter(|id| !id.is_empty())
            .ok_or_else(forbidden)?;
        if requested != "self" && !requested.is_empty() && requested != format!("user:{user}") {
            return Err(forbidden());
        }
        return Ok((user, String::new()));
    }
    if requested.is_empty() || requested == "all" {
        return Ok(Default::default());
    }
    if let Some(user) = requested.strip_prefix("user:").filter(|s| !s.is_empty()) {
        return Ok((user.into(), String::new()));
    }
    if let Some(team) = requested.strip_prefix("team:").filter(|s| !s.is_empty()) {
        return Ok((String::new(), team.into()));
    }
    Err(forbidden())
}
async fn experience(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> Result<Json<Value>, Failure> {
    let who = identity(&app, &headers, Method::GET).await?;
    let snap = app.auth.sessions.0.read(POLICY).await?;
    Ok(Json(
        json!({"mode":snap.value["mode"],"revision":snap.head.revision,"can_manage":who.user_role==Role::ProxyAdmin,"can_scope":admin(&who),"user_id":who.user_id,"name":who.user_name.or(who.user_id)}),
    ))
}
#[derive(Deserialize)]
struct Selection {
    mode: Mode,
    revision: u64,
    #[serde(default)]
    backfill: bool,
}
async fn select(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(input): Json<Selection>,
) -> Result<StatusCode, Failure> {
    if identity(&app, &headers, Method::PUT).await?.user_role != Role::ProxyAdmin
        || input.mode == Mode::Unconfigured
    {
        return Err(forbidden());
    }
    let previous = app.auth.sessions.0.read(POLICY).await?;
    if input.revision != previous.head.revision {
        return Err(conflict());
    }
    let old: Policy = serde_json::from_value(previous.value.clone()).map_err(crate::Error::from)?;
    let updated = super::switched(&old, input.mode, input.backfill);
    app.auth
        .sessions
        .0
        .commit(vec![Change {
            previous,
            value: json!(updated),
        }])
        .await?;
    app.worker.wake.notify();
    Ok(StatusCode::NO_CONTENT)
}
async fn config(State(app): State<Arc<App>>, headers: HeaderMap) -> Result<Json<Value>, Failure> {
    identity(&app, &headers, Method::GET).await?;
    let (revision, config) = configuration(&app.auth.sessions.0).await?;
    Ok(Json(json!({ "revision":revision,"config":config })))
}
#[derive(Deserialize)]
struct Save {
    revision: u64,
    config: Config,
}
async fn save(
    auth: Arc<Authentication<Sessions>>,
    models: crate::gateway::Models,
    headers: HeaderMap,
    input: Save,
) -> Result<StatusCode, Failure> {
    if lens_server::auth::identity(&auth, &headers, &Method::PUT)
        .await
        .map_err(|_| forbidden())?
        .user_role
        != Role::ProxyAdmin
    {
        return Err(forbidden());
    }
    let config = input.config;
    if !config.model.is_empty()
        && !models.evaluation().models().contains(&config.model)
        && !models.analysis().models().contains(&config.model)
    {
        return Err(Failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Select an available decision or chat model",
        ));
    }
    let mut categories = HashSet::new();
    let mut ids = HashSet::new();
    if config.categories.len() + config.disabled_categories.len() > 200
        || config.signals.len() > 32
        || config.model.len() > 256
        || config
            .categories
            .iter()
            .chain(&config.disabled_categories)
            .any(|s| {
                s.trim().is_empty()
                    || s.len() > 80
                    || s.trim() != s
                    || s.eq_ignore_ascii_case("other")
                    || !categories.insert(s.to_lowercase())
            })
        || config.signals.iter().any(|s| {
            s.id.is_empty()
                || s.id.len() > 80
                || !s
                    .id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
                || !ids.insert(&s.id)
                || s.name.trim().is_empty()
                || s.name.len() > 100
                || match &s.rule {
                    Rule::Decision { question } => {
                        question.trim().is_empty() || question.len() > 2000
                    }
                    Rule::Metadata { minimum, .. } => *minimum == 0,
                }
        })
    {
        return Err(Failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Check the category and signal definitions",
        ));
    }
    let previous = auth.sessions.0.read(CONFIG).await?;
    if previous.head.revision != input.revision {
        return Err(conflict());
    }
    auth.sessions
        .0
        .commit(vec![Change {
            previous,
            value: json!(config),
        }])
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
struct Filter {
    #[serde(default)]
    scope: String,
    days: Option<u32>,
    start: Option<chrono::NaiveDate>,
    end: Option<chrono::NaiveDate>,
}
async fn usage(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Json<Value>, Failure> {
    let who = identity(&app, &headers, Method::GET).await?;
    let (user, team) = scope(&who, &query.scope)?;
    let today = chrono::Utc::now().date_naive();
    let (start, end) = match (query.start, query.end, query.days.unwrap_or(30)) {
        (Some(a), Some(b), _)
            if a <= b && b <= today && a >= chrono::DateTime::UNIX_EPOCH.date_naive() =>
        {
            (a, b)
        }
        (None, None, days @ 1..=90) => (today - chrono::Duration::days(i64::from(days) - 1), today),
        _ => {
            return Err(Failure(
                StatusCode::BAD_REQUEST,
                "Choose a valid start and end date through today (UTC)",
            ));
        }
    };
    let (_, config) = configuration(&app.auth.sessions.0).await?;
    dashboard::read(&app.worker, &user, &team, start, end, &config)
        .await
        .map(Json)
        .map_err(Into::into)
}

pub(crate) async fn analysis_policy(
    State(store): State<litellm_storage_clickhouse::state::ClickHouseState>,
    mut request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = request.uri().path().trim_end_matches('/');
    let data_path = path.strip_prefix("/lens").unwrap_or(path);
    let trace_read = (request.method().is_safe()
        && (data_path.starts_with("/v1/traces")
            || data_path.starts_with("/traces/")
            || data_path.starts_with("/v1/logs")
            || data_path.starts_with("/logs")))
        || data_path == "/v1/traces/query"
        || data_path == "/mcp"
        || data_path.starts_with("/mcp/");
    let analysis_write = !request.method().is_safe()
        && ((path.starts_with("/lens/admin/")
            && ![
                "gateway",
                "tracing",
                "feedback",
                "traces/",
                "ingestion",
                "mcp",
            ]
            .iter()
            .any(|prefix| {
                data_path
                    .strip_prefix("/admin/")
                    .is_some_and(|name| name.starts_with(prefix))
            }))
            || data_path.starts_with("/profiles/")
            || data_path.starts_with("/evals")
            || data_path.starts_with("/optimizations/")
            || data_path.starts_with("/agent-endpoints"));
    if trace_read || analysis_write {
        let Ok(policy) = super::policy(&store).await else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        if analysis_write && !policy.mode.developer() {
            return (
                StatusCode::CONFLICT,
                Json(json!({"detail":"Enable developer analysis in workspace Settings."})),
            )
                .into_response();
        }
        if trace_read
            && policy.mode == Mode::Company
            && !request.headers().contains_key("x-lens-company-scope")
        {
            request.headers_mut().insert(
                "x-lens-company-scope",
                axum::http::HeaderValue::from_static("workspace"),
            );
        }
    }
    next.run(request).await
}
