mod analysis;
mod backend;

use std::{convert::Infallible, future::Future, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, TimeDelta, Utc};
use lens_auth::{Authentication, SessionRepository};
use lens_contract::{
    activity::ActivitySelection,
    auth::Role,
    investigations::Scope,
    worker::{MetadataFilter, SavedSignalId},
};
use litellm_storage_clickhouse::state::{Change, ClickHouseState, Snapshot};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::{Mutex, OwnedSemaphorePermit, Semaphore},
    time::Instant,
};
use uuid::Uuid;

use crate::{SampleRequest, SourceReader, gateway::Models, storage::ReportMetrics};
use analysis::{Citation, Document, Prepared, SAMPLE_SIZE};
use backend::ReportProgress;

const TIMEOUT: Duration = Duration::from_secs(60 * 60);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const PREFIX: &str = "report/";
const MAX_TRACES: u32 = 1000;
type ReportWrites = Arc<Mutex<Instant>>;

#[derive(Debug, thiserror::Error)]
pub(crate) enum Error {
    #[error("Sign in to Lens to access reports")]
    Unauthorized,
    #[error("This account cannot access or run reports")]
    Forbidden,
    #[error("Report not found")]
    NotFound,
    #[error("{0}")]
    Invalid(&'static str),
    #[error(transparent)]
    SignalSelection(crate::Error),
    #[error("Report storage is unavailable. Try again.")]
    Storage(#[from] litellm_storage_clickhouse::Error),
    #[error("The report could not be read")]
    Json(#[from] serde_json::Error),
    #[error("Another report is running. Try again when it finishes.")]
    Busy,
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::Forbidden => StatusCode::FORBIDDEN,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Invalid(_) => StatusCode::UNPROCESSABLE_ENTITY,
            Self::SignalSelection(error) => error.status(),
            Self::Busy => StatusCode::TOO_MANY_REQUESTS,
            Self::Storage(_) | Self::Json(_) => StatusCode::SERVICE_UNAVAILABLE,
        };
        (status, Json(json!({"detail": self.to_string()}))).into_response()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Template {
    Cost,
    Misuse,
    Questions,
    Custom,
}

impl Template {
    fn question(self) -> &'static str {
        match self {
            Self::Cost => "How can we make our agents more cost-efficient?",
            Self::Misuse => "How are people using our agents outside their intended purpose?",
            Self::Questions => "What work are people using our agents for?",
            Self::Custom => "",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    template: Template,
    #[serde(default)]
    question: String,
    #[serde(default)]
    instructions: String,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    #[serde(default)]
    agents: Vec<String>,
    #[serde(default)]
    filters: Vec<MetadataFilter>,
    #[serde(default)]
    signal_id: Option<SavedSignalId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_traces: Option<u32>,
    budget_usd: f64,
}

impl Request {
    fn sample_size(&self) -> u32 {
        self.max_traces.unwrap_or(SAMPLE_SIZE)
    }

    fn question(&self) -> &str {
        if self.question.trim().is_empty() {
            self.template.question()
        } else {
            self.question.trim()
        }
    }

    fn validate(&self, now: DateTime<Utc>) -> Result<(), Error> {
        if self.question().is_empty() || self.question().len() > 2000 {
            return Err(Error::Invalid("Enter a question of up to 2,000 bytes"));
        }
        if self.instructions.len() > 8000 {
            return Err(Error::Invalid("Keep report instructions under 8,000 bytes"));
        }
        if self.start.timestamp() < 0
            || self.end > now + TimeDelta::minutes(1)
            || self.start >= self.end
            || self.end - self.start > TimeDelta::days(30)
        {
            return Err(Error::Invalid("Choose a valid time range of up to 30 days"));
        }
        if self.agents.len() > 25
            || self
                .agents
                .iter()
                .any(|agent| agent.is_empty() || agent.len() > 256)
            || self.filters.len() > 10
            || self
                .filters
                .iter()
                .any(|filter| filter.key.len() > 256 || filter.value.len() > 1024)
        {
            return Err(Error::Invalid("Too many filters or a filter is too long"));
        }
        if !(0.000_001..=10.0).contains(&self.budget_usd) {
            return Err(Error::Invalid(
                "Choose a report budget between $0.000001 and $10",
            ));
        }
        if !(1..=MAX_TRACES).contains(&self.sample_size()) {
            return Err(Error::Invalid("Choose a maximum of 1 to 1,000 traces"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Running,
    Completed,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Summary {
    id: String,
    question: String,
    template: Template,
    status: Status,
    created_at: DateTime<Utc>,
    #[serde(default)]
    completed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    analysis_version: u8,
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct Report {
    #[serde(flatten)]
    summary: Summary,
    request: Request,
    metrics: Option<ReportMetrics>,
    sampled_traces: usize,
    citations: Vec<Citation>,
    document: Option<Document>,
    error: Option<String>,
    #[serde(default)]
    progress: Option<ReportProgress>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    heartbeat_at: Option<DateTime<Utc>>,
}

impl Report {
    fn mark_interrupted(mut self, now: DateTime<Utc>) -> Self {
        let last_activity = self
            .progress
            .as_ref()
            .map(|progress| progress.updated_at)
            .into_iter()
            .chain(self.heartbeat_at)
            .max()
            .unwrap_or(self.summary.created_at);
        if self.summary.status == Status::Running
            && (now - self.summary.created_at > TimeDelta::seconds(TIMEOUT.as_secs() as i64 + 30)
                || now - last_activity > TimeDelta::minutes(15))
        {
            self.summary.status = Status::Failed;
            self.error = Some("The report did not finish. Run it again.".into());
        }
        self
    }
}

#[derive(Serialize)]
struct Plan {
    metrics: ReportMetrics,
    sampled_traces: usize,
    estimated_cost_usd: Option<f64>,
    issue: Option<&'static str>,
}

struct App<R> {
    auth: Arc<Authentication<R>>,
    source: SourceReader,
    store: ClickHouseState,
    models: Models,
    slots: ReportSlots,
    model_slots: Arc<Semaphore>,
}

struct ReportSlots {
    planning: Arc<Semaphore>,
    running: Arc<Semaphore>,
}

impl Default for ReportSlots {
    fn default() -> Self {
        Self {
            planning: Arc::new(Semaphore::new(2)),
            running: Arc::new(Semaphore::new(2)),
        }
    }
}

impl ReportSlots {
    fn plan(&self) -> Result<OwnedSemaphorePermit, Error> {
        self.planning
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Busy)
    }

    fn run(&self) -> Result<OwnedSemaphorePermit, Error> {
        self.running
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Busy)
    }
}

pub(crate) fn router<R: SessionRepository + 'static>(
    auth: Arc<Authentication<R>>,
    source: SourceReader,
    models: Models,
) -> Router {
    let storage = &source.0.storage;
    let store = ClickHouseState::new(
        storage.client.clone(),
        storage.config.storage().reader().clone(),
    );
    Router::new()
        .route("/lens/admin/reports", get(list::<R>).post(create::<R>))
        .route("/lens/admin/reports/plan", post(plan::<R>))
        .route("/lens/admin/reports/{id}", get(read::<R>))
        .layer(DefaultBodyLimit::max(24 * 1024))
        .with_state(Arc::new(App {
            auth,
            source,
            store,
            models,
            slots: ReportSlots::default(),
            model_slots: Arc::new(Semaphore::new(16)),
        }))
}

async fn authorize<R: SessionRepository>(
    app: &App<R>,
    headers: &HeaderMap,
    method: Method,
) -> Result<(), Error> {
    let user = lens_server::auth::identity(&app.auth, headers, &method)
        .await
        .map_err(|_| Error::Unauthorized)?;
    match (user.user_role, method) {
        (Role::ProxyAdmin, _) | (Role::ProxyAdminViewer, Method::GET) => Ok(()),
        _ => Err(Error::Forbidden),
    }
}

#[derive(Serialize)]
pub(crate) struct Listing {
    configured: bool,
    reports: Vec<Summary>,
}

async fn list<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
) -> Result<Json<Listing>, Error> {
    authorize(&app, &headers, Method::GET).await?;
    Ok(Json(list_reports(&app.store, &app.models).await?))
}

pub(crate) async fn list_reports(
    store: &ClickHouseState,
    models: &Models,
) -> Result<Listing, Error> {
    let keys = store.keys(PREFIX, "", 1000).await?;
    let keys: Vec<_> = keys.iter().map(String::as_str).collect();
    let now = Utc::now();
    let mut reports = store
        .read_many(&keys)
        .await?
        .into_iter()
        .filter(|snapshot| !snapshot.value.is_null())
        .map(|snapshot| {
            serde_json::from_value::<Report>(snapshot.value)
                .map(|report| report.mark_interrupted(now).summary)
        })
        .collect::<Result<Vec<_>, _>>()?;
    reports.sort_unstable_by_key(|report| std::cmp::Reverse(report.created_at));
    Ok(Listing {
        configured: !models.analysis().models().is_empty(),
        reports,
    })
}

async fn read<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Report>, Error> {
    authorize(&app, &headers, Method::GET).await?;
    Ok(Json(get_report(&app.store, &id).await?))
}

pub(crate) async fn get_report(store: &ClickHouseState, id: &str) -> Result<Report, Error> {
    Uuid::parse_str(id).map_err(|_| Error::NotFound)?;
    let snapshot = store.read(&format!("{PREFIX}{id}")).await?;
    if snapshot.value.is_null() {
        return Err(Error::NotFound);
    }
    let report: Report = serde_json::from_value(snapshot.value)?;
    Ok(report.mark_interrupted(Utc::now()))
}

async fn plan<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> Result<Json<Plan>, Error> {
    authorize(&app, &headers, Method::POST).await?;
    request.validate(Utc::now())?;
    validate_signal(&app.source, &request).await?;
    let _slot = app.slots.plan()?;
    let (plan, _) = prepare(&app, &request).await;
    Ok(Json(plan))
}

async fn create<R: SessionRepository + 'static>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> Result<(StatusCode, Json<Summary>), Error> {
    authorize(&app, &headers, Method::POST).await?;
    let now = Utc::now();
    request.validate(now)?;
    validate_signal(&app.source, &request).await?;
    let slot = app.slots.run()?;
    let id = Uuid::new_v4();
    let summary = Summary {
        id: id.to_string(),
        question: request.question().to_owned(),
        template: request.template,
        status: Status::Running,
        created_at: now,
        completed_at: None,
        analysis_version: 1,
    };
    let mut report = Report {
        summary: summary.clone(),
        request,
        metrics: None,
        sampled_traces: 0,
        citations: Vec::new(),
        document: None,
        error: None,
        progress: None,
        heartbeat_at: Some(now),
    };
    let key = format!("{PREFIX}{id}");
    app.store
        .commit(vec![Change {
            previous: Snapshot::empty(&key),
            value: serde_json::to_value(&report)?,
        }])
        .await?;
    tokio::spawn(async move {
        let _slot = slot;
        let writes = Arc::new(Mutex::new(Instant::now()));
        match with_heartbeat(
            &app.store,
            &key,
            &writes,
            tokio::time::timeout(TIMEOUT, execute(&app, &mut report, &writes)),
        )
        .await
        {
            Ok(()) => {}
            Err(_) => {
                report.summary.status = Status::Failed;
                report.error = Some("The report ran out of time. Try a smaller scope.".into());
            }
        }
        report.summary.completed_at = Some(Utc::now());
        if save(&app, &report, &writes).await.is_err() {
            tracing::warn!(%id, "Could not save the completed report");
        }
    });
    Ok((StatusCode::ACCEPTED, Json(summary)))
}

async fn validate_signal(source: &SourceReader, request: &Request) -> Result<(), Error> {
    if let Some(id) = &request.signal_id {
        source
            .validate_binary_signal(id)
            .await
            .map_err(Error::SignalSelection)?;
    }
    Ok(())
}

async fn with_heartbeat<T>(
    store: &ClickHouseState,
    key: &str,
    writes: &ReportWrites,
    work: impl Future<Output = T>,
) -> T {
    tokio::select! {
        result = work => result,
        never = heartbeat(store, key, writes) => match never {},
    }
}

async fn heartbeat(store: &ClickHouseState, key: &str, writes: &ReportWrites) -> Infallible {
    loop {
        tokio::time::sleep(HEARTBEAT_INTERVAL).await;
        let _write = writes.lock().await;
        let now = Utc::now();
        if store
            .update(key, |current| with_heartbeat_at(current, now), 8)
            .await
            .is_err()
        {
            tracing::warn!(report = key, "Could not refresh report heartbeat");
        }
    }
}

fn with_heartbeat_at(current: &Value, now: DateTime<Utc>) -> Value {
    let mut value = current.clone();
    if value.get("status").and_then(Value::as_str) == Some("running") {
        value["heartbeat_at"] = json!(now);
    }
    value
}

fn with_saved_report(current: &Value, saved: &Value) -> Value {
    let mut value = saved.clone();
    if value.get("progress").is_none_or(Value::is_null)
        && let Some(progress) = current.get("progress")
    {
        value["progress"] = progress.clone();
    }
    if let Some(heartbeat) = current.get("heartbeat_at") {
        value["heartbeat_at"] = heartbeat.clone();
    }
    value
}

async fn save<R: SessionRepository>(
    app: &App<R>,
    report: &Report,
    writes: &ReportWrites,
) -> Result<(), Error> {
    let _write = writes.lock().await;
    let value = serde_json::to_value(report)?;
    app.store
        .update(
            &format!("{PREFIX}{}", report.summary.id),
            |current| with_saved_report(current, &value),
            8,
        )
        .await?;
    Ok(())
}

async fn execute<R: SessionRepository>(app: &App<R>, report: &mut Report, writes: &ReportWrites) {
    let (plan, prepared) = prepare(app, &report.request).await;
    report.sampled_traces = plan.sampled_traces;
    report.metrics = Some(plan.metrics);
    let result = match prepared {
        Some(prepared) => {
            if save(app, report, writes).await.is_err() {
                tracing::warn!(id = %report.summary.id, "Could not save report progress");
            }
            analysis::complete(
                prepared,
                app.store.clone(),
                format!("{PREFIX}{}", report.summary.id),
                app.model_slots.clone(),
                writes.clone(),
            )
            .await
        }
        None => Err(plan.issue.unwrap_or("Could not prepare the report.")),
    };
    match result {
        Ok((document, citations, progress)) => {
            report.summary.status = Status::Completed;
            report.document = Some(document);
            report.citations = citations;
            report.progress = Some(progress);
        }
        Err(reason) => {
            report.summary.status = Status::Failed;
            report.error = Some(reason.into());
        }
    }
}

async fn prepare<R: SessionRepository>(
    app: &App<R>,
    request: &Request,
) -> (Plan, Option<Prepared>) {
    let scope = Scope {
        all_teams: true,
        ..Scope::default()
    };
    let selection = ActivitySelection {
        filters: request.filters.clone(),
        signal_id: request.signal_id.clone(),
        sample_size: std::num::NonZeroU64::new(request.sample_size().into()),
        ..ActivitySelection::default()
    };
    let mut plan = Plan {
        metrics: ReportMetrics::default(),
        sampled_traces: 0,
        estimated_cost_usd: None,
        issue: None,
    };
    let models = app.models.analysis();
    let Some(model) = models.models().into_iter().next() else {
        plan.issue = Some("Not configured. Connect an analysis model in Settings to run reports.");
        return (plan, None);
    };
    let data = app
        .source
        .report_data(
            &scope,
            SampleRequest {
                selection: &selection,
                start: request.start.timestamp_millis() as u64,
                end: request.end.timestamp_millis() as u64,
                offset: 0,
                page_size: request.sample_size(),
                preview: false,
                exclude_internal: false,
                cursor: "",
            },
            &request.agents,
        )
        .await;
    let (metrics, sample) = match data {
        Ok(data) => data,
        Err(crate::Error::BinarySignalOnly) => {
            plan.issue = Some("Only yes/no signals can be used here");
            return (plan, None);
        }
        Err(crate::Error::InvalidRequest) if request.signal_id.is_some() => {
            plan.issue = Some("That signal is unavailable. Choose an enabled signal.");
            return (plan, None);
        }
        Err(_) => {
            plan.issue =
                Some("Could not read traces for this scope. Try again with a shorter range.");
            return (plan, None);
        }
    };
    plan.metrics = metrics;
    if sample.executions.is_empty() {
        plan.issue = Some("No traces matched this scope. Choose a wider range or remove a filter.");
        return (plan, None);
    }
    match analysis::prepare(
        &app.source,
        &scope,
        models,
        &model,
        request,
        &plan.metrics,
        sample,
    )
    .await
    {
        Ok(prepared) => {
            plan.sampled_traces = prepared.citations.len();
            if prepared.estimate() <= request.budget_usd {
                return (plan, Some(prepared));
            }
            plan.issue = Some(
                "The report exceeds its analysis budget. Raise the budget or narrow the scope.",
            );
        }
        Err(error) => plan.issue = Some(error),
    }
    (plan, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::{fixture, rstest};
    use sha2::{Digest, Sha256};
    use std::sync::Mutex as StdMutex;
    use tokio::sync::Notify;
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};

    #[fixture]
    fn running_report() -> Value {
        let now = Utc::now();
        let idle_at = now - TimeDelta::minutes(20);
        json!({
            "id": "test", "question": "What should we change?", "template": "cost",
            "status": "running", "created_at": idle_at, "heartbeat_at": idle_at,
            "request": {
                "template": "cost", "start": now - TimeDelta::days(1),
                "end": now, "budget_usd": 1.0,
            },
            "metrics": null, "sampled_traces": 100, "citations": [],
            "document": null, "error": null,
            "progress": ReportProgress {
                model_calls: 2, tool_calls: 3, cost_usd: 0.1, updated_at: idle_at,
                ..ReportProgress::default()
            },
        })
    }

    #[rstest]
    #[case::fresh_heartbeat(20, 20, Some(0), Status::Running)]
    #[case::fresh_progress(20, 0, Some(20), Status::Running)]
    #[case::abandoned(20, 20, Some(20), Status::Failed)]
    #[case::legacy_active(20, 0, None, Status::Running)]
    #[case::legacy_abandoned(20, 20, None, Status::Failed)]
    #[case::absolute_deadline(61, 0, Some(0), Status::Failed)]
    fn report_liveness_keeps_activity_and_deadline_separate(
        mut running_report: Value,
        #[case] age_minutes: i64,
        #[case] progress_minutes: i64,
        #[case] heartbeat_minutes: Option<i64>,
        #[case] expected: Status,
    ) {
        let now = Utc::now();
        running_report["created_at"] = json!(now - TimeDelta::minutes(age_minutes));
        running_report["progress"]["updated_at"] =
            json!(now - TimeDelta::minutes(progress_minutes));
        running_report["heartbeat_at"] =
            json!(heartbeat_minutes.map(|minutes| now - TimeDelta::minutes(minutes)));
        let report: Report = serde_json::from_value(running_report.clone()).unwrap();
        let checked = report.mark_interrupted(now);
        assert_eq!(checked.summary.status, expected);
        assert_eq!(json!(checked.heartbeat_at), running_report["heartbeat_at"]);
        assert_eq!(json!(checked.progress), running_report["progress"]);
    }

    #[rstest]
    fn heartbeat_does_not_claim_evidence_progress(running_report: Value) {
        let now = Utc::now();
        let mut expected = running_report.clone();
        expected["heartbeat_at"] = json!(now);
        assert_eq!(with_heartbeat_at(&running_report, now), expected);
    }

    #[rstest]
    #[case::completed("completed")]
    #[case::failed("failed")]
    fn terminal_save_preserves_latest_activity_and_stops_heartbeats(
        running_report: Value,
        #[case] status: &str,
    ) {
        let current = with_heartbeat_at(&running_report, Utc::now());
        let mut completed = running_report;
        completed["status"] = json!(status);
        completed["progress"] = Value::Null;
        completed["document"] = json!({"summary": "Keep the completed evidence"});
        let saved = with_saved_report(&current, &completed);
        assert_eq!(saved["status"], status);
        assert_eq!(saved["document"], completed["document"]);
        assert_eq!(saved["request"], current["request"]);
        assert_eq!(saved["progress"], current["progress"]);
        assert_eq!(saved["heartbeat_at"], current["heartbeat_at"]);
        assert_eq!(with_heartbeat_at(&saved, Utc::now()), saved);
    }

    #[rstest]
    #[case::completed(false)]
    #[case::cancelled(true)]
    #[tokio::test]
    async fn model_slot_wait_keeps_heartbeat_without_advancing_progress(
        running_report: Value,
        #[case] cancelled: bool,
    ) {
        let server = MockServer::start().await;
        let config = litellm_traces_clickhouse::Config::new(
            "report_heartbeat_test".into(),
            &server.uri(),
            14,
        )
        .unwrap();
        let store = ClickHouseState::new(
            crate::config::http_client().unwrap(),
            config.storage().reader().clone(),
        );
        let original = running_report.to_string();
        let digest = format!("{:x}", Sha256::digest(original.as_bytes()));
        let head = json!({"key": "report/test", "revision": 1, "digest": digest});
        let blob = json!({"key": "report/test", "revision": 1, "digest": digest, "data": original});
        let persisted = Arc::new(StdMutex::new(Vec::<Value>::new()));
        let captured = persisted.clone();
        let published = Arc::new(Notify::new());
        let notify = published.clone();
        Mock::given(method("POST"))
            .respond_with(move |request: &wiremock::Request| {
                let query = request
                    .url
                    .query_pairs()
                    .find(|(key, _)| key == "query")
                    .map(|(_, value)| value.into_owned())
                    .unwrap_or_default();
                if query.starts_with("SELECT") && query.contains("FROM lens_state_heads") {
                    return ResponseTemplate::new(200).set_body_string(format!("{head}\n"));
                }
                if query.starts_with("SELECT") && query.contains("FROM lens_state_blobs") {
                    return ResponseTemplate::new(200).set_body_string(format!("{blob}\n"));
                }
                if query.starts_with("INSERT INTO lens_state_blobs") {
                    let inserted: Value = serde_json::from_slice(&request.body).unwrap();
                    captured
                        .lock()
                        .unwrap()
                        .push(serde_json::from_str(inserted["data"].as_str().unwrap()).unwrap());
                }
                if query.starts_with("ALTER TABLE lens_state_heads") {
                    notify.notify_one();
                }
                ResponseTemplate::new(200)
            })
            .mount(&server)
            .await;
        let writes = Arc::new(Mutex::new(Instant::now()));
        let job_writes = writes.clone();
        let slots = Arc::new(Semaphore::new(0));
        let job_slots = slots.clone();
        tokio::time::pause();
        let mut work = Box::pin(async move {
            with_heartbeat(&store, "report/test", &job_writes, async move {
                let _slot = job_slots.acquire().await.unwrap();
            })
            .await;
        });
        assert!(futures_util::poll!(work.as_mut()).is_pending());
        let job = tokio::spawn(work);
        tokio::time::advance(HEARTBEAT_INTERVAL + Duration::from_millis(1)).await;
        tokio::time::resume();
        let completed = tokio::time::timeout(Duration::from_secs(2), published.notified()).await;
        assert!(
            completed.is_ok(),
            "heartbeat made {} storage requests and {} inserts",
            server.received_requests().await.unwrap().len(),
            persisted.lock().unwrap().len()
        );
        drop(writes.lock().await);
        assert!(!job.is_finished());
        let saved = persisted.lock().unwrap()[0].clone();
        let report: Report = serde_json::from_value(saved.clone()).unwrap();
        assert_eq!(
            report.mark_interrupted(Utc::now()).summary.status,
            Status::Running
        );
        assert_eq!(saved["progress"], running_report["progress"]);
        assert_ne!(saved["heartbeat_at"], running_report["heartbeat_at"]);
        if cancelled {
            job.abort();
            assert!(job.await.unwrap_err().is_cancelled());
        } else {
            slots.add_permits(1);
            job.await.unwrap();
        }
        tokio::time::pause();
        tokio::time::advance(HEARTBEAT_INTERVAL * 2).await;
        tokio::time::resume();
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(persisted.lock().unwrap().len(), 1);
    }

    #[fixture]
    fn slots() -> ReportSlots {
        ReportSlots::default()
    }

    #[rstest]
    fn active_plans_do_not_consume_report_capacity(slots: ReportSlots) {
        let plans = [slots.plan().unwrap(), slots.plan().unwrap()];
        assert!(matches!(slots.plan(), Err(Error::Busy)));
        let reports = [slots.run().unwrap(), slots.run().unwrap()];
        assert!(matches!(slots.run(), Err(Error::Busy)));
        drop(plans);
        assert!(slots.plan().is_ok());
        assert!(matches!(slots.run(), Err(Error::Busy)));
        drop(reports);
        assert!(slots.run().is_ok());
    }

    #[rstest]
    #[case::editable_template("cost", "Which coding task should we change?", None, true)]
    #[case::legacy_template("cost", "", None, true)]
    #[case::empty_custom("custom", "", None, false)]
    #[case::instructions("custom", "What should we change?", Some("Inspect handoffs.".into()), true)]
    #[case::long_instructions("custom", "What should we change?", Some("x".repeat(8001)), false)]
    fn request_keeps_edits_and_accepts_older_clients(
        #[case] template: &str,
        #[case] question: &str,
        #[case] instructions: Option<String>,
        #[case] valid: bool,
    ) {
        let now = Utc::now();
        let mut payload = json!({
            "template": template, "question": question,
            "start": now - TimeDelta::days(1), "end": now, "budget_usd": 0.25,
        });
        if let Some(instructions) = instructions {
            payload["instructions"] = json!(instructions);
        }
        let request: Request = serde_json::from_value(payload).unwrap();
        assert_eq!(request.validate(now).is_ok(), valid);
        assert_eq!(
            request.question(),
            if question.is_empty() {
                request.template.question()
            } else {
                question
            }
        );
    }

    #[rstest]
    #[case::default(None, SAMPLE_SIZE, true)]
    #[case::smaller(Some(1), 1, true)]
    #[case::larger(Some(MAX_TRACES), MAX_TRACES, true)]
    #[case::zero(Some(0), 0, false)]
    #[case::too_large(Some(MAX_TRACES + 1), MAX_TRACES + 1, false)]
    fn request_validates_and_preserves_trace_limit(
        #[case] max_traces: Option<u32>,
        #[case] selected: u32,
        #[case] valid: bool,
    ) {
        let now = Utc::now();
        let request: Request = serde_json::from_value(json!({
            "template": "cost", "start": now - TimeDelta::days(1), "end": now,
            "budget_usd": 1, "max_traces": max_traces,
        }))
        .unwrap();
        assert_eq!(request.validate(now).is_ok(), valid);
        assert_eq!(request.sample_size(), selected);
        let restored: Request =
            serde_json::from_value(serde_json::to_value(request).unwrap()).unwrap();
        assert_eq!(restored.max_traces, max_traces);
    }

    #[rstest]
    #[case::negative(json!(-1))]
    #[case::fractional(json!(1.5))]
    fn request_rejects_non_integer_trace_limit(#[case] max_traces: serde_json::Value) {
        let now = Utc::now();
        assert!(
            serde_json::from_value::<Request>(json!({
                "template": "cost", "start": now - TimeDelta::days(1), "end": now,
                "budget_usd": 1, "max_traces": max_traces,
            }))
            .is_err()
        );
    }
}
