use crate::error::TraceDeletionError as Error;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, Method, StatusCode},
    routing::{get, post},
};
use chrono::Utc;
use lens_auth::Authentication;
use lens_contract::auth::Role;
use litellm_storage_clickhouse::{
    sessions::Sessions,
    state::{Change, ClickHouseState, Snapshot},
};
use litellm_traces_clickhouse::deletion::{
    Deletions, Preview, Progress, TRACE_SPAN_STEP, step_label, table_count, total_steps,
};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::sync::Mutex;
use uuid::Uuid;

const CURRENT: &str = "trace-deletion/current";
const MAX_TRANSPORT_FAILURES: u32 = 12;
const NO_PROGRESS_MS: i64 = 60_000;

fn is_transport(error: &litellm_traces_clickhouse::Error) -> bool {
    matches!(
        error,
        litellm_traces_clickhouse::Error::Storage(litellm_storage_clickhouse::Error::Transport)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Running,
    Completed,
    Failed,
}

#[derive(Clone, Deserialize, Serialize)]
struct Job {
    #[serde(flatten)]
    preview: Preview,
    status: Status,
    step: usize,
    lease_until_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    step_started_at_ms: Option<i64>,
    #[serde(default)]
    completed_table_steps: usize,
    #[serde(default)]
    table_steps_elapsed_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cleared_at_ms: Option<i64>,
    #[serde(default)]
    step_submitted: bool,
    #[serde(default)]
    step_parts_total: u64,
    #[serde(default)]
    step_parts_left: u64,
    #[serde(default)]
    transport_failures: u32,
    #[serde(default)]
    mutation_retrying: bool,
    #[serde(default)]
    waiting_for_span_mutation: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_progress_at_ms: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum WaitReason {
    StorageRetry,
    NoProgress,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
struct JobView {
    #[serde(flatten)]
    preview: Preview,
    status: Status,
    step: usize,
    total_steps: usize,
    step_label: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    wait_reason: Option<WaitReason>,
    lease_until_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    step_progress: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    eta_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cleared_at_ms: Option<i64>,
}

impl Job {
    fn view(self, now_ms: i64) -> JobView {
        let total = total_steps(&self.preview);
        let label = if self.status == Status::Completed {
            "Completed"
        } else if self.waiting_for_span_mutation {
            "Waiting for ClickHouse to finish the original span deletion"
        } else {
            step_label(&self.preview, self.step)
        };
        let eta_ms = self.estimate_eta_ms(total, now_ms);
        let step_progress = self.step_progress();
        let wait_reason = self.wait_reason(now_ms);
        JobView {
            preview: self.preview,
            status: self.status,
            step: self.step,
            total_steps: total,
            step_label: label,
            wait_reason,
            lease_until_ms: self.lease_until_ms,
            started_at_ms: self.started_at_ms,
            step_progress,
            eta_ms,
            cleared_at_ms: self.cleared_at_ms,
        }
    }

    fn wait_reason(&self, now_ms: i64) -> Option<WaitReason> {
        if self.status != Status::Running {
            None
        } else if self.mutation_retrying || self.transport_failures > 0 {
            Some(WaitReason::StorageRetry)
        } else if self.waiting_for_span_mutation {
            None
        } else if self
            .last_progress_at_ms
            .or(self.step_started_at_ms)
            .or(self.started_at_ms)
            .is_some_and(|at| now_ms.saturating_sub(at) >= NO_PROGRESS_MS)
        {
            Some(WaitReason::NoProgress)
        } else {
            None
        }
    }

    fn step_progress(&self) -> Option<f64> {
        (self.status == Status::Running && self.step_parts_total > 0).then(|| {
            let done = self.step_parts_total.saturating_sub(self.step_parts_left);
            done as f64 / self.step_parts_total as f64
        })
    }

    fn estimate_eta_ms(&self, total: usize, now_ms: i64) -> Option<u64> {
        if self.status != Status::Running || self.completed_table_steps == 0 {
            return None;
        }
        let remaining_steps = total.saturating_sub(self.step);
        if remaining_steps == 0 {
            return Some(0);
        }
        let completed = self.completed_table_steps as u64;
        let current_elapsed = self
            .step_started_at_ms
            .map(|started| (now_ms - started).max(0) as u64)
            .unwrap_or(0);
        let avg_completed = self.table_steps_elapsed_ms / completed;
        let avg_with_current =
            self.table_steps_elapsed_ms.saturating_add(current_elapsed) / (completed + 1);
        let effective_avg = avg_completed.max(avg_with_current);
        let remaining_current = match self.step_progress() {
            Some(progress) if progress > 0.0 => {
                (current_elapsed as f64 * (1.0 - progress) / progress) as u64
            }
            _ => effective_avg.saturating_sub(current_elapsed),
        };
        let remaining_future = effective_avg.saturating_mul((remaining_steps - 1) as u64);
        Some(remaining_current.saturating_add(remaining_future))
    }
}

struct App {
    auth: Arc<Authentication<Sessions>>,
    traces: Deletions,
    state: Arc<crate::State>,
    worker: Mutex<()>,
}

#[derive(Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case", deny_unknown_fields)]
enum Selection {
    All {},
    Activity {},
    Service { service: String },
}

pub(crate) fn router(auth: Arc<Authentication<Sessions>>, state: Arc<crate::State>) -> Router {
    let app = Arc::new(App {
        traces: Deletions {
            client: state.storage.client.clone(),
            connection: state.storage.config.storage().reader().clone(),
        },
        auth,
        state,
        worker: Mutex::new(()),
    });
    app.resume(false);
    Router::new()
        .route("/lens/admin/trace-deletions", get(current))
        .route("/lens/admin/trace-deletions/services", get(services))
        .route("/lens/admin/trace-deletions/preview", post(preview))
        .route(
            "/lens/admin/trace-deletions/{id}",
            get(status).post(confirm),
        )
        .with_state(app)
}

pub(crate) async fn clearing_activity(
    store: &ClickHouseState,
) -> Result<bool, litellm_storage_clickhouse::Error> {
    let job = store.read(CURRENT).await?.value;
    Ok(job["status"] == "running" && job["activity"].is_object())
}

impl App {
    fn store(&self) -> &ClickHouseState {
        &self.auth.sessions.0
    }

    async fn receipt(&self, id: &str) -> Result<Option<Job>, Error> {
        Ok(serde_json::from_value(
            self.store().read(&receipt_key(id)).await?.value,
        )?)
    }

    async fn admin(&self, headers: &HeaderMap, method: Method) -> Result<(), Error> {
        let identity = lens_server::auth::identity(&self.auth, headers, &method).await?;
        if identity.user_role != Role::ProxyAdmin {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    async fn current(&self) -> Result<(Snapshot, Option<Job>), Error> {
        let snapshot = self.store().read(CURRENT).await?;
        let job = serde_json::from_value(snapshot.value.clone())?;
        Ok((snapshot, job))
    }

    async fn save(
        &self,
        previous: Snapshot,
        job: &Job,
        mut changes: Vec<Change>,
    ) -> Result<(), Error> {
        let value = serde_json::to_value(job)?;
        changes.push(Change {
            previous,
            value: value.clone(),
        });
        if job.status == Status::Completed {
            let previous = self.store().read(&receipt_key(&job.preview.id)).await?;
            changes.push(Change { previous, value });
        }
        Ok(self.store().commit(changes).await?)
    }

    async fn prune_sample(&self, id: &str) -> Result<Option<Change>, Error> {
        let previous = self.store().read(crate::company::RECENT_SAMPLE).await?;
        let Some(mut sample) =
            serde_json::from_value::<Option<Vec<String>>>(previous.value.clone())?
        else {
            return Ok(None);
        };
        let deleted = self.traces.selected_sample(id, &sample).await?;
        if deleted.is_empty() {
            return Ok(None);
        }
        sample.retain(|reference| !deleted.contains(reference));
        let value = serde_json::to_value((!sample.is_empty()).then_some(sample))?;
        Ok(Some(Change { previous, value }))
    }

    fn resume(self: &Arc<Self>, only_if_idle: bool) {
        let app = self.clone();
        tokio::spawn(async move {
            let _worker = if only_if_idle {
                let Ok(guard) = app.worker.try_lock() else {
                    return;
                };
                guard
            } else {
                app.worker.lock().await
            };
            loop {
                match app.advance().await {
                    Ok(None) => return,
                    Ok(Some(delay)) => tokio::time::sleep(delay).await,
                    Err(Error::Storage(litellm_storage_clickhouse::Error::StateConflict)) => {
                        continue;
                    }
                    Err(error) => {
                        tracing::warn!(%error,"Could not advance trace deletion");
                        tokio::time::sleep(Duration::from_secs(15)).await;
                    }
                }
            }
        });
    }

    async fn advance(&self) -> Result<Option<Duration>, Error> {
        let (previous, Some(mut job)) = self.current().await? else {
            return Ok(None);
        };
        if job.status == Status::Completed {
            self.traces.release(&job.preview).await?;
            return Ok(None);
        }
        if job.status == Status::Failed {
            return Ok(None);
        }
        let now = Utc::now().timestamp_millis();
        if job.lease_until_ms > now {
            return Ok(Some(Duration::from_millis(
                (job.lease_until_ms - now) as u64,
            )));
        }
        let step_started_at_ms = job.step_started_at_ms;
        job.lease_until_ms = now + 180_000;
        job.step_started_at_ms = Some(step_started_at_ms.unwrap_or(now));
        self.save(previous, &job, vec![]).await?;
        let claimed = self.store().read(CURRENT).await?;
        if claimed.value != serde_json::to_value(&job)? {
            return Ok(Some(Duration::ZERO));
        }
        let rollup = if job.preview.activity.is_some() {
            let Some(lease) = crate::company::deletion_lease(self.store(), &job.preview.id).await?
            else {
                job.lease_until_ms = 0;
                job.step_started_at_ms = step_started_at_ms;
                self.save(claimed, &job, vec![]).await?;
                return Ok(Some(Duration::from_secs(2)));
            };
            Some(lease)
        } else {
            None
        };
        let step_before = job.step;
        let tables = table_count(&job.preview);
        let mut delay = Duration::ZERO;
        let recovery = if job.step == TRACE_SPAN_STEP
            && job.step_submitted
            && !job.waiting_for_span_mutation
        {
            let request = self
                .store()
                .read(&span_recovery_key(&job.preview.id))
                .await?;
            (request.value == true).then_some(request)
        } else {
            None
        };
        let progress = if recovery.is_some() {
            self.traces.recover_spans(&job.preview).await
        } else {
            self.traces
                .advance(&job.preview, job.step, job.step_submitted)
                .await
        };
        job.transport_failures = match &progress {
            Err(error) if is_transport(error) => job.transport_failures.saturating_add(1),
            _ => 0,
        };
        match progress {
            Ok(Progress::NextStep(step)) => {
                if step_before >= 1 && step_before <= tables {
                    let started = job.step_started_at_ms.unwrap_or(now);
                    let elapsed = (Utc::now().timestamp_millis() - started).max(0) as u64;
                    job.completed_table_steps = job.completed_table_steps.saturating_add(1);
                    job.table_steps_elapsed_ms = job.table_steps_elapsed_ms.saturating_add(elapsed);
                }
                job.step = step;
                job.last_progress_at_ms = Some(Utc::now().timestamp_millis());
                job.mutation_retrying = false;
                job.waiting_for_span_mutation = false;
                job.step_started_at_ms = None;
                job.step_submitted = false;
                job.step_parts_total = 0;
                job.step_parts_left = 0;
            }
            Ok(Progress::Deleting {
                parts_left,
                failure,
            }) => {
                if !failure.is_empty() {
                    tracing::warn!(%failure, step=job.step, "Trace deletion mutation is retrying");
                }
                if !job.step_submitted || parts_left < job.step_parts_left {
                    job.last_progress_at_ms = Some(Utc::now().timestamp_millis());
                }
                job.mutation_retrying = !failure.is_empty();
                job.step_submitted = true;
                job.step_parts_total = job.step_parts_total.max(parts_left);
                job.step_parts_left = parts_left;
                delay = Duration::from_secs(1);
            }
            Ok(Progress::WaitingForSpanMutation) => {
                job.waiting_for_span_mutation = true;
                delay = Duration::from_secs(1);
            }
            Ok(Progress::ClearedAt(at)) => {
                self.state.storage.invalidate_trace_cache();
                job.cleared_at_ms = Some(at);
                job.status = Status::Completed;
                job.step_started_at_ms = None;
            }
            Err(error)
                if is_transport(&error) && job.transport_failures < MAX_TRANSPORT_FAILURES =>
            {
                tracing::warn!(%error, step=job.step, attempt=job.transport_failures, "Trace deletion step will retry");
                delay = Duration::from_secs(5);
            }
            Err(error) => {
                tracing::warn!(%error, step=job.step, "Trace deletion step failed");
                job.status = Status::Failed;
                job.step_started_at_ms = None;
            }
        }
        job.lease_until_ms = 0;
        let mut changes = Vec::new();
        if let Some(lease) = rollup
            && job.status != Status::Running
        {
            if job.status == Status::Completed {
                changes = crate::company::reset_usage_state(self.store()).await?;
            }
            changes.push(Change {
                previous: lease,
                value: serde_json::Value::Null,
            });
        }
        if job.preview.activity.is_none() && job.status == Status::Completed {
            changes.extend(self.prune_sample(&job.preview.id).await?);
        }
        if let Some(previous) = recovery
            && (job.step != TRACE_SPAN_STEP || job.waiting_for_span_mutation)
        {
            changes.push(Change {
                previous,
                value: serde_json::Value::Null,
            });
        }
        self.save(claimed, &job, changes).await?;
        Ok(Some(delay))
    }
}

async fn current(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> Result<Json<Option<JobView>>, Error> {
    app.admin(&headers, Method::GET).await?;
    let now = Utc::now().timestamp_millis();
    Ok(Json(app.current().await?.1.map(|job| job.view(now))))
}

async fn preview(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(selection): Json<Selection>,
) -> Result<Json<Preview>, Error> {
    app.admin(&headers, Method::POST).await?;
    let activity = matches!(selection, Selection::Activity {});
    let service = match selection {
        Selection::All {} | Selection::Activity {} => String::new(),
        Selection::Service { service } if !service.trim().is_empty() && service.len() <= 512 => {
            service
        }
        Selection::Service { .. } => return Err(Error::Scope),
    };
    Ok(Json(
        app.traces
            .preview(
                Uuid::new_v4().to_string(),
                service,
                Utc::now().timestamp_millis(),
                activity,
            )
            .await?,
    ))
}

async fn confirm(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<JobView>), Error> {
    app.admin(&headers, Method::POST).await?;
    let id = Uuid::parse_str(&id)
        .map_err(|_| Error::Expired)?
        .to_string();
    let now = Utc::now().timestamp_millis();
    let (previous, current) = app.current().await?;
    if let Some(done) = app.receipt(&id).await? {
        return Ok((StatusCode::OK, Json(done.view(now))));
    }
    let job = match current {
        Some(mut job) if job.preview.id == id => {
            if job.step == TRACE_SPAN_STEP
                && job.step_submitted
                && !job.waiting_for_span_mutation
                && (job.status == Status::Failed || job.wait_reason(now).is_some())
            {
                app.store()
                    .update(&span_recovery_key(&id), |_| true.into(), 8)
                    .await?;
            }
            if job.status != Status::Failed {
                if job.status == Status::Running {
                    app.resume(true);
                }
                return Ok((StatusCode::OK, Json(job.view(now))));
            }
            job.status = Status::Running;
            job.step_started_at_ms = None;
            job.transport_failures = 0;
            job.mutation_retrying = false;
            job.last_progress_at_ms = Some(now);
            if job.started_at_ms.is_none() {
                job.started_at_ms = Some(now);
            }
            job
        }
        Some(job)
            if job.status == Status::Running || (job.status == Status::Failed && job.step > 0) =>
        {
            return Err(Error::Busy);
        }
        previous_job => {
            let preview = app
                .traces
                .preview_by_id(&id)
                .await?
                .filter(|p| now - p.cutoff_ms < 3_600_000)
                .ok_or(Error::Expired)?;
            if let Some(done) = previous_job.filter(|job| job.status == Status::Completed) {
                app.traces.release(&done.preview).await?;
            }
            Job {
                preview,
                status: Status::Running,
                step: 0,
                lease_until_ms: 0,
                started_at_ms: Some(now),
                step_started_at_ms: None,
                completed_table_steps: 0,
                table_steps_elapsed_ms: 0,
                cleared_at_ms: None,
                step_submitted: false,
                step_parts_total: 0,
                step_parts_left: 0,
                transport_failures: 0,
                mutation_retrying: false,
                waiting_for_span_mutation: false,
                last_progress_at_ms: None,
            }
        }
    };
    app.save(previous, &job, vec![]).await?;
    app.resume(false);
    Ok((StatusCode::ACCEPTED, Json(job.view(now))))
}

async fn services(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> Result<Json<Vec<String>>, Error> {
    app.admin(&headers, Method::GET).await?;
    Ok(Json(app.traces.services().await?))
}

fn span_recovery_key(id: &str) -> String {
    format!("trace-deletion/recover-spans/{id}")
}

fn receipt_key(id: &str) -> String {
    format!("trace-deletion/completed/{id}")
}

async fn status(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<JobView>, Error> {
    app.admin(&headers, Method::GET).await?;
    let id = Uuid::parse_str(&id)
        .map_err(|_| Error::Expired)?
        .to_string();
    let now = Utc::now().timestamp_millis();
    if let Some(job) = app.current().await?.1.filter(|job| job.preview.id == id) {
        return Ok(Json(job.view(now)));
    }
    Ok(Json(
        app.receipt(&id).await?.ok_or(Error::Expired)?.view(now),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use litellm_traces_clickhouse::deletion::Activity;
    use rstest::rstest;

    fn sample_job(activity: bool, status: Status, step: usize) -> Job {
        Job {
            preview: Preview {
                id: "job-1".into(),
                service: String::new(),
                cutoff_ms: 1_000,
                count: 10,
                activity: activity.then_some(Activity {
                    usage_records: 5,
                    log_records: 1_000_000,
                }),
            },
            status,
            step,
            lease_until_ms: 0,
            started_at_ms: Some(10_000),
            step_started_at_ms: Some(20_000),
            completed_table_steps: 0,
            table_steps_elapsed_ms: 0,
            cleared_at_ms: None,
            step_submitted: false,
            step_parts_total: 0,
            step_parts_left: 0,
            transport_failures: 0,
            mutation_retrying: false,
            waiting_for_span_mutation: false,
            last_progress_at_ms: None,
        }
    }

    #[rstest]
    #[case::legacy_step(false, 0, None, Some(WaitReason::NoProgress))]
    #[case::recent_table_progress(false, 0, Some(79_000), None)]
    #[case::mutation_retry(true, 0, Some(79_000), Some(WaitReason::StorageRetry))]
    #[case::connection_retry(false, 1, Some(79_000), Some(WaitReason::StorageRetry))]
    fn reports_storage_waits_and_progress_in_the_current_step(
        #[case] mutation_retrying: bool,
        #[case] transport_failures: u32,
        #[case] last_progress_at_ms: Option<i64>,
        #[case] expected: Option<WaitReason>,
    ) {
        let mut job = sample_job(true, Status::Running, 1);
        job.mutation_retrying = mutation_retrying;
        job.transport_failures = transport_failures;
        job.last_progress_at_ms = last_progress_at_ms;
        assert_eq!(job.view(80_000).wait_reason, expected);
    }

    #[rstest]
    #[case::traces_preparing(false, Status::Running, 0, 10, "Preparing deletion")]
    #[case::traces_first_table(false, Status::Running, 1, 10, "Deleting trace spans")]
    #[case::traces_verifying(false, Status::Running, 9, 10, "Verifying deletion")]
    #[case::traces_completed(false, Status::Completed, 9, 10, "Completed")]
    #[case::activity_logs(true, Status::Running, 11, 17, "Deleting logs")]
    #[case::activity_verifying(true, Status::Running, 16, 17, "Verifying deletion")]
    fn job_view_reports_total_steps_and_label(
        #[case] activity: bool,
        #[case] status: Status,
        #[case] step: usize,
        #[case] expected_total: usize,
        #[case] expected_label: &str,
    ) {
        let view = sample_job(activity, status, step).view(25_000);
        assert_eq!(view.total_steps, expected_total);
        assert_eq!(view.step_label, expected_label);
    }

    #[rstest]
    #[case::no_samples_yet(Status::Running, 1, 0, 0, Some(20_000), 25_000, None)]
    #[case::counts_down_during_step(
        Status::Running,
        3,
        2,
        20_000,
        Some(20_000),
        23_000,
        Some(67_000)
    )]
    #[case::adjusts_upward_when_current_step_is_slower(
        Status::Running,
        3,
        2,
        20_000,
        Some(20_000),
        45_000,
        Some(90_000)
    )]
    #[case::verify_step_near_done(Status::Running, 9, 8, 80_000, Some(20_000), 28_000, Some(2_000))]
    #[case::completed_has_no_eta(Status::Completed, 9, 8, 80_000, None, 30_000, None)]
    #[case::failed_has_no_eta(Status::Failed, 3, 2, 20_000, None, 30_000, None)]
    fn job_view_estimates_eta(
        #[case] status: Status,
        #[case] step: usize,
        #[case] completed_table_steps: usize,
        #[case] table_steps_elapsed_ms: u64,
        #[case] step_started_at_ms: Option<i64>,
        #[case] now_ms: i64,
        #[case] expected_eta: Option<u64>,
    ) {
        let mut job = sample_job(false, status, step);
        job.completed_table_steps = completed_table_steps;
        job.table_steps_elapsed_ms = table_steps_elapsed_ms;
        job.step_started_at_ms = step_started_at_ms;
        assert_eq!(job.view(now_ms).eta_ms, expected_eta);
    }

    #[rstest]
    #[case::not_submitted(Status::Running, 0, 0, None)]
    #[case::parts_remaining(Status::Running, 4, 1, Some(0.75))]
    #[case::all_parts_done(Status::Running, 4, 0, Some(1.0))]
    #[case::failed_hides_progress(Status::Failed, 4, 1, None)]
    fn job_view_reports_progress_within_the_step(
        #[case] status: Status,
        #[case] parts_total: u64,
        #[case] parts_left: u64,
        #[case] expected: Option<f64>,
    ) {
        let mut job = sample_job(false, status, 1);
        job.step_parts_total = parts_total;
        job.step_parts_left = parts_left;
        assert_eq!(job.view(25_000).step_progress, expected);
    }

    #[rstest]
    #[case::extrapolates_from_parts_done(4, 3, Some(90_000))]
    #[case::falls_back_to_average_before_any_part_is_done(4, 4, Some(60_000))]
    fn job_view_estimates_current_step_from_mutation_progress(
        #[case] parts_total: u64,
        #[case] parts_left: u64,
        #[case] expected_eta: Option<u64>,
    ) {
        let mut job = sample_job(false, Status::Running, 3);
        job.completed_table_steps = 2;
        job.table_steps_elapsed_ms = 20_000;
        job.step_parts_total = parts_total;
        job.step_parts_left = parts_left;
        assert_eq!(job.view(30_000).eta_ms, expected_eta);
    }

    #[test]
    fn deserializes_legacy_job_without_progress_fields() {
        let legacy = serde_json::json!({
            "id": "legacy-job",
            "service": "",
            "cutoff_ms": 1_000,
            "count": 4,
            "status": "running",
            "step": 2,
            "lease_until_ms": 0
        });
        let job: Job = serde_json::from_value(legacy).unwrap();
        let view = job.view(5_000);
        assert_eq!(view.total_steps, 10);
        assert_eq!(view.step_label, "Deleting trace index");
        assert_eq!(view.eta_ms, None);
    }
}
