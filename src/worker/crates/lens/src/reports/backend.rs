use std::{
    collections::{BTreeMap, BTreeSet},
    num::NonZeroU64,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use lens_analysis::{AnalysisModels, PrepareOptions, PreparedAnalysis, ResponseSchema};
use lens_contract::investigations::Scope;
use lens_investigations::AnalysisCheckpoint;
use litellm_storage_clickhouse::state::ClickHouseState;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{
    sync::{Mutex, Notify, Semaphore},
    time::Instant,
};

use crate::{
    Error, SourceReader,
    control::{JobBackend, JobClient},
    wire,
};

const INITIAL_OUTPUT_TOKENS: NonZeroU64 = NonZeroU64::new(8192).unwrap();

pub(super) async fn prepare_model(
    models: &AnalysisModels,
    model: &str,
    request: &wire::ModelRequest,
    options: PrepareOptions<'_>,
) -> Result<PreparedAnalysis, lens_analysis::Error> {
    models
        .prepare_with_initial_output_limit(model, request, options, INITIAL_OUTPUT_TOKENS)
        .await
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct ActiveTask {
    pub id: String,
    pub label: String,
    pub operations: Vec<wire::ActivityOperationsItem>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum TaskRole {
    Main,
    Subagent,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum TaskStatus {
    Running,
    Completed,
    Stopped,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct TaskProgress {
    pub id: String,
    pub label: String,
    pub role: TaskRole,
    pub status: TaskStatus,
    pub operations: Vec<wire::ActivityOperationsItem>,
    pub started_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct ReportProgress {
    pub stage: String,
    pub coverage: wire::Coverage,
    pub model_calls: u64,
    pub tool_calls: u64,
    #[serde(default)]
    pub subagents_started: u64,
    #[serde(default)]
    pub subagents_completed: u64,
    #[serde(default)]
    pub content_requests: u64,
    #[serde(default)]
    pub fetched_sessions: u64,
    #[serde(default)]
    pub fetched_spans: u64,
    #[serde(default)]
    pub fetched_bytes: u64,
    #[serde(default)]
    pub active_tasks: Vec<ActiveTask>,
    #[serde(default)]
    pub tasks: Vec<TaskProgress>,
    pub cost_usd: f64,
    #[serde(default = "unknown_cost")]
    pub cost_is_estimate: bool,
    pub updated_at: DateTime<Utc>,
}

fn unknown_cost() -> bool {
    true
}

impl Default for ReportProgress {
    fn default() -> Self {
        Self {
            stage: "Preparing investigation".into(),
            coverage: wire::Coverage::default(),
            model_calls: 0,
            tool_calls: 0,
            subagents_started: 0,
            subagents_completed: 0,
            content_requests: 0,
            fetched_sessions: 0,
            fetched_spans: 0,
            fetched_bytes: 0,
            active_tasks: Vec::new(),
            tasks: Vec::new(),
            cost_usd: 0.0,
            cost_is_estimate: false,
            updated_at: Utc::now(),
        }
    }
}

#[derive(Default)]
struct RunState {
    progress: ReportProgress,
    activity_calls: BTreeMap<String, u64>,
    tasks: BTreeMap<String, TaskProgress>,
    active_tasks: BTreeMap<String, ActiveTask>,
    fetched_sessions: BTreeSet<String>,
    fetched_spans: BTreeSet<(String, String)>,
    reviews: BTreeMap<String, wire::Review>,
    checkpoints: BTreeMap<String, AnalysisCheckpoint>,
}

impl RunState {
    fn publish_tasks(&mut self) {
        let mut tasks: Vec<_> = self.tasks.values().cloned().collect();
        tasks.sort_by_key(|task| (task.started_at, task.id.clone()));
        self.progress.subagents_started = tasks
            .iter()
            .filter(|task| task.role == TaskRole::Subagent)
            .count() as u64;
        self.progress.subagents_completed = tasks
            .iter()
            .filter(|task| task.role == TaskRole::Subagent && task.status == TaskStatus::Completed)
            .count() as u64;
        self.progress.tasks = tasks;
    }

    fn activity_outcome(&mut self, id: &str, completed: bool) {
        if let Some(task) = self.tasks.get_mut(id) {
            task.status = if completed {
                TaskStatus::Completed
            } else {
                TaskStatus::Stopped
            };
            task.operations.clear();
        }
        self.publish_tasks();
    }

    fn record_activity(&mut self, activity: &wire::Activity) {
        let task = self
            .tasks
            .entry(activity.id.clone())
            .or_insert_with(|| TaskProgress {
                id: activity.id.clone(),
                label: activity.label.clone(),
                role: if activity.id.starts_with("delegate:") {
                    TaskRole::Subagent
                } else {
                    TaskRole::Main
                },
                status: TaskStatus::Running,
                operations: Vec::new(),
                started_at: activity.started_at,
            });
        if task.status == TaskStatus::Running {
            task.operations = activity.operations.clone();
            if activity.finished {
                task.status = TaskStatus::Completed;
                task.operations.clear();
            }
        }
        if task.status != TaskStatus::Running {
            self.active_tasks.remove(&activity.id);
        } else {
            self.active_tasks.insert(
                activity.id.clone(),
                ActiveTask {
                    id: activity.id.clone(),
                    label: activity.label.clone(),
                    operations: activity.operations.clone(),
                },
            );
        }
        self.progress.active_tasks = self.active_tasks.values().cloned().collect();
        let calls = activity
            .tool_calls
            .iter()
            .filter(|count| count.name != wire::ToolCountName::Model)
            .fold(0_u64, |total, count| total.saturating_add(count.calls));
        let previous = self.activity_calls.entry(activity.id.clone()).or_default();
        *previous = (*previous).max(calls);
        self.progress.tool_calls = self
            .activity_calls
            .values()
            .fold(0_u64, |total, calls| total.saturating_add(*calls));
        self.publish_tasks();
    }

    fn record_content(&mut self, content: &wire::ExecutionContent) {
        self.progress.content_requests += 1;
        self.progress.fetched_bytes = content
            .parts
            .iter()
            .fold(self.progress.fetched_bytes, |total, part| {
                total.saturating_add(part.content.len() as u64)
            });
        if !content.parts.is_empty() {
            self.fetched_sessions.insert(content.execution.id.clone());
        }
        self.fetched_spans.extend(
            content
                .parts
                .iter()
                .map(|part| (part.execution_id.clone(), part.span_id.clone())),
        );
        self.progress.fetched_sessions = self.fetched_sessions.len() as u64;
        self.progress.fetched_spans = self.fetched_spans.len() as u64;
        self.progress.updated_at = Utc::now();
    }
}

struct Ledger {
    limit: f64,
    spent: f64,
    reservations: BTreeMap<u64, f64>,
    next_id: u64,
    finalization_allowance: Option<f64>,
}

struct Budget {
    ledger: StdMutex<Ledger>,
    changed: Notify,
}

struct Reservation {
    budget: Arc<Budget>,
    id: Option<u64>,
}

impl Budget {
    fn new(limit: f64) -> Self {
        Self {
            ledger: StdMutex::new(Ledger {
                limit,
                spent: 0.0,
                reservations: BTreeMap::new(),
                next_id: 0,
                finalization_allowance: None,
            }),
            changed: Notify::new(),
        }
    }

    fn protect_finalization(&self, amount: f64) -> Result<(), Error> {
        if !amount.is_finite() || amount < 0.0 {
            return Err(Error::InvalidRequest);
        }
        let mut ledger = self.ledger.lock().map_err(|_| Error::Unavailable)?;
        if ledger.finalization_allowance.is_some()
            || !ledger.reservations.is_empty()
            || ledger.spent != 0.0
        {
            return Err(Error::InvalidRequest);
        }
        if !ledger.limit.is_finite() || ledger.limit <= 0.0 || amount > ledger.limit {
            return Err(Error::ReportBudgetExceeded);
        }
        ledger.finalization_allowance = Some(amount);
        Ok(())
    }

    fn begin_finalization(&self) -> Result<(), Error> {
        self.ledger
            .lock()
            .map_err(|_| Error::Unavailable)?
            .finalization_allowance = Some(0.0);
        self.changed.notify_waiters();
        Ok(())
    }

    async fn reserve(self: &Arc<Self>, amount: f64) -> Result<Reservation, Error> {
        if !amount.is_finite() || amount < 0.0 {
            return Err(Error::InvalidRequest);
        }
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let mut ledger = self.ledger.lock().map_err(|_| Error::Unavailable)?;
                let available =
                    ledger.limit - ledger.spent - ledger.finalization_allowance.unwrap_or_default();
                if !ledger.limit.is_finite() || ledger.limit <= 0.0 || amount > available {
                    return Err(Error::ReportBudgetExceeded);
                }
                if amount + ledger.reservations.values().sum::<f64>() <= available {
                    let id = ledger.next_id;
                    ledger.next_id = id.checked_add(1).ok_or(Error::TooLarge)?;
                    ledger.reservations.insert(id, amount);
                    return Ok(Reservation {
                        budget: self.clone(),
                        id: Some(id),
                    });
                }
            }
            changed.await;
        }
    }
}

impl Reservation {
    fn settle(mut self, cost: f64) -> Result<f64, Error> {
        if !cost.is_finite() || cost < 0.0 {
            return Err(Error::InvalidRequest);
        }
        let mut ledger = self.budget.ledger.lock().map_err(|_| Error::Unavailable)?;
        if let Some(id) = self.id.take() {
            ledger.reservations.remove(&id);
        }
        ledger.spent += cost;
        let spent = ledger.spent;
        drop(ledger);
        self.budget.changed.notify_waiters();
        Ok(spent)
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            if let Ok(mut ledger) = self.budget.ledger.lock() {
                ledger.reservations.remove(&id);
            }
            self.budget.changed.notify_waiters();
        }
    }
}

pub(super) struct ReportBackend {
    source: SourceReader,
    scope: Scope,
    sample: wire::Sample,
    models: Arc<AnalysisModels>,
    model: String,
    budget: Arc<Budget>,
    store: ClickHouseState,
    report_key: String,
    state: Mutex<RunState>,
    writes: super::ReportWrites,
}

impl ReportBackend {
    pub fn new(
        source: SourceReader,
        scope: Scope,
        sample: wire::Sample,
        models: Arc<AnalysisModels>,
        settings: &wire::LensSettings,
        store: ClickHouseState,
        report_key: String,
    ) -> Self {
        let mut state = RunState::default();
        state.progress.coverage.eligible = sample.eligible;
        state.progress.coverage.selected = sample.executions.len() as i64;
        Self {
            source,
            scope,
            sample,
            models,
            model: settings.model.as_str().to_owned(),
            budget: Arc::new(Budget::new(settings.monthly_budget)),
            store,
            report_key,
            state: Mutex::new(state),
            writes: Arc::new(Mutex::new(Instant::now())),
        }
    }

    pub(super) fn with_writes(mut self, writes: super::ReportWrites) -> Self {
        self.writes = writes;
        self
    }

    pub fn client(self: &Arc<Self>, global_slots: Arc<Semaphore>, concurrency: usize) -> JobClient {
        JobClient::local(self.clone(), concurrency, global_slots)
    }

    pub async fn reserve_finalization(&self, estimate: f64) -> Result<(), Error> {
        self.budget.protect_finalization(estimate)?;
        self.state.lock().await.progress.updated_at = Utc::now();
        Ok(())
    }

    pub async fn begin_finalization(&self) -> Result<(), Error> {
        self.budget.begin_finalization()?;
        let mut state = self.state.lock().await;
        state.progress.stage = "Writing report".into();
        for task in state.tasks.values_mut() {
            if task.status == TaskStatus::Running {
                task.status = TaskStatus::Stopped;
                task.operations.clear();
            }
        }
        state.publish_tasks();
        state.active_tasks.clear();
        state.progress.active_tasks.clear();
        state.progress.updated_at = Utc::now();
        drop(state);
        self.persist().await
    }

    pub async fn snapshot(&self) -> ReportProgress {
        let mut progress = self.state.lock().await.progress.clone();
        if let Ok(ledger) = self.budget.ledger.lock() {
            progress.cost_usd = ledger.spent;
        }
        progress
    }

    pub async fn persist(&self) -> Result<(), Error> {
        self.persist_progress(false).await
    }

    async fn persist_progress(&self, content_update: bool) -> Result<(), Error> {
        let mut written = if content_update {
            match self.writes.try_lock() {
                Ok(written) => written,
                Err(_) => return Ok(()),
            }
        } else {
            self.writes.lock().await
        };
        if content_update && written.elapsed() < Duration::from_secs(1) {
            return Ok(());
        }
        let progress = serde_json::to_value(self.snapshot().await)?;
        let saved = self
            .store
            .update(
                &self.report_key,
                |current| with_progress(current, &progress),
                8,
            )
            .await?;
        if !saved.value.is_object() {
            return Err(Error::InvalidRequest);
        }
        *written = Instant::now();
        Ok(())
    }

    fn execution(&self, execution_id: &str) -> Result<&wire::Execution, Error> {
        self.sample
            .executions
            .iter()
            .find(|execution| execution.id == execution_id)
            .ok_or(Error::InvalidRequest)
    }

    async fn analyze(
        &self,
        request: &wire::ModelRequest,
        schema: Option<ResponseSchema<'_>>,
    ) -> Result<wire::ModelResult, Error> {
        let mut minimum_output_tokens = None;
        loop {
            let (result, larger) = self
                .complete(request, schema, minimum_output_tokens)
                .await?;
            let Some(minimum) = larger else {
                return Ok(result);
            };
            minimum_output_tokens = Some(minimum);
        }
    }

    async fn complete(
        &self,
        request: &wire::ModelRequest,
        schema: Option<ResponseSchema<'_>>,
        minimum_output_tokens: Option<NonZeroU64>,
    ) -> Result<(wire::ModelResult, Option<NonZeroU64>), Error> {
        let prepared = prepare_model(
            &self.models,
            &self.model,
            request,
            PrepareOptions {
                response_schema: schema,
                minimum_output_tokens,
            },
        )
        .await
        .map_err(provider_error)?;
        if prepared.context_exceeded {
            return Ok((
                wire::ModelResult {
                    content: String::new(),
                    context_exceeded: true,
                    cost: 0.0,
                    finish_reason: None,
                    refusal: None,
                },
                None,
            ));
        }
        let reservation = self.budget.reserve(prepared.estimate).await?;
        {
            let mut state = self.state.lock().await;
            state.progress.model_calls += 1;
            state.progress.updated_at = Utc::now();
        }
        self.persist().await?;
        if !crate::company::developer(&self.store).await {
            return Err(Error::Unavailable);
        }
        let completion = self.models.complete(&prepared).await;
        let result = match completion {
            Ok(completion) => {
                let spent = reservation.settle(completion.result.cost)?;
                let mut state = self.state.lock().await;
                state.progress.cost_usd = state.progress.cost_usd.max(spent);
                state.progress.cost_is_estimate |= completion.cost_is_estimate;
                state.progress.updated_at = Utc::now();
                let larger = (completion.result.finish_reason
                    == Some(wire::ModelResultFinishReason::Length))
                .then(|| prepared.larger_output())
                .flatten();
                Ok((completion.result, larger))
            }
            Err(error) => {
                drop(reservation);
                Err(provider_error(error))
            }
        };
        self.persist().await?;
        result
    }
}

fn with_progress(current: &Value, progress: &Value) -> Value {
    let mut value = current.clone();
    if let Some(object) = value.as_object_mut() {
        object.insert("progress".into(), progress.clone());
    }
    value
}

impl JobBackend for ReportBackend {
    fn query<'a>(
        &'a self,
        execution_ids: &'a [String],
        sql: &'a str,
    ) -> BoxFuture<'a, Result<Value, Error>> {
        Box::pin(async move {
            if execution_ids.is_empty() {
                return Err(Error::InvalidRequest);
            }
            let executions = execution_ids
                .iter()
                .map(|id| self.execution(id).cloned())
                .collect::<Result<Vec<_>, _>>()?;
            let result = self
                .source
                .report_query(&self.scope, &executions, sql)
                .await?;
            let bytes = serde_json::to_vec(&result)?.len() as u64;
            let mut state = self.state.lock().await;
            state.progress.fetched_bytes = state.progress.fetched_bytes.saturating_add(bytes);
            state.progress.updated_at = Utc::now();
            drop(state);
            self.persist_progress(true).await?;
            Ok(result)
        })
    }

    fn checkpoint<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<AnalysisCheckpoint>, Error>> {
        Box::pin(async move { Ok(self.state.lock().await.checkpoints.get(key).cloned()) })
    }

    fn save_checkpoint<'a>(
        &'a self,
        key: &'a str,
        checkpoint: &'a AnalysisCheckpoint,
    ) -> BoxFuture<'a, Result<AnalysisCheckpoint, Error>> {
        Box::pin(async move {
            self.state
                .lock()
                .await
                .checkpoints
                .insert(key.to_owned(), checkpoint.clone());
            Ok(checkpoint.clone())
        })
    }

    fn sample(&self) -> BoxFuture<'_, Result<wire::Sample, Error>> {
        Box::pin(async { Ok(self.sample.clone()) })
    }

    fn reviews(&self) -> BoxFuture<'_, Result<Vec<wire::Review>, Error>> {
        Box::pin(async { Ok(self.state.lock().await.reviews.values().cloned().collect()) })
    }

    fn content<'a>(
        &'a self,
        execution_id: &'a str,
        cursor: &'a str,
        offset: usize,
    ) -> BoxFuture<'a, Result<wire::ExecutionContent, Error>> {
        Box::pin(async move {
            let execution = self.execution(execution_id)?;
            let content = self
                .source
                .content(
                    &self.scope,
                    execution,
                    cursor,
                    Some(offset.try_into().map_err(|_| Error::InvalidRequest)?),
                )
                .await?;
            self.state.lock().await.record_content(&content);
            self.persist_progress(true).await?;
            Ok(content)
        })
    }

    fn model<'a>(
        &'a self,
        request: &'a wire::ModelRequest,
        schema: Option<ResponseSchema<'a>>,
    ) -> BoxFuture<'a, Result<wire::ModelResult, Error>> {
        Box::pin(self.analyze(request, schema))
    }

    fn progress<'a>(&'a self, progress: &'a wire::Progress) -> BoxFuture<'a, Result<(), Error>> {
        Box::pin(async move {
            if let Some(review) = &progress.review {
                self.execution(&review.execution_id)?;
            }
            let mut state = self.state.lock().await;
            if let Some(stage) = &progress.stage {
                state.progress.stage = stage.clone();
            }
            if let Some(coverage) = &progress.coverage {
                state.progress.coverage = coverage.clone();
            }
            if let Some(review) = &progress.review {
                state
                    .reviews
                    .insert(review.execution_id.clone(), review.clone());
            }
            if let Some(activity) = &progress.activity {
                state.record_activity(activity);
            }
            state.progress.updated_at = Utc::now();
            drop(state);
            self.persist().await
        })
    }

    fn activity_outcome<'a>(
        &'a self,
        id: &'a str,
        completed: bool,
    ) -> BoxFuture<'a, Result<(), Error>> {
        Box::pin(async move {
            self.state.lock().await.activity_outcome(id, completed);
            Ok(())
        })
    }

    fn finish<'a>(&'a self, result: &'a wire::Result) -> BoxFuture<'a, Result<(), Error>> {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            state.progress.coverage = result.coverage.clone();
            state.progress.updated_at = Utc::now();
            drop(state);
            self.persist().await
        })
    }
}

