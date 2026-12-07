use super::{
    CONFIG, Config, Mode, POLICY, Policy, RECENT_SAMPLE, Rule, SAMPLE_SIZE, configuration,
    dashboard,
};
use axum::{
    Json, Router,
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use bytes::Bytes;
use lens_auth::Authentication;
use lens_contract::auth::{Identity, Role};
use lens_server::models::ModelCatalog;
use litellm_storage_clickhouse::{sessions::Sessions, state::Change};
use moka::future::Cache;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::Arc, time::Duration};
use tokio::sync::Semaphore;

#[derive(Clone, Eq, Hash, PartialEq)]
struct DashboardKey {
    part: DashboardPart,
    generation: u64,
    user: String,
    team: String,
    start: chrono::NaiveDate,
    end: chrono::NaiveDate,
    revision: u64,
    rolled: Option<i64>,
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct ProgressKey {
    user: String,
    team: String,
    start: chrono::NaiveDate,
    end: chrono::NaiveDate,
    revision: u64,
    since: i64,
}

pub(super) struct App {
    progress_reads: Cache<ProgressKey, Value>,
    auth: Arc<Authentication<Sessions>>,
    worker: Arc<crate::State>,
    dashboard_reads: Cache<DashboardKey, Bytes>,
    dashboard_slot: Semaphore,
    breakdown_slots: Semaphore,
}
pub fn models_router(
    auth: Arc<Authentication<Sessions>>,
    models: crate::gateway::Models,
    worker: Arc<crate::State>,
    wake: crate::wake::Wake,
) -> Router {
    let config_auth = auth.clone();
    let config_models = models.clone();
    let (skill_auth, skill_models, skill_worker) = (auth.clone(), models.clone(), worker.clone());
    Router::new()
        .route(
            "/lens/company/skills",
            get(
                move |headers: HeaderMap, Query(query): Query<SkillFilter>| {
                    skills(
                        skill_auth.clone(),
                        skill_models.clone(),
                        skill_worker.clone(),
                        headers,
                        query,
                    )
                },
            ),
        )
        .route(
            "/lens/company/config",
            axum::routing::put(move |headers: HeaderMap, Json(input): Json<Save>| {
                save(
                    config_auth.clone(),
                    config_models.clone(),
                    worker.clone(),
                    wake.clone(),
                    headers,
                    input,
                )
            }),
        )
        .route(
            "/lens/company/models",
            get(move |headers: HeaderMap| {
                let auth = auth.clone();
                let models = models.clone();
                async move {
                    lens_server::auth::identity(&auth, &headers, &Method::GET)
                        .await
                        .map_err(|_| forbidden())?;
                    let gateway = models.gateway();
                    let status = if !gateway.configured || gateway.connected {
                        "ready"
                    } else if gateway.error.is_some() {
                        "failed"
                    } else {
                        "loading"
                    };
                    Ok::<_, Failure>(Json(json!({
                        "status": status,
                        "decision": models.evaluation().models(),
                        "chat": models.analysis().models(),
                        "embedding": models.embedding_models(),
                    })))
                }
            }),
        )
}
pub fn router(auth: Arc<Authentication<Sessions>>, worker: Arc<crate::State>) -> Router {
    Router::new()
        .route("/lens/workspace/experience", get(experience).put(select))
        .route("/lens/admin/storage/capacity", get(storage_capacity))
        .route("/lens/company/dashboard", get(usage))
        .route("/lens/company/breakdown", get(breakdown))
        .route("/lens/company/work-models", get(work_models))
        .route("/lens/admin/company/skills/audiences", get(skill_audiences))
        .route("/lens/admin/company/directory", get(directory))
        .route("/lens/company/matches", get(matched))
        .route("/lens/company/flags", get(flagged))
        .route("/lens/company/config", get(config))
        .route("/lens/company/analysis-progress", get(analysis_progress))
        .route("/lens/company/trace-sources", get(trace_sources))
        .with_state(Arc::new(App {
            auth,
            worker,
            progress_reads: Cache::builder()
                .time_to_live(Duration::from_secs(60))
                .max_capacity(256)
                .build(),
            dashboard_reads: Cache::builder()
                .time_to_live(Duration::from_secs(30))
                .max_capacity(32 * 1024 * 1024)
                .weigher(|key: &DashboardKey, body: &Bytes| {
                    (256 + key.team.len() + key.user.len() + body.len())
                        .try_into()
                        .unwrap_or(u32::MAX)
                })
                .build(),
            dashboard_slot: Semaphore::new(1),
            breakdown_slots: Semaphore::new(2),
        }))
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Failure {
    Http(StatusCode, &'static str),
    StorageMemory(&'static str),
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        match self {
            Self::Http(status, detail) => (status, Json(json!({"detail": detail}))).into_response(),
            Self::StorageMemory(detail) => lens_server::storage_memory_response(detail),
        }
    }
}
impl From<crate::Error> for Failure {
    fn from(error: crate::Error) -> Self {
        let detail = "Lens could not read company usage";
        if matches!(
            error,
            crate::Error::StateStorage(litellm_storage_clickhouse::Error::MemoryLimit)
        ) {
            Self::StorageMemory(detail)
        } else {
            Self::Http(StatusCode::SERVICE_UNAVAILABLE, detail)
        }
    }
}
impl From<litellm_storage_clickhouse::Error> for Failure {
    fn from(error: litellm_storage_clickhouse::Error) -> Self {
        let detail = "Lens storage is unavailable";
        match error {
            litellm_storage_clickhouse::Error::StateConflict => conflict(),
            litellm_storage_clickhouse::Error::MemoryLimit => Self::StorageMemory(detail),
            _ => Self::Http(StatusCode::SERVICE_UNAVAILABLE, detail),
        }
    }
}
fn conflict() -> Failure {
    Failure::Http(
        StatusCode::CONFLICT,
        "Settings changed. Refresh and try again.",
    )
}
fn forbidden() -> Failure {
    Failure::Http(
        StatusCode::FORBIDDEN,
        "This scope is unavailable to your account",
    )
}
async fn identity(app: &App, headers: &HeaderMap, method: Method) -> Result<Identity, Failure> {
    lens_server::auth::identity(&app.auth, headers, &method)
        .await
        .map_err(|error| match error {
            lens_auth::Error::Store(store)
                if litellm_storage_clickhouse::sessions::memory_limited(&store) =>
            {
                Failure::StorageMemory("Lens storage is unavailable")
            }
            lens_auth::Error::Store(_) => Failure::Http(
                StatusCode::SERVICE_UNAVAILABLE,
                "Lens storage is unavailable",
            ),
            _ => Failure::Http(StatusCode::UNAUTHORIZED, "Sign in to Lens"),
        })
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
async fn storage_capacity(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> Result<Json<crate::capacity::Capacity>, Failure> {
    if !admin(&identity(&app, &headers, Method::GET).await?) {
        return Err(forbidden());
    }
    Ok(Json(*app.worker.capacity.borrow()))
}

async fn experience(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> Result<Json<Value>, Failure> {
    let who = identity(&app, &headers, Method::GET).await?;
    let snap = app.auth.sessions.0.read(POLICY).await?;
    let is_admin = admin(&who);
    let mut experience = json!({"mode":snap.value["mode"],"revision":snap.head.revision,"can_manage":who.user_role==Role::ProxyAdmin,"can_scope":is_admin,"user_id":who.user_id,"name":who.user_name.or(who.user_id)});
    if is_admin {
        experience["storage_capacity"] = json!(*app.worker.capacity.borrow());
    }
    Ok(Json(experience))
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
async fn trace_sources(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Json<Vec<Value>>, Failure> {
    use litellm_storage_clickhouse::Parameter;
    let who = identity(&app, &headers, Method::GET).await?;
    let (user, team) = scope(&who, &query.scope)?;
    let (start, end) = period(&query, chrono::Utc::now().date_naive())?;
    let params = [
        ("user".into(), Parameter::Text(user)),
        ("team".into(), Parameter::Text(team)),
        ("start".into(), Parameter::Text(start.to_string())),
        ("end".into(), Parameter::Text(end.to_string())),
    ]
    .into();
    let reader = app
        .worker
        .storage
        .config
        .storage()
        .reader()
        .for_aggregation();
    let sql = concat!(
        include_str!("trace_sources.sql"),
        "SELECT source AS name, count() AS runs FROM captures WHERE notEmpty(source) GROUP BY source ORDER BY runs DESC, name SETTINGS output_format_json_quote_64bit_integers=0"
    );
    Ok(Json(
        super::analysis::read_rows(&app.worker, &reader, sql, &params).await?,
    ))
}

async fn analysis_progress(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Json<Value>, Failure> {
    use litellm_storage_clickhouse::Parameter;
    let who = identity(&app, &headers, Method::GET).await?;
    let (user, team) = scope(&who, &query.scope)?;
    let (start, end) = period(&query, chrono::Utc::now().date_naive())?;
    let store = &app.auth.sessions.0;
    let (_, config) = configuration(store).await?;
    let policy = super::policy(store).await?;
    let key = ProgressKey {
        start,
        end,
        user,
        team,
        since: policy.company_since_ms,
        revision: config.analysis_revision(),
    };
    let result = app
        .progress_reads
        .try_get_with(key.clone(), async {
            let _slot = app.breakdown_slots.try_acquire().map_err(|_| {
                Failure::Http(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Usage queries are busy. Try again.",
                )
            })?;
            let sample = if config.model.is_empty() {
                Vec::new()
            } else {
                serde_json::from_value::<Option<Vec<String>>>(
                    store.read(RECENT_SAMPLE).await?.value,
                )
                .map_err(crate::Error::from)?
                .unwrap_or_default()
            };
            let params = [
                ("sample".into(), Parameter::Strings(sample)),
                ("start".into(), Parameter::Text(key.start.to_string())),
                ("end".into(), Parameter::Text(key.end.to_string())),
                ("user".into(), Parameter::Text(key.user)),
                ("team".into(), Parameter::Text(key.team)),
                ("revision".into(), Parameter::Unsigned(key.revision)),
                ("since".into(), Parameter::Integer(key.since)),
            ]
            .into();
            let reader = app
                .worker
                .storage
                .config
                .storage()
                .reader()
                .for_sorted_join();
            let rows: Vec<Value> = super::analysis::read_rows(
                &app.worker,
                &reader,
                include_str!("progress.sql"),
                &params,
            )
            .await?;
            rows.into_iter().next().ok_or(Failure::Http(
                StatusCode::SERVICE_UNAVAILABLE,
                "Analysis progress is unavailable",
            ))
        })
        .await
        .map_err(|error| *error)?;
    Ok(Json(result))
}

async fn config(State(app): State<Arc<App>>, headers: HeaderMap) -> Result<Json<Value>, Failure> {
    let who = identity(&app, &headers, Method::GET).await?;
    let (revision, config) = configuration(&app.auth.sessions.0).await?;
    let recent_sample = if who.user_role == Role::ProxyAdmin {
        let stored = app.auth.sessions.0.read(RECENT_SAMPLE).await?;
        let sample: Option<Vec<String>> =
            serde_json::from_value(stored.value).map_err(crate::Error::from)?;
        if let Some(references) = sample {
            #[derive(Deserialize)]
            struct Count {
                processed: usize,
            }
            let size = references.len();
            let processed = if size == 0 {
                0
            } else {
                use litellm_storage_clickhouse::Parameter;
                let params = [
                    ("sample".into(), Parameter::Strings(references)),
                    (
                        "revision".into(),
                        Parameter::Unsigned(config.analysis_revision()),
                    ),
                ]
                .into();
                let rows: Vec<Count> = super::analysis::rows(&app.worker,
                    "SELECT uniqExact(TraceRef) AS processed FROM lens_company_work WHERE Revision = {revision:UInt64} AND TraceRef IN {sample:Array(String)} SETTINGS output_format_json_quote_64bit_integers=0",
                    &params).await?;
                rows.first().map_or(0, |row| row.processed)
            };
            Some(json!({ "size":size, "processed":processed }))
        } else {
            None
        }
    } else {
        None
    };
    let analysis_pause = super::analysis::model_status(&app.auth.sessions.0, &config.model).await?;
    Ok(Json(
        json!({ "revision":revision, "config":config, "analysis_pause":analysis_pause,"recent_sample":recent_sample, "sample_limit":SAMPLE_SIZE }),
    ))
}
#[derive(Deserialize)]
struct Save {
    #[serde(default)]
    analyze_recent: bool,
    #[serde(default)]
    return_config: bool,
    revision: u64,
    config: serde_json::Map<String, Value>,
}
async fn save(
    auth: Arc<Authentication<Sessions>>,
    models: crate::gateway::Models,
    worker: Arc<crate::State>,
    wake: crate::wake::Wake,
    headers: HeaderMap,
    input: Save,
) -> Result<Response, Failure> {
    if lens_server::auth::identity(&auth, &headers, &Method::PUT)
        .await
        .map_err(|_| forbidden())?
        .user_role
        != Role::ProxyAdmin
    {
        return Err(forbidden());
    }
    let previous = auth.sessions.0.read(CONFIG).await?;
    if previous.head.revision != input.revision {
        return Err(conflict());
    }
    let mut fields = input.config;
    for key in ["embedding_model", "efficient_model", "smart_model"] {
        if let Some(saved) = previous.value.get(key) {
            fields.entry(key).or_insert_with(|| saved.clone());
        }
    }
    let config: Config = serde_json::from_value(Value::Object(fields))
        .map_err(|_| invalid("Check the analysis settings"))?;
    let chat = models.analysis().models();
    for (key, selected, choices, message) in [
        (
            "embedding_model",
            &config.embedding_model,
            &models.embedding_models(),
            "Select an available gateway embedding model",
        ),
        (
            "efficient_model",
            &config.efficient_model,
            &chat,
            "Select an available gateway chat model for the efficient model",
        ),
        (
            "smart_model",
            &config.smart_model,
            &chat,
            "Select an available gateway chat model for the smart model",
        ),
    ] {
        if !selected.is_empty()
            && !choices.contains(selected)
            && previous.value[key].as_str() != Some(selected.as_str())
        {
            return Err(Failure::Http(StatusCode::UNPROCESSABLE_ENTITY, message));
        }
    }
    if !config.model.is_empty()
        && !models.evaluation().models().contains(&config.model)
        && previous.value["model"].as_str() != Some(config.model.as_str())
    {
        return Err(Failure::Http(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Select an available gateway decision model",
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
                    Rule::Decision {
                        question,
                        threshold,
                        answer,
                    } => {
                        answer.validate().is_err()
                            || question.trim().is_empty()
                            || question.len() > 2000
                            || !(0.05..=0.95).contains(threshold)
                    }
                    Rule::Metadata { minimum, .. } => *minimum == 0,
                }
        })
    {
        return Err(Failure::Http(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Check the category and signal definitions",
        ));
    }
    let mut stored = json!(config);
    stored["explicit_signals"] = json!(true);
    let mut changes = vec![Change {
        previous,
        value: stored,
    }];
    let ready = config.ready(&models);
    if ready {
        let previous = auth.sessions.0.read(POLICY).await?;
        if previous.value["mode"] == "unconfigured" {
            let old: Policy =
                serde_json::from_value(previous.value.clone()).map_err(crate::Error::from)?;
            changes.push(Change {
                value: json!(super::switched(&old, Mode::Company, false)),
                previous,
            });
        }
    }
    let mut confirmed = json!({"revision": input.revision + 1, "config": config});
    if input.analyze_recent && ready {
        let previous = auth.sessions.0.read(RECENT_SAMPLE).await?;
        if previous.value.as_array().is_none_or(Vec::is_empty) {
            #[derive(Deserialize)]
            struct Recent {
                reference: String,
            }
            let params = [(
                "limit".into(),
                litellm_storage_clickhouse::Parameter::Unsigned(SAMPLE_SIZE as u64),
            )]
            .into();
            let rows: Vec<Recent> =
                super::analysis::rows(&worker, include_str!("recent.sql"), &params).await?;
            let references: Vec<_> = rows.into_iter().map(|row| row.reference).collect();
            confirmed["recent_sample"] = json!({"size":references.len(),"processed":0});
            changes.push(Change {
                previous,
                value: json!(references),
            });
        }
    }
    auth.sessions.0.commit(changes).await?;
    wake.notify();
    if input.return_config {
        Ok(Json(confirmed).into_response())
    } else {
        Ok(StatusCode::NO_CONTENT.into_response())
    }
}
#[derive(Deserialize)]
struct Filter {
    #[serde(default)]
    scope: String,
    days: Option<u32>,
    work_models: Option<bool>,
    #[serde(default)]
    summaries: bool,
    start: Option<chrono::NaiveDate>,
    end: Option<chrono::NaiveDate>,
    #[serde(default, rename = "match")]
    matching: String,
    #[serde(default)]
    cursor: Option<u64>,
    #[serde(default)]
    agent: String,
    include_internal: Option<bool>,
    sort: Option<litellm_traces::request::TraceSort>,
    #[serde(default)]
    refs: String,
    #[serde(default)]
    search: String,
    gateway: Option<bool>,
}
fn period(
    query: &Filter,
    today: chrono::NaiveDate,
) -> Result<(chrono::NaiveDate, chrono::NaiveDate), Failure> {
    match (query.start, query.end, query.days.unwrap_or(30)) {
        (Some(a), Some(b), _)
            if a <= b && b <= today && a >= chrono::DateTime::UNIX_EPOCH.date_naive() =>
        {
            Ok((a, b))
        }
        (None, None, days @ 1..=90) => {
            Ok((today - chrono::Duration::days(i64::from(days) - 1), today))
        }
        _ => Err(Failure::Http(
            StatusCode::BAD_REQUEST,
            "Choose a valid start and end date through today (UTC)",
        )),
    }
}
fn invalid(detail: &'static str) -> Failure {
    Failure::Http(StatusCode::BAD_REQUEST, detail)
}
fn selection(matching: &str) -> Result<(&str, &str), Failure> {
    matching
        .split_once(':')
        .filter(|(kind, key)| {
            matches!(
                *kind,
                "work" | "model" | "signal" | "opportunity" | "source"
            ) && !key.is_empty()
                && key.len() <= 256
        })
        .ok_or_else(|| invalid("Choose a work type, model, signal or opportunity"))
}
fn references(refs: &str) -> Result<Vec<String>, Failure> {
    let refs: Vec<String> = refs
        .split(',')
        .filter(|r| !r.is_empty())
        .map(str::to_owned)
        .collect();
    if refs.len() > MAX_REFS
        || refs
            .iter()
            .any(|r| r.len() != 64 || !r.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Err(invalid("Send up to 100 trace references"));
    }
    Ok(refs)
}
const MAX_REFS: usize = 100;
#[derive(Clone, Copy)]
enum View {
    Dashboard(DashboardPart),
    Matches,
    Flags,
}
#[derive(Clone, Copy, Eq, PartialEq, Hash)]
enum DashboardPart {
    Full,
    Usage,
    Breakdown,
    WorkModels,
}

async fn usage_dashboard(
    app: &App,
    window: &dashboard::Window<'_>,
    config: &Config,
    revision: u64,
    part: DashboardPart,
) -> Result<Bytes, Failure> {
    let read = async {
        let slots = if part == DashboardPart::Breakdown {
            &app.breakdown_slots
        } else {
            &app.dashboard_slot
        };
        let _permit = tokio::time::timeout(Duration::from_secs(12), slots.acquire())
            .await
            .map_err(|_| {
                Failure::Http(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Company usage is busy. Try again.",
                )
            })?
            .map_err(|_| Failure::Http(StatusCode::SERVICE_UNAVAILABLE, "Lens is restarting"))?;
        let data = match part {
            DashboardPart::Breakdown => dashboard::breakdown(&app.worker, window, config).await?,
            DashboardPart::WorkModels => {
                dashboard::work_models(&app.worker, window, config).await?
            }
            DashboardPart::Full | DashboardPart::Usage => {
                dashboard::read(&app.worker, window, config, part == DashboardPart::Full).await?
            }
        };
        Ok::<_, Failure>(Bytes::from(
            serde_json::to_vec(&data).map_err(crate::Error::from)?,
        ))
    };
    let Some(generation) = dashboard::source_version(&app.worker).await else {
        return read.await;
    };
    let key = DashboardKey {
        generation,
        part,
        user: window.user.to_owned(),
        team: window.team.to_owned(),
        start: window.start,
        end: window.end,
        revision,
        rolled: window.rolled,
    };
    app.dashboard_reads
        .try_get_with(key, read)
        .await
        .map_err(|error| *error)
}

async fn view(
    app: &App,
    headers: &HeaderMap,
    query: &Filter,
    view: View,
) -> Result<Response, Failure> {
    let who = identity(app, headers, Method::GET).await?;
    let (user, team) = scope(&who, &query.scope)?;
    let (start, end) = period(query, chrono::Utc::now().date_naive())?;
    let coverage = super::rollup::coverage(&app.auth.sessions.0).await?.1;
    let session_counts = matches!(
        view,
        View::Dashboard(DashboardPart::Full | DashboardPart::Usage)
    );
    if session_counts && super::policy(&app.auth.sessions.0).await?.mode.company() {
        let stored = if coverage.scanned() {
            0
        } else {
            dashboard::stored_responses(&app.worker, start, end).await
        };
        if coverage.pending(start, end, stored) {
            let progress = coverage.preparation(start, end);
            return Ok(
                Json(json!({"exact":{"ready":false,"progress":progress},"totals":null}))
                    .into_response(),
            );
        }
    }
    let rolled = coverage.as_of(start, end, session_counts);
    let window = dashboard::Window {
        user: &user,
        team: &team,
        start,
        end,
        rolled,
    };
    let (revision, config) = configuration(&app.auth.sessions.0).await?;
    let state = &app.worker;
    let data = match view {
        View::Dashboard(part) => {
            let body = usage_dashboard(app, &window, &config, revision, part).await?;
            return Ok((
                [
                    (axum::http::header::CONTENT_TYPE, "application/json"),
                    (axum::http::header::CACHE_CONTROL, "private, no-store"),
                ],
                body,
            )
                .into_response());
        }
        View::Matches => {
            let (kind, key) = selection(&query.matching)?;
            let list = dashboard::MatchList {
                offset: query.cursor.unwrap_or(0),
                agent: &query.agent,
                include_internal: query.include_internal.unwrap_or(true),
                last_activity: query.sort == Some(litellm_traces::request::TraceSort::LastActivity),
            };
            let mut page = dashboard::matches(state, &window, &config, kind, key, list).await?;
            if query.summaries {
                page.load_summaries(state, &window).await?;
            }
            return Ok(Json(page).into_response());
        }
        View::Flags => dashboard::flags(state, &window, &config, references(&query.refs)?).await?,
    };
    Ok(Json(data).into_response())
}
#[derive(Deserialize)]
struct SkillFilter {
    #[serde(default)]
    scope: String,
    date: Option<chrono::NaiveDate>,
}
#[derive(Deserialize)]
struct AudienceFilter {
    date: Option<chrono::NaiveDate>,
    #[serde(default)]
    search: String,
}

fn skill_date(requested: Option<chrono::NaiveDate>) -> Result<chrono::NaiveDate, Failure> {
    let today = chrono::Utc::now().date_naive();
    let date = requested.unwrap_or(today);
    (chrono::DateTime::UNIX_EPOCH.date_naive()..=today)
        .contains(&date)
        .then_some(date)
        .ok_or_else(|| invalid("Choose a date through today (UTC)"))
}

async fn skill_audiences(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<AudienceFilter>,
) -> Result<Json<Vec<Value>>, Failure> {
    if !admin(&identity(&app, &headers, Method::GET).await?) {
        return Err(forbidden());
    }
    Ok(Json(
        super::skills::audiences(&app.worker, skill_date(query.date)?, search(&query.search)?)
            .await?,
    ))
}

fn search(text: &str) -> Result<&str, Failure> {
    if text.len() > 512 {
        return Err(invalid("Shorten your search"));
    }
    Ok(text.trim())
}

async fn directory(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Json<Vec<Value>>, Failure> {
    if !admin(&identity(&app, &headers, Method::GET).await?) {
        return Err(forbidden());
    }
    let (start, end) = period(&query, chrono::Utc::now().date_naive())?;
    let gateway = query.gateway.unwrap_or(true);
    Ok(Json(
        dashboard::directory(&app.worker, start, end, search(&query.search)?, gateway).await?,
    ))
}

async fn skills(
    auth: Arc<Authentication<Sessions>>,
    models: crate::gateway::Models,
    worker: Arc<crate::State>,
    headers: HeaderMap,
    query: SkillFilter,
) -> Result<Json<Value>, Failure> {
    let who = lens_server::auth::identity(&auth, &headers, &Method::GET)
        .await
        .map_err(|_| Failure::Http(StatusCode::UNAUTHORIZED, "Sign in to Lens"))?;
    let (user, team) = scope(&who, &query.scope)?;
    let date = skill_date(query.date)?;
    let entity = super::skills::Entity { user, team };
    Ok(Json(
        super::skills::read(worker, &auth.sessions.0, &models, entity, date).await?,
    ))
}
async fn usage(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Response, Failure> {
    let part = if query.work_models == Some(false) {
        DashboardPart::Usage
    } else {
        DashboardPart::Full
    };
    view(&app, &headers, &query, View::Dashboard(part)).await
}
async fn breakdown(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Response, Failure> {
    view(
        &app,
        &headers,
        &query,
        View::Dashboard(DashboardPart::Breakdown),
    )
    .await
}
async fn work_models(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Response, Failure> {
    view(
        &app,
        &headers,
        &query,
        View::Dashboard(DashboardPart::WorkModels),
    )
    .await
}
async fn matched(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Response, Failure> {
    view(&app, &headers, &query, View::Matches).await
}
async fn flagged(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Filter>,
) -> Result<Response, Failure> {
    view(&app, &headers, &query, View::Flags).await
}

pub(crate) async fn analysis_policy(
    State(auth): State<Arc<Authentication<Sessions>>>,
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
        && !matches!(
            data_path,
            "/admin/signals/tune/question" | "/admin/signals/tune/score"
        )
        && !data_path.starts_with("/admin/trace-deletions/")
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
        let policy = match super::policy(&auth.sessions.0).await {
            Ok(policy) => policy,
            Err(error) => return Failure::from(error).into_response(),
        };
        if analysis_write && !policy.mode.developer() {
            if let Err(error) =
                lens_server::auth::identity(&auth, request.headers(), request.method()).await
            {
                return lens_server::SessionError::from(error).into_response();
            }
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

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[rstest]
    #[case::state(litellm_storage_clickhouse::Error::MemoryLimit.into(), Some("storage_memory_limit"))]
    #[case::query(crate::Error::from(litellm_storage_clickhouse::Error::MemoryLimit).into(), Some("storage_memory_limit"))]
    #[case::unavailable(litellm_storage_clickhouse::Error::Transport.into(), None)]
    #[case::other_query(crate::Error::from(litellm_storage_clickhouse::Error::QueryFailed(500)).into(), None)]
    #[tokio::test]
    async fn reports_only_confirmed_memory_limits(
        #[case] failure: Failure,
        #[case] code: Option<&str>,
    ) {
        let response = failure.into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(body["detail"].is_string());
        assert_eq!(body["code"].as_str(), code);
    }

    fn filter(start: Option<&str>, end: Option<&str>, days: Option<u32>) -> Filter {
        Filter {
            scope: String::new(),
            days,
            work_models: None,
            summaries: false,
            start: start.map(|d| d.parse().unwrap()),
            end: end.map(|d| d.parse().unwrap()),
            matching: String::new(),
            cursor: None,
            agent: String::new(),
            include_internal: None,
            sort: None,
            refs: String::new(),
            search: String::new(),
            gateway: None,
        }
    }

    #[rstest]
    #[case::default_is_thirty_utc_dates(None, None, None, Some(("2026-05-02", "2026-05-31")))]
    #[case::trailing_week(None, None, Some(7), Some(("2026-05-25", "2026-05-31")))]
    #[case::custom_single_day(Some("2026-05-31"), Some("2026-05-31"), None, Some(("2026-05-31", "2026-05-31")))]
    #[case::future_end(Some("2026-05-30"), Some("2026-06-01"), None, None)]
    #[case::reversed(Some("2026-05-31"), Some("2026-05-30"), None, None)]
    #[case::start_without_end(Some("2026-05-30"), None, None, None)]
    #[case::zero_days(None, None, Some(0), None)]
    #[case::too_many_days(None, None, Some(91), None)]
    fn period_accepts_only_bounded_past_ranges(
        #[case] start: Option<&str>,
        #[case] end: Option<&str>,
        #[case] days: Option<u32>,
        #[case] expected: Option<(&str, &str)>,
    ) {
        let today = "2026-05-31".parse().unwrap();
        let actual = period(&filter(start, end, days), today)
            .ok()
            .map(|(a, b)| (a.to_string(), b.to_string()));
        assert_eq!(actual, expected.map(|(a, b)| (a.to_owned(), b.to_owned())));
    }

    #[rstest]
    #[case::work("work:Code review", Some(("work", "Code review")))]
    #[case::model_alternative("opportunity:model:gpt-5-nano", Some(("opportunity", "model:gpt-5-nano")))]
    #[case::unknown_kind("team:alpha", None)]
    #[case::missing_key("signal:", None)]
    #[case::empty("", None)]
    fn selection_names_a_supported_filter(
        #[case] input: &str,
        #[case] expected: Option<(&str, &str)>,
    ) {
        assert_eq!(selection(input).ok(), expected);
    }

    #[rstest]
    #[case::none("", Some(0))]
    #[case::one(&"a".repeat(64), Some(1))]
    #[case::not_hex(&"z".repeat(64), None)]
    #[case::short("abc", None)]
    #[case::too_many(&vec!["b".repeat(64); 101].join(","), None)]
    fn references_are_bounded_trace_hashes(#[case] input: &str, #[case] expected: Option<usize>) {
        assert_eq!(references(input).ok().map(|refs| refs.len()), expected);
    }
}
