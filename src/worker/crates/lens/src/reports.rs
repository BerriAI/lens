mod analysis;
mod backend;

use std::{sync::Arc, time::Duration};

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
use serde_json::json;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::{SampleRequest, SourceReader, gateway::Models, storage::ReportMetrics};
use analysis::{Citation, Document, Prepared, SAMPLE_SIZE};
use backend::ReportProgress;

const TIMEOUT: Duration = Duration::from_secs(60 * 60);
const PREFIX: &str = "report/";
const MAX_TRACES: u32 = 1000;

#[derive(Debug, thiserror::Error)]
enum Error {
    #[error("Sign in to Lens to access reports")]
    Unauthorized,
    #[error("This account cannot access or run reports")]
    Forbidden,
    #[error("Report not found")]
    NotFound,
    #[error("{0}")]
    Invalid(&'static str),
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
struct Report {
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
}

impl Report {
    fn mark_interrupted(mut self, now: DateTime<Utc>) -> Self {
        let last_activity = self
            .progress
            .as_ref()
            .map_or(self.summary.created_at, |progress| progress.updated_at);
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
struct Listing {
    configured: bool,
    reports: Vec<Summary>,
}

async fn list<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
) -> Result<Json<Listing>, Error> {
    authorize(&app, &headers, Method::GET).await?;
    let keys = app.store.keys(PREFIX, "", 1000).await?;
    let keys: Vec<_> = keys.iter().map(String::as_str).collect();
    let now = Utc::now();
    let mut reports = app
        .store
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
    Ok(Json(Listing {
        configured: !app.models.analysis().models().is_empty(),
        reports,
    }))
}

async fn read<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Report>, Error> {
    authorize(&app, &headers, Method::GET).await?;
    Uuid::parse_str(&id).map_err(|_| Error::NotFound)?;
    let snapshot = app.store.read(&format!("{PREFIX}{id}")).await?;
    if snapshot.value.is_null() {
        return Err(Error::NotFound);
    }
    let report: Report = serde_json::from_value(snapshot.value)?;
    Ok(Json(report.mark_interrupted(Utc::now())))
}

async fn plan<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> Result<Json<Plan>, Error> {
    authorize(&app, &headers, Method::POST).await?;
    request.validate(Utc::now())?;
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
        match tokio::time::timeout(TIMEOUT, execute(&app, &mut report)).await {
            Ok(()) => {}
            Err(_) => {
                report.summary.status = Status::Failed;
                report.error = Some("The report ran out of time. Try a smaller scope.".into());
            }
        }
        report.summary.completed_at = Some(Utc::now());
        if save(&app, &report).await.is_err() {
            tracing::warn!(%id, "Could not save the completed report");
        }
    });
    Ok((StatusCode::ACCEPTED, Json(summary)))
}

async fn save<R: SessionRepository>(app: &App<R>, report: &Report) -> Result<(), Error> {
    let snapshot = app
        .store
        .read(&format!("{PREFIX}{}", report.summary.id))
        .await?;
    let mut value = serde_json::to_value(report)?;
    if report.progress.is_none()
        && let Some(progress) = snapshot.value.get("progress")
    {
        value["progress"] = progress.clone();
    }
    app.store
        .commit(vec![Change {
            previous: snapshot,
            value,
        }])
        .await?;
    Ok(())
}

async fn execute<R: SessionRepository>(app: &App<R>, report: &mut Report) {
    let (plan, prepared) = prepare(app, &report.request).await;
    report.sampled_traces = plan.sampled_traces;
    report.metrics = Some(plan.metrics);
    let result = match prepared {
        Some(prepared) => {
            if save(app, report).await.is_err() {
                tracing::warn!(id = %report.summary.id, "Could not save report progress");
            }
            analysis::complete(
                prepared,
                app.store.clone(),
                format!("{PREFIX}{}", report.summary.id),
                app.model_slots.clone(),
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
                cursor: "",
            },
            &request.agents,
        )
        .await;
    let (metrics, sample) = match data {
        Ok(data) => data,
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
