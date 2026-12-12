pub mod activity;
pub mod agent;
mod agent_configs;
pub mod alert_rules;
pub mod api;
pub mod auth;
pub mod capacity;
pub mod company;
mod completions;
pub mod config;
pub mod control;
mod error;
pub mod eval_judge;
pub mod eval_runtime;
pub mod eval_scoring;
pub mod evidence;
pub mod gateway;
pub mod grouping;
mod ingest;
pub mod journal;
pub mod local;
pub mod local_credentials;
mod mcp;
pub mod model;
pub mod optimizations;
pub mod pipeline;
mod quote;
mod reports;
pub mod sandbox;
pub mod setup;
pub mod signal_alerts;
pub mod signals;
pub mod slack;
mod storage;
pub mod task_profiles;
mod trace_deletion;
pub mod wake;
pub mod worker;

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::State as AppState,
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
pub use error::Error;
use litellm_storage_clickhouse::state::ClickHouseState;
use litellm_traces_clickhouse::InsertTable;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    future::Future,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
pub use storage::{SampleRequest, SourceReader, Storage};
use tokio::sync::Semaphore;

pub use lens_contract::worker as wire;
pub use storage::FeedbackApi;

const READ_QUEUE_WAIT: Duration = Duration::from_secs(10);
const STATE_SWEEP_INTERVAL: Duration = Duration::from_secs(3600);
const STATE_SWEEP_GRACE: Duration = Duration::from_secs(300);
const STATE_SWEEP_POLL: Duration = Duration::from_secs(60);

type ConnectedServiceToken = Box<dyn Fn() -> Option<String> + Send + Sync>;

pub struct State {
    pub credentials: Arc<auth::Credentials>,
    pub storage: Storage,
    pub schema_ready: AtomicBool,
    capacity: tokio::sync::watch::Sender<capacity::Capacity>,
    pub wake: wake::Wake,
    service_token: Option<String>,
    connected_service_token: OnceLock<ConnectedServiceToken>,
    ingest_slots: Arc<Semaphore>,
    read_slots: Arc<Semaphore>,
    export_slots: Arc<Semaphore>,
}

impl State {
    pub fn connected(storage: Storage, service_token: String) -> Self {
        Self::with_service_token(storage, Some(service_token))
    }

    pub fn standalone(storage: Storage) -> Self {
        Self::with_service_token(storage, None)
    }

    fn with_service_token(storage: Storage, service_token: Option<String>) -> Self {
        Self {
            credentials: Arc::new(auth::Credentials::default()),
            storage,
            schema_ready: AtomicBool::new(false),
            capacity: tokio::sync::watch::channel(capacity::Capacity::default()).0,
            wake: wake::Wake::default(),
            service_token,
            connected_service_token: OnceLock::new(),
            ingest_slots: Arc::new(Semaphore::new(2)),
            read_slots: Arc::new(Semaphore::new(8)),
            export_slots: Arc::new(Semaphore::new(2)),
        }
    }

    pub fn service_token_connected_by(
        &self,
        connected: impl Fn() -> Option<String> + Send + Sync + 'static,
    ) {
        let _ = self.connected_service_token.set(Box::new(connected));
    }

    fn connected_service_token(&self) -> Option<String> {
        self.connected_service_token
            .get()
            .and_then(|connected| connected())
    }

    pub fn gateway_connected(&self) -> bool {
        self.service_token.is_some() || self.connected_service_token().is_some()
    }

    fn service_status(&self, release: String) -> lens_server::service::ServiceStatus {
        lens_server::service::ServiceStatus {
            storage_ready: self.schema_ready.load(Ordering::Acquire),
            credentials_ready: self.credentials.ready(),
            release,
            protocol_version: wire::PROTOCOL_VERSION,
            public_contract: 1,
        }
    }

    fn authorize_service(&self, headers: &HeaderMap) -> Result<(), Error> {
        let connected = self.connected_service_token();
        if self
            .service_token
            .iter()
            .chain(&connected)
            .any(|expected| auth::authorize_service(headers, expected).is_ok())
        {
            Ok(())
        } else {
            Err(Error::Unauthorized)
        }
    }

    fn require_storage(&self) -> Result<(), Error> {
        if self.schema_ready.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err(Error::Unavailable)
        }
    }
}

async fn wait_for_read_slot<P>(
    acquire: impl Future<Output = Result<P, tokio::sync::AcquireError>>,
) -> Result<P, Error> {
    tokio::time::timeout(READ_QUEUE_WAIT, acquire)
        .await
        .map_err(|_| Error::Unavailable)?
        .map_err(|_| Error::Unavailable)
}