fn provider_error(error: lens_analysis::Error) -> Error {
    match error {
        lens_analysis::Error::Provider {
            status,
            retry_after,
            diagnostic,
        } => Error::Control {
            status,
            retry_after,
            diagnostic: Some(diagnostic.to_string()),
        },
        lens_analysis::Error::Timeout => Error::Control {
            status: 504,
            retry_after: None,
            diagnostic: Some("Analysis request timed out waiting for model output".into()),
        },
        lens_analysis::Error::Transport(error) => Error::Request(error),
        error => Error::Analysis(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::poll;
    use rstest::{fixture, rstest};
    use serde_json::json;
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};

    #[fixture]
    fn budget() -> Arc<Budget> {
        Arc::new(Budget::new(1.0))
    }

    #[fixture]
    fn delegate() -> wire::Activity {
        wire::Activity {
            id: "delegate:first".into(),
            phase: wire::ActivityPhase::Investigate,
            label: "Inspect failures".into(),
            execution_ids: Vec::new(),
            started_at: Utc::now(),
            finished: false,
            operations: Vec::new(),
            tool_calls: vec![wire::ToolCount {
                name: wire::ToolCountName::Read,
                calls: 2,
            }],
        }
    }

    #[fixture]
    async fn backend() -> (ReportBackend, MockServer) {
        let storage = MockServer::start().await;
        let config = litellm_traces_clickhouse::Config::new(
            "report_backend_test".into(),
            &storage.uri(),
            14,
        )
        .unwrap();
        let client = crate::config::http_client().unwrap();
        let store = ClickHouseState::new(client.clone(), config.storage().reader().clone());
        let state = crate::State::standalone(crate::Storage::new(
            config,
            client,
            "report-test-query-secret".into(),
        ));
        state
            .schema_ready
            .store(true, std::sync::atomic::Ordering::Relaxed);
        let source = SourceReader(Arc::new(state));
        let models = Arc::new(
            AnalysisModels::new(
                lens_analysis::bundled_catalog().unwrap(),
                Vec::new(),
                Default::default(),
            )
            .unwrap(),
        );
        let sample = serde_json::from_value(json!({
            "eligible": 2, "selected": 1,
            "executions": [{
                "id":"selected", "source":"traces", "trace_id":"trace",
                "trace_ref":"A".repeat(64),
                "team_id":"selected-team", "name":"Selected coding session",
                "start_time":"2026-01-01 00:00:00", "span_count":1, "root_seen":true
            }]
        }))
        .unwrap();
        let settings = serde_json::from_value(json!({
            "name":"Report", "model":"analysis", "monthly_budget":1.0
        }))
        .unwrap();
        (
            ReportBackend::new(
                source,
                Scope {
                    team_id: "selected-team".into(),
                    ..Scope::default()
                },
                sample,
                models,
                &settings,
                store,
                "report/test".into(),
            ),
            storage,
        )
    }

    #[rstest]
    #[tokio::test]
    async fn concurrent_requests_wait_for_actual_cost_before_reserving(budget: Arc<Budget>) {
        let first = budget.reserve(0.7).await.unwrap();
        let second = budget.reserve(0.7);
        tokio::pin!(second);
        assert!(poll!(second.as_mut()).is_pending());
        assert_eq!(first.settle(0.2).unwrap(), 0.2);
        let second = second.await.unwrap();
        assert_eq!(second.settle(0.5).unwrap(), 0.7);
        assert!(matches!(
            budget.reserve(0.4).await,
            Err(Error::ReportBudgetExceeded)
        ));
    }

    #[rstest]
    #[tokio::test]
    async fn waiting_request_fails_when_actual_cost_consumes_its_budget(budget: Arc<Budget>) {
        let first = budget.reserve(0.7).await.unwrap();
        let second = budget.reserve(0.7);
        tokio::pin!(second);
        assert!(poll!(second.as_mut()).is_pending());
        first.settle(0.4).unwrap();
        assert!(matches!(second.await, Err(Error::ReportBudgetExceeded)));
    }

    #[rstest]
    #[tokio::test]
    async fn investigation_preserves_finalization_allowance_and_final_quote_is_checked(
        budget: Arc<Budget>,
    ) {
        budget.protect_finalization(0.3).unwrap();
        budget.reserve(0.7).await.unwrap().settle(0.6).unwrap();
        assert!(matches!(
            budget.reserve(0.11).await,
            Err(Error::ReportBudgetExceeded)
        ));
        budget.begin_finalization().unwrap();
        assert!(matches!(
            budget.reserve(0.41).await,
            Err(Error::ReportBudgetExceeded)
        ));
        let synthesis = budget.reserve(0.3).await.unwrap();
        assert_eq!(synthesis.settle(0.3).unwrap(), 0.6 + 0.3);
    }

    #[rstest]
    #[tokio::test]
    async fn finalization_can_run_when_budget_does_not_allow_investigation(budget: Arc<Budget>) {
        budget.protect_finalization(1.0).unwrap();
        assert!(matches!(
            budget.reserve(0.1).await,
            Err(Error::ReportBudgetExceeded)
        ));
        budget.begin_finalization().unwrap();
        assert!(budget.reserve(1.0).await.is_ok());
    }

    #[rstest]
    #[tokio::test]
    async fn cancelled_reservation_releases_capacity(budget: Arc<Budget>) {
        let first = budget.reserve(0.7).await.unwrap();
        let second = budget.reserve(0.7);
        tokio::pin!(second);
        assert!(poll!(second.as_mut()).is_pending());
        drop(first);
        let second = second.await.unwrap();
        assert_eq!(second.settle(0.1).unwrap(), 0.1);
    }

    #[rstest]
    #[tokio::test]
    async fn refunded_quotes_do_not_leave_rounding_reservations(budget: Arc<Budget>) {
        let first = budget.reserve(0.1).await.unwrap();
        let second = budget.reserve(0.2).await.unwrap();
        drop(first);
        drop(second);
        let whole_budget = budget.reserve(1.0);
        tokio::pin!(whole_budget);
        assert!(matches!(
            poll!(whole_budget.as_mut()),
            std::task::Poll::Ready(Ok(_))
        ));
    }

    #[rstest]
    #[case::negative(-0.1)]
    #[case::not_a_number(f64::NAN)]
    #[case::infinite(f64::INFINITY)]
    #[tokio::test]
    async fn invalid_quotes_cannot_bypass_the_budget(budget: Arc<Budget>, #[case] quote: f64) {
        assert!(matches!(
            budget.reserve(quote).await,
            Err(Error::InvalidRequest)
        ));
    }

    #[rstest]
    fn progress_update_preserves_the_report_document_and_lifecycle() {
        let current = json!({"status":"completed","document":{"summary":"Keep the evidence"},"progress":{"model_calls":1},"request":{"budget_usd":1.0},"heartbeat_at":"2026-01-01T00:00:00Z"});
        let updated = with_progress(&current, &json!({"model_calls":2,"cost_usd":0.1}));
        assert_eq!(updated["document"], current["document"]);
        assert_eq!(updated["status"], current["status"]);
        assert_eq!(updated["request"], current["request"]);
        assert_eq!(updated["heartbeat_at"], current["heartbeat_at"]);
        assert_eq!(updated["progress"]["model_calls"], 2);
    }

    #[rstest]
    fn repeated_delegate_updates_do_not_double_count_work(mut delegate: wire::Activity) {
        let mut state = RunState::default();
        state.record_activity(&delegate);
        state.record_activity(&delegate);
        assert_eq!(state.progress.subagents_started, 1);
        assert_eq!(state.progress.subagents_completed, 0);
        assert_eq!(state.progress.tool_calls, 2);
        assert_eq!(state.progress.active_tasks[0].label, delegate.label);
        delegate.finished = true;
        state.record_activity(&delegate);
        state.record_activity(&delegate);
        assert_eq!(state.progress.subagents_completed, 1);
        assert_eq!(state.progress.tool_calls, 2);
        assert!(state.progress.active_tasks.is_empty());
        assert_eq!(state.progress.tasks[0].label, delegate.label);
        assert_eq!(state.progress.tasks[0].status, TaskStatus::Completed);
        delegate.id = "delegate:second".into();
        delegate.finished = false;
        delegate.tool_calls[0].calls = 3;
        state.record_activity(&delegate);
        assert_eq!(state.progress.subagents_started, 2);
        assert_eq!(state.progress.subagents_completed, 1);
        assert_eq!(state.progress.tool_calls, 5);
    }

    #[rstest]
    fn task_outcomes_preserve_main_and_subagent_history(mut delegate: wire::Activity) {
        let mut state = RunState::default();
        let main = wire::Activity {
            id: "report:main".into(),
            label: "Investigate the question".into(),
            ..delegate.clone()
        };
        state.record_activity(&main);
        state.record_activity(&delegate);
        state.activity_outcome(&delegate.id, false);
        delegate.finished = true;
        state.record_activity(&delegate);
        state.record_activity(&delegate);
        let child = state
            .progress
            .tasks
            .iter()
            .find(|task| task.role == TaskRole::Subagent)
            .unwrap();
        assert_eq!(child.status, TaskStatus::Stopped);
        assert!(child.operations.is_empty());
        assert_eq!(state.progress.subagents_completed, 0);
        let main = state
            .progress
            .tasks
            .iter()
            .find(|task| task.role == TaskRole::Main)
            .unwrap();
        assert_eq!(main.status, TaskStatus::Running);
    }

    #[fixture]
    async fn model_backend(
        #[default(false)] catalog_default: bool,
        #[future(awt)] backend: (ReportBackend, MockServer),
    ) -> (ReportBackend, MockServer, MockServer) {
        use sha2::{Digest, Sha256};
        let (mut backend, storage) = backend;
        let original = json!({"status":"running"}).to_string();
        let digest = format!("{:x}", Sha256::digest(original.as_bytes()));
        let head = json!({"key":"report/test","revision":1,"digest":digest});
        let blob = json!({"key":"report/test","revision":1,"digest":digest,"data":original});
        Mock::given(method("POST"))
            .respond_with(move |request: &wiremock::Request| {
                let query = request
                    .url
                    .query_pairs()
                    .find(|(key, _)| key == "query")
                    .map(|(_, value)| value.into_owned())
                    .unwrap_or_default();
                let requests_report = std::str::from_utf8(&request.body)
                    .unwrap()
                    .contains(r#""report/test""#);
                if requests_report
                    && query.starts_with("SELECT")
                    && query.contains("FROM lens_state_heads")
                {
                    return ResponseTemplate::new(200).set_body_string(format!("{head}\n"));
                }
                if requests_report
                    && query.starts_with("SELECT")
                    && query.contains("FROM lens_state_blobs")
                {
                    return ResponseTemplate::new(200).set_body_string(format!("{blob}\n"));
                }
                ResponseTemplate::new(200)
            })
            .mount(&storage)
            .await;
        let provider = MockServer::start().await;
        backend.models = Arc::new(
            AnalysisModels::new(
                lens_analysis::bundled_catalog().unwrap(),
                vec![lens_analysis::Deployment {
                    name: "analysis".into(),
                    model: "report-fixture-model".into(),
                    provider: lens_analysis::Provider::Anthropic,
                    api_base: Some(provider.uri().parse().unwrap()),
                    api_key: lens_analysis::Secret::new("fixture"),
                    input_cost_per_token: Some(1e-6),
                    output_cost_per_token: Some(if catalog_default { 4.5e-6 } else { 1e-4 }),
                    cache_rates: Default::default(),
                    capacity: lens_inference::ModelCapacity {
                        max_input_tokens: NonZeroU64::new(64000),
                        max_output_tokens: NonZeroU64::new(if catalog_default {
                            128000
                        } else {
                            256
                        }),
                    },
                    output_limits: lens_inference::OutputLimits {
                        max_tokens: (!catalog_default).then(|| NonZeroU64::new(64).unwrap()),
                        ..Default::default()
                    },
                }],
                Default::default(),
            )
            .unwrap(),
        );
        (backend, storage, provider)
    }

    #[rstest]
    #[tokio::test]
    async fn large_model_limit_leaves_budget_for_both_report_phases(
        #[with(true)]
        #[future(awt)]
        model_backend: (ReportBackend, MockServer, MockServer),
    ) {
        let (backend, _storage, provider) = model_backend;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "model":"report-fixture-model", "stop_reason":"end_turn",
                "content":[{"type":"text","text":"{}"}],
                "usage":{"input_tokens":40,"output_tokens":20}
            })))
            .expect(2)
            .mount(&provider)
            .await;
        let writer = crate::model::request(
            wire::ModelRequestPurpose::Investigate,
            json!({"task":"Write the report"}),
        )
        .unwrap();
        let estimate = prepare_model(
            &backend.models,
            &backend.model,
            &writer,
            PrepareOptions::default(),
        )
        .await
        .unwrap()
        .estimate;
        backend.reserve_finalization(estimate).await.unwrap();
        let review = crate::model::request(
            wire::ModelRequestPurpose::Investigate,
            json!({"task":"Read the trace"}),
        )
        .unwrap();

        backend.analyze(&review, None).await.unwrap();
        backend.begin_finalization().await.unwrap();
        backend.analyze(&writer, None).await.unwrap();

        let progress = backend.snapshot().await;
        assert_eq!(progress.model_calls, 2);
        assert!(progress.cost_usd > 0.0 && progress.cost_usd < 1.0);
    }

    #[rstest]
    #[case::room_to_retry(1.0, true)]
    #[case::cannot_reserve_retry(0.02, false)]
    #[tokio::test]
    async fn truncated_report_turn_grows_output_within_budget(
        #[future(awt)] model_backend: (ReportBackend, MockServer, MockServer),
        #[case] limit: f64,
        #[case] can_retry: bool,
    ) {
        let (mut backend, _storage, provider) = model_backend;
        Mock::given(method("POST"))
            .respond_with(|request: &wiremock::Request| {
                let request: Value = request.body_json().unwrap();
                let (text, stop, tokens) = if request["max_tokens"] == 64 {
                    ("{\"findings\":[", "max_tokens", 64)
                } else {
                    ("{\"findings\":[]}", "end_turn", 20)
                };
                ResponseTemplate::new(200).set_body_json(json!({
                    "model":"report-fixture-model", "stop_reason":stop,
                    "content":[{"type":"text","text":text}],
                    "usage":{"input_tokens":40,"output_tokens":tokens}
                }))
            })
            .mount(&provider)
            .await;
        backend.budget = Arc::new(Budget::new(limit));
        backend.reserve_finalization(0.001).await.unwrap();
        let request = crate::model::request(
            wire::ModelRequestPurpose::Investigate,
            json!({"task":"Return the evidence findings"}),
        )
        .unwrap();

        let result = backend.analyze(&request, None).await;

        let expected_allowances = if can_retry { vec![64, 256] } else { vec![64] };
        let allowances: Vec<_> = provider
            .received_requests()
            .await
            .unwrap()
            .iter()
            .map(|request| {
                request.body_json::<Value>().unwrap()["max_tokens"]
                    .as_u64()
                    .unwrap()
            })
            .collect();
        assert_eq!(allowances, expected_allowances);
        if can_retry {
            let result = result.unwrap();
            assert_eq!(result.content, "{\"findings\":[]}");
            assert_eq!(result.finish_reason, None);
        } else {
            assert!(matches!(result, Err(Error::ReportBudgetExceeded)));
        }
        let progress = backend.snapshot().await;
        assert_eq!(progress.model_calls, allowances.len() as u64);
        let cost = if can_retry { 0.00848 } else { 0.00644 };
        assert!((progress.cost_usd - cost).abs() < 1e-10);
    }

    #[rstest]
    #[case::invalid_observation(false)]
    #[case::transient_provider_error(true)]
    #[tokio::test]
    async fn final_writer_retries_before_falling_back(
        #[future(awt)] model_backend: (ReportBackend, MockServer, MockServer),
        #[case] provider_error: bool,
    ) {
        let (backend, _storage, provider) = model_backend;
        let calls = std::sync::atomic::AtomicUsize::new(0);
        Mock::given(method("POST"))
            .respond_with(move |_: &wiremock::Request| {
                let first = calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed) == 0;
                if first && provider_error {
                    return ResponseTemplate::new(500).set_body_json(json!({
                        "type": "error", "error": {"type": "api_error", "message": "Internal server error"}
                    }));
                }
                let observation = if first {
                    "x".repeat(1401)
                } else {
                    "The same checks passed twice.".into()
                };
                let report = json!({"summary": "Skip the duplicate checks.", "sections": [{
                    "heading": "Skip duplicate checks", "observation": observation,
                    "recommendation": "Keep the first run.", "verification": "Compare the results.",
                    "citations": [0, 0]
                }]});
                ResponseTemplate::new(200).set_body_json(json!({
                    "model": "report-fixture-model", "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": report.to_string()}],
                    "usage": {"input_tokens": 40, "output_tokens": 20}
                }))
            })
            .expect(2)
            .mount(&provider)
            .await;
        let client = Arc::new(backend).client(Arc::new(Semaphore::new(1)), 1);
        let prompt = crate::model::request(
            wire::ModelRequestPurpose::Investigate,
            json!({"allowed_citations": [0]}),
        )
        .unwrap();

        let document = super::super::analysis::write(&client, prompt, &BTreeSet::from([0]))
            .await
            .unwrap();

        let document = serde_json::to_value(document).unwrap();
        assert!(document.get("incomplete_reason").is_none());
        assert_eq!(
            document["sections"][0]["observation"],
            "The same checks passed twice."
        );
        assert_eq!(document["sections"][0]["citations"], json!([0]));
        let received = provider.received_requests().await.unwrap();
        if !provider_error {
            let retry: Value = received[1].body_json().unwrap();
            let feedback: Value =
                serde_json::from_str(retry["messages"][2]["content"][0]["text"].as_str().unwrap())
                    .unwrap();
            assert!(
                feedback["validation_errors"]
                    .as_str()
                    .unwrap()
                    .contains("1400")
            );
        }
    }

    #[rstest]
    #[tokio::test]
    async fn content_loading_persists_live_bytes_and_tasks_at_most_once_per_second(
        #[future(awt)] backend: (ReportBackend, MockServer),
        mut delegate: wire::Activity,
    ) {
        use sha2::{Digest, Sha256};
        let (backend, storage) = backend;
        let original = json!({"status":"running","request":{"budget_usd":1.0}}).to_string();
        let digest = format!("{:x}", Sha256::digest(original.as_bytes()));
        let head = json!({"key":"report/test","revision":1,"digest":digest});
        let blob = json!({"key":"report/test","revision":1,"digest":digest,"data":original});
        let writes = Arc::new(StdMutex::new(Vec::<Value>::new()));
        let captured = writes.clone();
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
                if !query.is_empty() {
                    return ResponseTemplate::new(200);
                }
                ResponseTemplate::new(200).set_body_json(json!({"data":[{
                    "span_id":"recorded-span","parent_span_id":"","name":"Command","kind":"tool",
                    "start_time":"2026-01-01 00:00:00","end_time":"2026-01-01 00:00:01",
                    "content":"λ evidence","truncated":0
                }]}))
            })
            .mount(&storage)
            .await;
        delegate.operations = vec![wire::ActivityOperationsItem::Python];
        backend
            .progress(&wire::Progress {
                activity: Some(delegate),
                ..Default::default()
            })
            .await
            .unwrap();
        writes.lock().unwrap().clear();
        backend.content("selected", "", 0).await.unwrap();
        assert!(writes.lock().unwrap().is_empty());
        tokio::time::sleep(Duration::from_millis(1050)).await;
        backend.content("selected", "", 0).await.unwrap();
        backend.content("selected", "", 0).await.unwrap();
        {
            let saved = writes.lock().unwrap();
            assert_eq!(saved.len(), 1);
            assert_eq!(saved[0]["progress"]["content_requests"], 2);
            assert_eq!(
                saved[0]["progress"]["fetched_bytes"],
                2 * "λ evidence".len()
            );
            assert_eq!(
                saved[0]["progress"]["active_tasks"][0]["label"],
                "Inspect failures"
            );
            assert_eq!(
                saved[0]["progress"]["active_tasks"][0]["operations"],
                json!(["python"])
            );
            assert_eq!(saved[0]["status"], "running");
        }
        backend.begin_finalization().await.unwrap();
        let progress = backend.snapshot().await;
        assert_eq!(progress.stage, "Writing report");
        assert!(progress.active_tasks.is_empty());
        assert_eq!(progress.tasks[0].status, TaskStatus::Stopped);
        assert_eq!(progress.tasks[0].label, "Inspect failures");
    }

    #[rstest]
    #[tokio::test]
    async fn unselected_execution_is_rejected_before_storage_access(
        #[future(awt)] backend: (ReportBackend, MockServer),
    ) {
        let (backend, storage) = backend;
        assert!(matches!(
            backend.content("outside-selection", "", 0).await,
            Err(Error::InvalidRequest)
        ));
        assert!(storage.received_requests().await.unwrap().is_empty());
    }

    #[rstest]
    #[case::empty(Vec::new())]
    #[case::unselected(vec!["unselected".into()])]
    #[case::mixed(vec!["selected".into(), "unselected".into()])]
    #[tokio::test]
    async fn query_rejects_executions_outside_frozen_sample(
        #[future(awt)] backend: (ReportBackend, MockServer),
        #[case] ids: Vec<String>,
    ) {
        let (backend, storage) = backend;
        assert!(matches!(
            backend.query(&ids, "SELECT count() FROM spans").await,
            Err(Error::InvalidRequest)
        ));
        assert!(storage.received_requests().await.unwrap().is_empty());
    }

    #[rstest]
    #[tokio::test]
    async fn scoped_query_counts_loaded_bytes_without_claiming_sessions_were_reviewed(
        #[future(awt)] backend: (ReportBackend, MockServer),
    ) {
        let (backend, storage) = backend;
        let result = json!({"meta":[],"data":[{"tool":"λ setup","calls":23}],"rows":1});
        Mock::given(method("POST"))
            .and(wiremock::matchers::body_string_contains("AS trace_ref"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[]})))
            .with_priority(1)
            .mount(&storage)
            .await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(&result))
            .mount(&storage)
            .await;
        let _write = backend.writes.lock().await;
        let ids = vec!["selected".into()];
        let reading = backend.query(&ids, "SELECT count() FROM otel_traces");
        tokio::pin!(reading);
        assert!(poll!(reading.as_mut()).is_pending());
        assert!(backend.state.try_lock().is_ok());
        assert_eq!(reading.await.unwrap(), result);
        let progress = backend.snapshot().await;
        assert_eq!(
            progress.fetched_bytes,
            serde_json::to_vec(&result).unwrap().len() as u64
        );
        assert_eq!(progress.content_requests, 0);
        assert_eq!(progress.fetched_sessions, 0);
        assert_eq!(progress.fetched_spans, 0);
        assert_eq!(progress.coverage.investigated, 0);
    }

    #[rstest]
    #[tokio::test]
    async fn snapshot_preserves_settled_cost_before_progress_is_published(
        #[future(awt)] backend: (ReportBackend, MockServer),
    ) {
        let (backend, _) = backend;
        backend
            .budget
            .reserve(0.7)
            .await
            .unwrap()
            .settle(0.2)
            .unwrap();
        assert_eq!(backend.snapshot().await.cost_usd, 0.2);
    }

    #[rstest]
    #[tokio::test]
    async fn selected_content_preserves_scope_cursor_offset_and_complete_text(
        #[future(awt)] backend: (ReportBackend, MockServer),
    ) {
        let (backend, storage) = backend;
        let content = "λ".repeat(8001);
        let row = json!({
            "span_id":"recorded-span", "parent_span_id":"", "name":"Command",
            "kind":"tool", "start_time":"2026-01-01 00:00:00",
            "end_time":"2026-01-01 00:00:01", "content":content, "truncated":0,
        });
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": [row]})))
            .expect(2)
            .mount(&storage)
            .await;
        let reading = backend.content("selected", "previous-span", 8123);
        tokio::pin!(reading);
        assert!(poll!(reading.as_mut()).is_pending());
        assert!(backend.state.try_lock().is_ok());
        assert!(backend.writes.try_lock().is_ok());
        let returned = reading.await.unwrap();
        assert_eq!(returned.execution.id, "selected");
        assert_eq!(returned.parts[0].content, content);
        backend
            .content("selected", "previous-span", 8123)
            .await
            .unwrap();
        let requests = storage.received_requests().await.unwrap();
        let body = String::from_utf8(requests[0].body.clone()).unwrap();
        assert!(body.contains("name=\"param_cursor\"\r\n\r\nprevious-span\r\n"));
        assert!(body.contains("name=\"param_offset\"\r\n\r\n8124\r\n"));
        assert!(body.contains("name=\"param_team\"\r\n\r\nselected-team\r\n"));
        assert!(body.contains("name=\"param_id\"\r\n\r\ntrace\r\n"));
        let progress = backend.snapshot().await;
        assert_eq!(progress.coverage.selected, 1);
        assert_eq!(progress.coverage.screened, 0);
        assert_eq!(progress.content_requests, 2);
        assert_eq!(progress.fetched_sessions, 1);
        assert_eq!(progress.fetched_spans, 1);
        assert_eq!(progress.fetched_bytes, 2 * content.len() as u64);
    }
}
