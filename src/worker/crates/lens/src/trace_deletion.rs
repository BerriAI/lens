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
use litellm_traces_clickhouse::deletion::{Deletions, Preview, Progress};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::sync::Mutex;
use uuid::Uuid;

const CURRENT: &str = "trace-deletion/current";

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
    cleared_at_ms: Option<i64>,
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
    app.resume();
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

    async fn save(&self, previous: Snapshot, job: &Job) -> Result<(), Error> {
        let value = serde_json::to_value(job)?;
        let mut changes = vec![Change {
            previous,
            value: value.clone(),
        }];
        if job.status == Status::Completed {
            let previous = self.store().read(&receipt_key(&job.preview.id)).await?;
            changes.push(Change { previous, value });
        }
        Ok(self.store().commit(changes).await?)
    }

    fn resume(self: &Arc<Self>) {
        let app = self.clone();
        tokio::spawn(async move {
            let _worker = app.worker.lock().await;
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
            self.traces.release(&job.preview.id).await?;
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
        job.lease_until_ms = now + 180_000;
        self.save(previous, &job).await?;
        let claimed = self.store().read(CURRENT).await?;
        if claimed.value != serde_json::to_value(&job)? {
            return Ok(Some(Duration::ZERO));
        }
        match self.traces.advance(&job.preview, job.step).await {
            Ok(Progress::NextStep(step)) => job.step = step,
            Ok(Progress::ClearedAt(at)) => {
                self.state.storage.invalidate_trace_cache();
                job.cleared_at_ms = Some(at);
                job.status = Status::Completed;
            }
            Err(error) => {
                tracing::warn!(%error, step=job.step, "Trace deletion step failed");
                job.status = Status::Failed;
            }
        }
        job.lease_until_ms = 0;
        self.save(claimed, &job).await?;
        Ok(Some(Duration::ZERO))
    }
}

async fn current(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> Result<Json<Option<Job>>, Error> {
    app.admin(&headers, Method::GET).await?;
    Ok(Json(app.current().await?.1))
}

async fn preview(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(selection): Json<Selection>,
) -> Result<Json<Preview>, Error> {
    app.admin(&headers, Method::POST).await?;
    let service = match selection {
        Selection::All {} => String::new(),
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
            )
            .await?,
    ))
}

async fn confirm(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<Job>), Error> {
    app.admin(&headers, Method::POST).await?;
    let id = Uuid::parse_str(&id)
        .map_err(|_| Error::Expired)?
        .to_string();
    let (previous, current) = app.current().await?;
    if let Some(done) = app.receipt(&id).await? {
        return Ok((StatusCode::OK, Json(done)));
    }
    let job = match current {
        Some(mut job) if job.preview.id == id => {
            if job.status != Status::Failed {
                return Ok((StatusCode::OK, Json(job)));
            }
            job.status = Status::Running;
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
                .lookup(&id, false)
                .await?
                .filter(|p| Utc::now().timestamp_millis() - p.cutoff_ms < 3_600_000)
                .ok_or(Error::Expired)?;
            if let Some(done) = previous_job.filter(|job| job.status == Status::Completed) {
                app.traces.release(&done.preview.id).await?;
            }
            Job {
                preview,
                status: Status::Running,
                step: 0,
                lease_until_ms: 0,
                cleared_at_ms: None,
            }
        }
    };
    app.save(previous, &job).await?;
    app.resume();
    Ok((StatusCode::ACCEPTED, Json(job)))
}

async fn services(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> Result<Json<Vec<String>>, Error> {
    app.admin(&headers, Method::GET).await?;
    Ok(Json(app.traces.services().await?))
}

fn receipt_key(id: &str) -> String {
    format!("trace-deletion/completed/{id}")
}

async fn status(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Job>, Error> {
    app.admin(&headers, Method::GET).await?;
    let id = Uuid::parse_str(&id)
        .map_err(|_| Error::Expired)?
        .to_string();
    if let Some(job) = app.current().await?.1.filter(|job| job.preview.id == id) {
        return Ok(Json(job));
    }
    Ok(Json(app.receipt(&id).await?.ok_or(Error::Expired)?))
}