pub fn router(state: Arc<State>) -> Router {
    let public = Router::new()
        .route("/health/live", get(|| async { StatusCode::OK }))
        .route("/health/ready", get(ready))
        .route("/v1/traces", post(traces))
        .route("/v1/logs", post(logs))
        .route("/v1/traces/receipt", post(receipt))
        .layer(
            tower_http::cors::CorsLayer::new()
                .allow_origin(tower_http::cors::Any)
                .allow_methods([http::Method::POST, http::Method::GET])
                .allow_headers([
                    http::header::AUTHORIZATION,
                    http::header::CONTENT_TYPE,
                    http::header::CONTENT_ENCODING,
                ]),
        );
    let routes = public.clone().nest("/lens-ingest", public);
    let routes = routes.merge(
        Router::new()
            .route("/lens/model-providers", get(model_providers))
            .route("/internal/read", post(read))
            .route("/internal/spend", post(spend))
            .route("/internal/feedback", post(feedback))
            .route("/internal/status", get(status)),
    );
    routes.with_state(state).merge(lens_server::router())
}

async fn model_providers() -> Result<impl axum::response::IntoResponse, Error> {
    static PROVIDERS: OnceLock<Option<axum::body::Bytes>> = OnceLock::new();
    let body = PROVIDERS
        .get_or_init(|| {
            let catalog = lens_analysis::bundled_catalog().ok()?;
            let providers: BTreeMap<_, _> = catalog
                .model_names()
                .chain(catalog.aliases().keys().map(String::as_str))
                .filter_map(|name| {
                    let provider = catalog
                        .lookup(name)?
                        .entry
                        .info()
                        .litellm_provider
                        .as_ref()?;
                    Some((name, serde_json::json!({ "litellm_provider": provider })))
                })
                .collect();
            serde_json::to_vec(&providers).ok().map(Into::into)
        })
        .clone()
        .ok_or(Error::Unavailable)?;
    Ok((
        [
            (http::header::CONTENT_TYPE, "application/json"),
            (http::header::CACHE_CONTROL, "public, max-age=3600"),
        ],
        body,
    ))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ReceiptRequest {
    trace_id: String,
    #[serde(default)]
    span_ids: Vec<String>,
}

async fn receipt(
    AppState(state): AppState<Arc<State>>,
    headers: HeaderMap,
    body: Body,
) -> Result<Json<Value>, Error> {
    let tenant = state.credentials.tenant(&headers)?;
    state.require_storage()?;
    let _permit = wait_for_read_slot(state.read_slots.acquire()).await?;
    let body = tokio::time::timeout(
        Duration::from_secs(5),
        to_bytes(body, lens_server::routing::MAX_REQUEST_BYTES),
    )
    .await
    .map_err(|_| Error::Unavailable)?
    .map_err(|_| Error::TooLarge)?;
    let request: ReceiptRequest =
        serde_json::from_slice(&body).map_err(|_| Error::InvalidRequest)?;
    let received = litellm_traces_clickhouse::trace_received(
        &state.storage.client,
        state.storage.config.storage().reader(),
        &tenant,
        &request.trace_id,
        &request.span_ids,
    )
    .await?;
    Ok(Json(serde_json::json!({"received": received})))
}

async fn status(
    AppState(state): AppState<Arc<State>>,
    headers: HeaderMap,
) -> Result<Json<lens_server::service::ServiceStatus>, Error> {
    state.authorize_service(&headers)?;
    let release =
        std::env::var("LENS_VERSION").unwrap_or_else(|_| env!("CARGO_PKG_VERSION").into());
    Ok(Json(state.service_status(release)))
}

async fn ready(AppState(state): AppState<Arc<State>>) -> StatusCode {
    if state.schema_ready.load(Ordering::Acquire) && state.credentials.ready() {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    }
}

async fn traces(
    AppState(state): AppState<Arc<State>>,
    headers: HeaderMap,
    body: Body,
) -> axum::response::Response {
    ingest::receive(state, headers, body, false).await
}

async fn logs(
    AppState(state): AppState<Arc<State>>,
    headers: HeaderMap,
    body: Body,
) -> axum::response::Response {
    ingest::receive(state, headers, body, true).await
}

async fn read(
    AppState(state): AppState<Arc<State>>,
    headers: HeaderMap,
    body: Body,
) -> Result<Json<Value>, Error> {
    state.authorize_service(&headers)?;
    state.require_storage()?;
    let permit = wait_for_read_slot(state.read_slots.clone().acquire_owned()).await?;
    let body = tokio::time::timeout(
        Duration::from_secs(10),
        to_bytes(body, lens_server::routing::MAX_REQUEST_BYTES),
    )
    .await
    .map_err(|_| Error::Unavailable)?
    .map_err(|_| Error::TooLarge)?;
    let request = serde_json::from_slice(&body).map_err(|_| Error::InvalidRequest)?;
    tokio::spawn(async move {
        let _permit = permit;
        state.storage.read(request).await.map(Json)
    })
    .await
    .map_err(|_| Error::Unavailable)?
}

async fn spend(
    AppState(state): AppState<Arc<State>>,
    headers: HeaderMap,
    body: Body,
) -> Result<StatusCode, Error> {
    insert(state, headers, body, InsertTable::SpendLogs).await
}

async fn feedback(
    AppState(state): AppState<Arc<State>>,
    headers: HeaderMap,
    body: Body,
) -> Result<StatusCode, Error> {
    insert(state, headers, body, InsertTable::LensFeedback).await
}

async fn insert(
    state: Arc<State>,
    headers: HeaderMap,
    body: Body,
    table: InsertTable,
) -> Result<StatusCode, Error> {
    state.authorize_service(&headers)?;
    state.require_storage()?;
    let permit = state
        .export_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::Unavailable)?;
    let body = tokio::time::timeout(
        Duration::from_secs(10),
        to_bytes(body, ingest::MAX_UPLOAD_BYTES),
    )
    .await
    .map_err(|_| Error::Unavailable)?
    .map_err(|_| Error::TooLarge)?;
    tokio::spawn(async move {
        let _permit = permit;
        let rows: Vec<BTreeMap<String, Value>> =
            serde_json::from_slice(&body).map_err(|_| Error::InvalidRequest)?;
        litellm_traces_clickhouse::insert_rows(
            &state.storage.client,
            state.storage.config.storage().writer(),
            state.storage.config.storage().database(),
            table,
            rows,
        )
        .await?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
    .map_err(|_| Error::Unavailable)?
}

pub async fn provision(state: Arc<State>) {
    loop {
        let ready = if state.schema_ready.load(Ordering::Acquire) {
            tokio::time::timeout(Duration::from_secs(5), state.storage.ping())
                .await
                .is_ok_and(|r| r.is_ok())
        } else {
            tokio::time::timeout(Duration::from_secs(30), state.storage.ensure_schema())
                .await
                .is_ok_and(|r| r.is_ok())
        };
        state.schema_ready.store(ready, Ordering::Release);
        if !ready {
            tracing::warn!("Lens storage unavailable; retrying");
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
}

pub async fn sweep_state(state: Arc<State>) {
    let store = ClickHouseState::new(
        state.storage.client.clone(),
        state.storage.config.storage().reader().clone(),
    );
    loop {
        match store.sweep(STATE_SWEEP_INTERVAL, STATE_SWEEP_GRACE).await {
            Ok(0) => {}
            Ok(records) => tracing::info!(records, "Lens is removing superseded state versions"),
            Err(error) => {
                tracing::warn!(%error, "Superseded state versions were not removed; will retry");
            }
        }
        tokio::time::sleep(STATE_SWEEP_POLL).await;
    }
}

pub async fn project_trace_summaries(state: Arc<State>) {
    let mut cursor = None;
    let mut failures = 0_u32;
    loop {
        let delay = if state.schema_ready.load(Ordering::Acquire) {
            let background = Arc::clone(&state);
            let runtime = tokio::runtime::Handle::current();
            let mut next_cursor = cursor.clone();
            let result = tokio::task::spawn_blocking(move || {
                runtime
                    .block_on(litellm_traces_clickhouse::summaries::project(
                        &background.storage.client,
                        &background.storage.config,
                        16,
                        &mut next_cursor,
                    ))
                    .map(|count| (count, next_cursor))
            })
            .await
            .unwrap_or(Err(litellm_traces_clickhouse::Error::Task));
            match result {
                Ok((count, next)) => {
                    cursor = next;
                    failures = 0;
                    if count == 16 {
                        Duration::from_millis(250)
                    } else {
                        Duration::from_secs(1)
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, "trace summary projection unavailable");
                    failures = failures.saturating_add(1);
                    Duration::from_secs(5 * (1_u64 << failures.saturating_sub(1).min(4)))
                }
            }
        } else {
            Duration::from_secs(1)
        };
        tokio::time::sleep(delay).await;
    }
}

#[cfg(test)]
mod tests {
    use super::{Error, READ_QUEUE_WAIT, wait_for_read_slot};
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    #[tokio::test]
    async fn ninth_read_waits_for_a_permit_and_succeeds() {
        let slots = Arc::new(Semaphore::new(8));
        let permits = (0..8)
            .map(|_| slots.clone().try_acquire_owned().expect("available permit"))
            .collect::<Vec<_>>();
        let waiting_slots = slots.clone();
        let waiting =
            tokio::spawn(async move { wait_for_read_slot(waiting_slots.acquire_owned()).await });

        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        drop(permits);
        assert!(waiting.await.expect("joined read").is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn read_queue_timeout_returns_unavailable() {
        let slots = Arc::new(Semaphore::new(0));
        let waiting = tokio::spawn(wait_for_read_slot(slots.acquire_owned()));

        tokio::task::yield_now().await;
        tokio::time::advance(READ_QUEUE_WAIT).await;
        assert!(matches!(
            waiting.await.expect("joined read"),
            Err(Error::Unavailable)
        ));
    }
}
