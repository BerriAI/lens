mod automatic;
mod inference;
mod investigator;
mod job;
mod results;

use std::{future::Future, sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
#[cfg(test)]
use lens_analysis::AnalysisModels;
use lens_contract::{
    investigations::{Lens, Worker},
    worker::Claim,
};
use lens_investigations::{
    LensRepository, RepositoryError, ScheduleRepository, WorkerRepository, can_access, claim_job,
    current_job, queue_job,
};
use litellm_storage_clickhouse::investigations::Investigations;
use tokio::sync::{Mutex, Semaphore, watch};

use crate::{
    Error, SourceReader,
    control::{JobClient, retrying},
    wake::Wake,
    worker::Execution,
};
use job::LocalJob;

const SHUTDOWN_DRAIN: Duration = Duration::from_secs(8);
const RECOVERY_CHECK: Duration = Duration::from_secs(60);
const SAVE_ATTEMPTS: u32 = 7;

#[derive(Clone)]
pub struct LocalControl {
    pub repository: Investigations,
    pub sources: SourceReader,
    pub models: crate::gateway::AnalysisSource,
    worker_hash: Arc<str>,
    slots: Arc<Semaphore>,
    investigator: Option<investigator::Investigator>,
    pub wake: Wake,
    idle: Arc<Mutex<()>>,
}

impl LocalControl {
    pub fn new(
        repository: Investigations,
        sources: SourceReader,
        models: impl Into<crate::gateway::AnalysisSource>,
        worker_hash: String,
    ) -> Self {
        Self {
            repository,
            sources,
            models: models.into(),
            worker_hash: worker_hash.into(),
            slots: Arc::new(Semaphore::new(16)),
            investigator: None,
            wake: Wake::default(),
            idle: Arc::default(),
        }
    }

    async fn worker(&self) -> Result<Worker, Error> {
        let mut worker = self
            .repository
            .worker(&self.worker_hash)
            .await?
            .filter(|worker| !worker.revoked)
            .ok_or_else(|| rejected(401, "Worker credential is invalid or revoked"))?;
        if self.models.refreshes() {
            worker.analysis_key_id =
                (!self.models.get().models().is_empty()).then(|| self.worker_hash.to_string());
        }
        Ok(worker)
    }

    async fn update(
        &self,
        id: &str,
        transform: impl Fn(&Lens) -> Result<Lens, Error> + Send + 'static,
    ) -> Result<Lens, Error> {
        self.repository
            .update_idempotent(id, transform)
            .await?
            .ok_or_else(|| rejected(404, "Lens not found"))
    }

    pub async fn claim(&self) -> Result<Option<Claim>, Error> {
        let (_running, stop) = watch::channel(false);
        self.claim_until(&stop).await
    }

    async fn claim_until(&self, stop: &watch::Receiver<bool>) -> Result<Option<Claim>, Error> {
        if !crate::company::developer(&self.repository.0).await {
            return Ok(None);
        }
        let worker = self.worker().await?;
        if worker.analysis_key_id.is_none() {
            return Ok(None);
        }
        self.claim_with_clock(&worker, Utc::now, stop).await
    }

    #[cfg(test)]
    async fn claim_at(&self, worker: &Worker, now: DateTime<Utc>) -> Result<Option<Claim>, Error> {
        let (_running, stop) = watch::channel(false);
        self.claim_with_clock(worker, || now, &stop).await
    }

    async fn claim_with_clock(
        &self,
        worker: &Worker,
        now: impl Fn() -> DateTime<Utc>,
        stop: &watch::Receiver<bool>,
    ) -> Result<Option<Claim>, Error> {
        self.repository.heartbeat(&worker.id, now()).await?;
        if let Some(claim) = self.claim_existing_jobs(worker, &now, stop).await? {
            return Ok(Some(claim));
        }
        self.claim_scheduled_jobs(worker, &now, stop).await
    }

    async fn claim_existing_jobs(
        &self,
        worker: &Worker,
        now: &impl Fn() -> DateTime<Utc>,
        stop: &watch::Receiver<bool>,
    ) -> Result<Option<Claim>, Error> {
        let due_at = now();
        let mut after = None;
        loop {
            if *stop.borrow() {
                return Ok(None);
            }
            let page = self
                .repository
                .due(&worker.scope, &due_at, 20, after.as_ref())
                .await?;
            for candidate in &page {
                let lens = &candidate.lens;
                if current_job(lens).is_none() {
                    continue;
                }
                if let Some(claim) = self.claim_candidate(lens, worker, now, stop).await? {
                    return Ok(Some(claim));
                }
            }
            if page.len() < 20 {
                return Ok(None);
            }
            after = page.last().cloned();
        }
    }

    async fn claim_scheduled_jobs(
        &self,
        worker: &Worker,
        now: &impl Fn() -> DateTime<Utc>,
        stop: &watch::Receiver<bool>,
    ) -> Result<Option<Claim>, Error> {
        let due_at = now();
        let mut after = None;
        loop {
            if *stop.borrow() {
                return Ok(None);
            }
            let page = self
                .repository
                .due(&worker.scope, &due_at, 20, after.as_ref())
                .await?;
            for candidate in &page {
                if *stop.borrow() {
                    return Ok(None);
                }
                let lens = &candidate.lens;
                if current_job(lens).is_some()
                    || !self.can_claim(lens, worker)
                    || self
                        .investigator
                        .as_ref()
                        .is_some_and(|investigator| investigator.manages(lens))
                {
                    continue;
                }
                let ready = match self.automatic_ready(lens, now()).await {
                    Ok(ready) => ready,
                    Err(error) => {
                        let storage_error = match &error {
                            Error::StateStorage(source) => Some(source.to_string()),
                            _ => None,
                        };
                        tracing::warn!(lens_id = %lens.id, error = %error, storage_error = storage_error.as_deref(), "Lens could not check automatic analysis readiness; skipping this agent");
                        false
                    }
                };
                if let Some(claim) = self.claim_existing_jobs(worker, now, stop).await? {
                    return Ok(Some(claim));
                }
                if !ready {
                    continue;
                }
                if let Some(claim) = self.claim_candidate(lens, worker, now, stop).await? {
                    return Ok(Some(claim));
                }
            }
            if page.len() < 20 {
                return Ok(None);
            }
            after = page.last().cloned();
        }
    }

    fn can_claim(&self, lens: &Lens, worker: &Worker) -> bool {
        let settings = current_job(lens).map_or(&lens.settings, |job| &job.settings);
        can_access(&worker.scope, &lens.scope)
            && self
                .models
                .get()
                .models()
                .iter()
                .any(|model| model == settings.model.as_str())
    }

    async fn claim_candidate(
        &self,
        lens: &Lens,
        worker: &Worker,
        now: &impl Fn() -> DateTime<Utc>,
        stop: &watch::Receiver<bool>,
    ) -> Result<Option<Claim>, Error> {
        if *stop.borrow() || !self.can_claim(lens, worker) {
            return Ok(None);
        }
        let active = current_job(lens);
        let now = now();
        let scheduled = if lens.settings.enabled && lens.next_run_at <= now {
            queue_job(
                lens,
                now,
                &uuid::Uuid::new_v4().to_string(),
                Default::default(),
            )?
        } else {
            lens.clone()
        };
        let claimed = claim_job(&scheduled, worker, now)?;
        match self.repository.replace(lens, &claimed).await {
            Ok(updated) => {
                if let Some(job) = current_job(&updated)
                    && job.worker_id.as_deref() == Some(&worker.id)
                    && job.status == crate::wire::JobStatus::Running
                    && active.is_none_or(|previous| {
                        previous.attempts != job.attempts || previous.id != job.id
                    })
                {
                    return Ok(Some(Claim {
                        lens_id: updated.id.clone(),
                        job: job.clone(),
                        findings: updated.findings,
                        reviews: None,
                    }));
                }
            }
            Err(RepositoryError::Conflict) => {}
            Err(error) => return Err(error.into()),
        }
        self.repository.sync_due(lens).await?;
        Ok(None)
    }

    pub async fn run_once(&self) -> Result<bool, Error> {
        let (_running, stop) = watch::channel(false);
        self.run_until(stop).await
    }

    async fn run_until(&self, stop: watch::Receiver<bool>) -> Result<bool, Error> {
        let Some(claim) = self.claim_until(&stop).await? else {
            return Ok(false);
        };
        self.run_claim(claim, stop, Utc::now).await
    }

    async fn run_claim(
        &self,
        claim: Claim,
        stop: watch::Receiver<bool>,
        now: impl Fn() -> DateTime<Utc>,
    ) -> Result<bool, Error> {
        let backend = Arc::new(LocalJob {
            control: self.clone(),
            lens_id: claim.lens_id.clone(),
            job_id: claim.job.id.clone(),
            attempt: claim.job.attempts,
            worker_id: claim.job.worker_id.clone().ok_or(Error::InvalidRequest)?,
        });
        if *stop.borrow() {
            return release(&backend, now()).await;
        }
        let client = JobClient::local(
            backend.clone(),
            claim.job.settings.concurrency.get() as usize,
            self.slots.clone(),
        );
        match crate::worker::execute_until(claim, client, drained(stop)).await? {
            Execution::Finished => Ok(true),
            Execution::Interrupted => release(&backend, now()).await,
        }
    }

    async fn idle_wait(&self, now: DateTime<Utc>) -> Duration {
        let next = match self.worker().await {
            Ok(worker) => self.repository.next_due(&worker.scope, &now).await.ok(),
            Err(_) => None,
        };
        next.flatten()
            .and_then(|due| (due - now).to_std().ok())
            .map_or(RECOVERY_CHECK, |wait| wait.min(RECOVERY_CHECK))
    }

    async fn slot(&self, stop: watch::Receiver<bool>) {
        let mut wake = self.wake.listen();
        let mut delay = 2;
        while !*stop.borrow() {
            let idle = tokio::select! {
                idle = self.idle.lock() => idle,
                () = stopped(stop.clone()) => return,
            };
            wake.borrow_and_update();
            let wait = match self.claim_until(&stop).await {
                Ok(Some(claim)) => {
                    drop(idle);
                    delay = 2;
                    if self.run_claim(claim, stop.clone(), Utc::now).await.is_err() {
                        tracing::warn!("Lens could not run a local investigation; retrying");
                    }
                    continue;
                }
                Ok(None) => {
                    delay = 2;
                    self.idle_wait(Utc::now()).await
                }
                Err(_) => {
                    tracing::warn!("Lens could not run a local investigation; retrying");
                    let wait = Duration::from_secs(delay);
                    delay = (delay * 2).min(15);
                    wait
                }
            };
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                _ = wake.changed() => {}
                () = stopped(stop.clone()) => return,
            }
        }
    }

    pub async fn serve(self) {
        let (_running, stop) = watch::channel(false);
        self.serve_until(stop).await;
    }

    pub async fn serve_until(self, stop: watch::Receiver<bool>) {
        tokio::join!(
            self.slot(stop.clone()),
            self.slot(stop.clone()),
            self.slot(stop.clone()),
            self.automatic_loop(stop)
        );
    }
}

async fn stopped(mut stop: watch::Receiver<bool>) {
    let _ = stop.wait_for(|stopping| *stopping).await;
}

async fn drained(stop: watch::Receiver<bool>) {
    stopped(stop).await;
    tokio::time::sleep(SHUTDOWN_DRAIN).await;
}

async fn release(job: &LocalJob, now: DateTime<Utc>) -> Result<bool, Error> {
    match job.release_at(now).await {
        Ok(()) => {
            tracing::info!(job_id = %job.job_id, attempt = job.attempt, "Lens released an unfinished analysis for another worker");
            Ok(true)
        }
        Err(Error::JobOwnershipLost) => Ok(true),
        Err(error) => Err(error),
    }
}

impl lens_server::investigations::InvestigationAccess for LocalControl {
    async fn investigator_status(
        &self,
        lenses: &[Lens],
    ) -> Option<lens_contract::investigations::InvestigatorStatus> {
        self.investigator
            .as_ref()?
            .status(&self.repository.0, lenses)
            .await
    }
    async fn verify_finding(
        &self,
        lens: &lens_contract::investigations::Lens,
        sources: &[lens_contract::investigations::FindingSource],
    ) -> Result<
        Option<Vec<lens_contract::worker::Evidence>>,
        lens_server::investigations::InvestigationAccessError,
    > {
        self.sources
            .finding_evidence(lens, sources)
            .await
            .map_err(|error| {
                lens_server::investigations::InvestigationAccessError::Unavailable(Box::new(error))
            })
    }

    fn tracing_enabled(&self) -> bool {
        true
    }

    async fn workers(
        &self,
        scope: &lens_contract::investigations::Scope,
    ) -> Result<Vec<Worker>, RepositoryError> {
        let own = self
            .worker()
            .await
            .map_err(|error| RepositoryError::Unavailable(Box::new(error)))?;
        Ok(self
            .repository
            .workers()
            .await?
            .into_iter()
            .map(|worker| {
                if worker.id == own.id {
                    own.clone()
                } else {
                    worker
                }
            })
            .filter(|worker| can_access(scope, &worker.scope))
            .collect())
    }

    async fn validate_model(
        &self,
        settings: &crate::wire::LensSettings,
        _identity: &lens_contract::auth::Identity,
    ) -> Result<(), lens_server::investigations::InvestigationAccessError> {
        if self
            .models
            .get()
            .models()
            .iter()
            .any(|model| model == settings.model.as_str())
        {
            return Ok(());
        }
        Err(
            lens_server::investigations::InvestigationAccessError::Rejected {
                status: http::StatusCode::BAD_REQUEST,
                reason: "Choose a configured Lens analysis model".into(),
            },
        )
    }

    async fn validate_signal(
        &self,
        settings: &crate::wire::LensSettings,
    ) -> Result<(), lens_server::investigations::InvestigationAccessError> {
        use lens_server::investigations::InvestigationAccessError;
        if let Some(id) = &settings.signal_id {
            self.sources
                .validate_binary_signal(id)
                .await
                .map_err(|error| match error {
                    Error::BinarySignalOnly => InvestigationAccessError::Rejected {
                        status: error.status(),
                        reason: error.to_string(),
                    },
                    error => InvestigationAccessError::Unavailable(Box::new(error)),
                })?;
        }
        Ok(())
    }

    async fn validate_workers(
        &self,
        settings: &crate::wire::LensSettings,
        scope: &lens_contract::investigations::Scope,
    ) -> Result<(), lens_server::investigations::InvestigationAccessError> {
        let worker = self.worker().await.map_err(|error| {
            lens_server::investigations::InvestigationAccessError::Unavailable(Box::new(error))
        })?;
        if can_access(&worker.scope, scope)
            && worker.analysis_key_id.is_some()
            && self
                .models
                .get()
                .models()
                .iter()
                .any(|model| model == settings.model.as_str())
        {
            return Ok(());
        }
        Err(
            lens_server::investigations::InvestigationAccessError::Rejected {
                status: http::StatusCode::BAD_REQUEST,
                reason: "Configure an analysis provider in Lens before running an investigation"
                    .into(),
            },
        )
    }
}

async fn saved<T, F: Future<Output = Result<T, Error>>>(
    save: impl FnMut() -> F,
) -> Result<T, Error> {
    let retryable = |error: &Error| {
        let retryable = error.save_can_be_repeated();
        if retryable {
            tracing::warn!("Lens could not save analysis state; retrying");
        }
        retryable
    };
    retrying(SAVE_ATTEMPTS, retryable, save).await
}

fn rejected(status: u16, message: &str) -> Error {
    Error::Control {
        status,
        retry_after: None,
        diagnostic: Some(message.into()),
    }
}

fn heartbeat_error(error: Error) -> Error {
    use lens_investigations::{CheckpointError, RepositoryError};
    match error {
        Error::InvestigationStorage(
            error @ (RepositoryError::Conflict | RepositoryError::WriteUnconfirmed),
        )
        | Error::Checkpoint(CheckpointError::Store(
            error @ (RepositoryError::Conflict | RepositoryError::WriteUnconfirmed),
        )) => rejected(503, &error.to_string()),
        error => backend_error(error),
    }
}

fn backend_error(error: Error) -> Error {
    use lens_investigations::{CheckpointError, RepositoryError};
    match error {
        error @ Error::Control { .. }
        | error @ Error::Request(_)
        | error @ Error::JobOwnershipLost => error,
        Error::InvestigationStorage(RepositoryError::Conflict)
        | Error::Checkpoint(CheckpointError::Store(RepositoryError::Conflict)) => {
            rejected(409, "Lens changed concurrently; retry the operation")
        }
        Error::InvestigationStorage(error @ RepositoryError::WriteUnconfirmed)
        | Error::Checkpoint(CheckpointError::Store(error @ RepositoryError::WriteUnconfirmed)) => {
            rejected(409, &error.to_string())
        }
        Error::Checkpoint(CheckpointError::Ownership) => Error::JobOwnershipLost,
        Error::Investigation(error) | Error::Checkpoint(CheckpointError::Invalid(error)) => {
            rejected(422, &error.to_string())
        }
        Error::StateStorage(litellm_storage_clickhouse::Error::ResponseTooLarge) => {
            rejected(413, "ClickHouse query exceeded the response size limit")
        }
        error => rejected(error.status().as_u16(), &error.to_string()),
    }
}

#[cfg(test)]
mod fixtures {
    use super::*;
    use crate::{State, Storage, config::http_client};
    use lens_analysis::{Deployment, Provider, Secret};
    use lens_contract::{investigations::Scope, worker::LensSettings};
    use lens_inference::{ModelCapacity, OutputLimits};
    use litellm_storage_clickhouse::{Connection, execute_statement, state::ClickHouseState};
    use rstest::fixture;
    use serde_json::json;
    use testcontainers_modules::{
        clickhouse::ClickHouse,
        testcontainers::{ContainerAsync, ImageExt, runners::AsyncRunner},
    };

    pub(super) struct StoredJob {
        pub job: LocalJob,
        pub provider: wiremock::MockServer,
        container: Option<ContainerAsync<ClickHouse>>,
        connection: Connection,
        database: String,
    }

    pub(super) struct FailedSave {
        pub written: bool,
        pub answered_after: Duration,
    }

    impl StoredJob {
        pub(super) async fn with_failing_saves(
            &self,
            failure: impl Fn() -> Option<FailedSave> + Send + Sync + 'static,
        ) -> (wiremock::MockServer, LocalJob) {
            self.with_failing_storage(move |request| {
                let body = String::from_utf8_lossy(&request.body);
                let saves_the_run = request.url.query_pairs().any(|(name, query)| {
                    name == "query" && query.starts_with("ALTER TABLE lens_state_heads")
                }) && (body.contains("\"lens/")
                    || body.contains("\"analysis-checkpoint/"));
                saves_the_run.then(&failure).flatten()
            })
            .await
        }

        pub(super) async fn with_one_failed_policy_read(&self) -> (wiremock::MockServer, LocalJob) {
            let failed = std::sync::atomic::AtomicBool::new(false);
            self.with_failing_storage(move |request| {
                let reads_the_policy =
                    String::from_utf8_lossy(&request.body).contains(crate::company::POLICY);
                (reads_the_policy && !failed.swap(true, std::sync::atomic::Ordering::SeqCst))
                    .then_some(FailedSave {
                        written: false,
                        answered_after: Duration::ZERO,
                    })
            })
            .await
        }

        async fn with_failing_storage(
            &self,
            failure: impl Fn(&wiremock::Request) -> Option<FailedSave> + Send + Sync + 'static,
        ) -> (wiremock::MockServer, LocalJob) {
            let server = wiremock::MockServer::start().await;
            let storage = &self.job.control.sources.0.storage;
            let destination = storage.config.storage().reader().url().clone();
            wiremock::Mock::given(wiremock::matchers::method("POST"))
                .respond_with(move |request: &wiremock::Request| {
                    let failed = failure(request);
                    if failed.as_ref().is_none_or(|failed| failed.written) {
                        let answer = forward(&destination, request);
                        if failed.is_none() {
                            return answer;
                        }
                    }
                    wiremock::ResponseTemplate::new(503)
                        .set_delay(failed.map_or(Duration::ZERO, |failed| failed.answered_after))
                })
                .mount(&server)
                .await;
            let job = LocalJob {
                control: LocalControl {
                    repository: Investigations(ClickHouseState::new(
                        litellm_http::Client::no_redirect_for_test(),
                        Connection::parse(&server.uri()).unwrap(),
                    )),
                    ..self.job.control.clone()
                },
                ..self.job.clone()
            };
            (server, job)
        }
    }

    fn forward(destination: &url::Url, request: &wiremock::Request) -> wiremock::ResponseTemplate {
        let mut target = destination.clone();
        target
            .query_pairs_mut()
            .extend_pairs(request.url.query_pairs());
        let body = request.body.clone();
        let content_type = request
            .headers
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let (status, text) = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let response = litellm_http::Client::no_redirect_for_test()
                        .post(target)
                        .header("Content-Type", content_type)
                        .header("Content-Length", body.len().to_string())
                        .body(body)
                        .send()
                        .await
                        .unwrap();
                    (response.status().as_u16(), response.text().await.unwrap())
                })
        })
        .join()
        .unwrap();
        wiremock::ResponseTemplate::new(status).set_body_string(text)
    }

    impl Drop for StoredJob {
        fn drop(&mut self) {
            if self.container.is_some() {
                return;
            }
            let connection = self.connection.clone();
            let database = self.database.clone();
            std::thread::spawn(move || {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap()
                    .block_on(async {
                        execute_statement(
                            &http_client().unwrap(),
                            &connection,
                            &format!("DROP DATABASE `{database}` SYNC"),
                            Duration::from_secs(30),
                        )
                        .await
                        .unwrap();
                    });
            })
            .join()
            .unwrap();
        }
    }

    #[fixture]
    pub(super) async fn stored_job() -> StoredJob {
        let (container, url) = match std::env::var("CLICKHOUSE_STATE_TEST_URL") {
            Ok(url) => (None, url),
            Err(_) => {
                let container = ClickHouse::default()
                    .with_tag("26.9.6.6@sha256:eb4870e7ca7ed70c259eebfcfbee6cf797017f6b5436c2926bbbfe3d4d28486e")
                    .with_env_var("CLICKHOUSE_SKIP_USER_SETUP", "1")
                    .with_copy_to("/etc/clickhouse-server/config.d/lens-keeper.xml", include_bytes!("../../storage-clickhouse/tests/state/fixtures/keeper.xml").to_vec())
                    .start().await.unwrap();
                let url = format!(
                    "http://{}:{}",
                    container.get_host().await.unwrap(),
                    container.get_host_port_ipv4(8123).await.unwrap()
                );
                (Some(container), url)
            }
        };
        let database = format!("lens_local_job_{}", uuid::Uuid::new_v4().simple());
        let connection = Connection::writer(&url).unwrap();
        let client = http_client().unwrap();
        execute_statement(
            &client,
            &connection,
            &format!("CREATE DATABASE `{database}`"),
            Duration::from_secs(30),
        )
        .await
        .unwrap();
        let config = litellm_traces_clickhouse::Config::new(database.clone(), &url, 14).unwrap();
        let store = ClickHouseState::new(client.clone(), config.storage().reader().clone());
        store
            .initialize(&format!("/local-job-tests/{database}"))
            .await
            .unwrap();
        let repository = Investigations(store);
        repository.initialize().await.unwrap();
        let provider = wiremock::MockServer::start().await;
        let deployment = Deployment {
            name: "test-analysis".into(),
            model: "gpt-4o-mini".into(),
            provider: Provider::OpenAiCompatible,
            api_base: Some(format!("{}/v1", provider.uri()).parse().unwrap()),
            api_key: Secret::new("private-fixture-provider-key"),
            input_cost_per_token: Some(0.000001),
            output_cost_per_token: Some(0.000002),
            cache_rates: Default::default(),
            capacity: ModelCapacity {
                max_input_tokens: Some(1_000_000.try_into().unwrap()),
                max_output_tokens: Some(4096.try_into().unwrap()),
            },
            output_limits: OutputLimits {
                max_tokens: Some(1024.try_into().unwrap()),
                ..Default::default()
            },
        };
        let models = AnalysisModels::new(
            lens_analysis::bundled_catalog().unwrap(),
            vec![deployment],
            Default::default(),
        )
        .unwrap();
        let worker_hash = "a".repeat(64);
        let worker = Worker {
            id: "worker".into(),
            name: "Local test worker".into(),
            scope: Scope {
                all_teams: true,
                ..Default::default()
            },
            last_seen: Utc::now(),
            revoked: false,
            analysis_key_id: Some(worker_hash.clone()),
        };
        repository
            .configure_service_worker(&worker, &worker_hash)
            .await
            .unwrap();
        let sources = SourceReader(Arc::new(State::standalone(Storage::new(
            config,
            client,
            "fixture-service-secret".into(),
        ))));
        let control = LocalControl::new(repository, sources, Arc::new(models), worker_hash);
        let settings: LensSettings = serde_json::from_value(json!({"name":"Local job contract", "model":"test-analysis", "monthly_budget":10, "checks":[{"id":"correct","instruction":"The response must match the evidence"}]})).unwrap();
        let lens = lens_investigations::create_lens(
            settings,
            Scope {
                all_teams: true,
                ..Default::default()
            },
            Utc::now(),
            "lens",
            "job",
        )
        .unwrap();
        control.repository.create(&lens).await.unwrap();
        let claim = control.claim().await.unwrap().unwrap();
        let job = LocalJob {
            control,
            lens_id: claim.lens_id,
            job_id: claim.job.id,
            attempt: claim.job.attempts,
            worker_id: claim.job.worker_id.unwrap(),
        };
        StoredJob {
            job,
            provider,
            container,
            connection,
            database,
        }
    }

    pub(super) struct ReadinessQueue {
        pub stored: StoredJob,
        pub control: LocalControl,
        pub source: wiremock::MockServer,
        pub initial: Vec<Lens>,
        pub now: DateTime<Utc>,
    }

    #[fixture]
    pub(super) async fn readiness_queue(#[future(awt)] stored_job: StoredJob) -> ReadinessQueue {
        let source = wiremock::MockServer::start().await;
        wiremock::Mock::given(wiremock::matchers::method("POST"))
            .respond_with(wiremock::ResponseTemplate::new(503))
            .mount(&source)
            .await;
        let config =
            litellm_traces_clickhouse::Config::new("unavailable_traces".into(), &source.uri(), 14)
                .unwrap();
        let state = State::standalone(Storage::new(
            config,
            http_client().unwrap(),
            "fixture-service-secret".into(),
        ));
        state
            .schema_ready
            .store(true, std::sync::atomic::Ordering::Release);
        let control = LocalControl {
            sources: SourceReader(Arc::new(state)),
            ..stored_job.job.control.clone()
        };
        let original = control
            .repository
            .get(&stored_job.job.lens_id)
            .await
            .unwrap()
            .unwrap();
        let now = Utc::now();
        let mut initial = Vec::new();
        for index in 0..21 {
            let lens = Lens {
                jobs: Vec::new(),
                ..lens_investigations::create_lens(
                    LensSettings {
                        enabled: true,
                        agent_name: format!("waiting-agent-{index}"),
                        ..original.settings.clone()
                    },
                    original.scope.clone(),
                    now - chrono::TimeDelta::minutes(10),
                    &format!("auto-agent-{index:02}"),
                    "initial",
                )
                .unwrap()
            };
            initial.push(control.repository.create(&lens).await.unwrap());
        }
        ReadinessQueue {
            stored: stored_job,
            control,
            source,
            initial,
            now,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::{FailedSave, ReadinessQueue, StoredJob, readiness_queue, stored_job};
    use super::*;
    use crate::{control::JobBackend, wire};
    use futures_util::future::BoxFuture;
    use lens_investigations::CheckpointError;
    use rstest::{fixture, rstest};
    use std::sync::{
        Mutex,
        atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering},
    };
    use tokio::sync::Notify;

    #[rstest]
    #[case::schedule(false)]
    #[case::running_lease(true)]
    #[tokio::test]
    async fn claims_wait_until_exact_due_time(
        #[future(awt)] stored_job: StoredJob,
        #[case] running: bool,
    ) {
        let control = &stored_job.job.control;
        let worker = control.worker().await.unwrap();
        let original = control
            .repository
            .get(&stored_job.job.lens_id)
            .await
            .unwrap()
            .unwrap();
        let due: DateTime<Utc> = "2026-10-09T00:00:00.000000900Z".parse().unwrap();
        let queued = Lens {
            next_run_at: due,
            jobs: if running {
                vec![wire::Job {
                    lease_until: Some(due),
                    ..original.jobs[0].clone()
                }]
            } else {
                Vec::new()
            },
            ..original.clone()
        };
        let saved = control
            .repository
            .replace(&original, &queued)
            .await
            .unwrap();
        let before = due - chrono::TimeDelta::nanoseconds(800);

        assert!(control.claim_at(&worker, before).await.unwrap().is_none());
        let unchanged = control.repository.get(&original.id).await.unwrap().unwrap();
        assert_eq!(
            serde_json::to_value(&unchanged).unwrap(),
            serde_json::to_value(&saved).unwrap()
        );

        let claim = control.claim_at(&worker, due).await.unwrap().unwrap();
        assert_eq!(claim.lens_id, original.id);
        assert_eq!(claim.job.status, wire::JobStatus::Running);
        assert_eq!(claim.job.worker_id.as_deref(), Some(worker.id.as_str()));
        assert_eq!(claim.job.attempts, if running { 2 } else { 1 });
        if running {
            assert_eq!(claim.job.id, original.jobs[0].id);
        }
        assert!(claim.job.lease_until.is_some_and(|lease| lease > due));
        assert!(control.claim_at(&worker, due).await.unwrap().is_none());
    }

    #[rstest]
    #[case::due_soon(20, Duration::from_secs(20))]
    #[case::due_later_than_the_recovery_check(7200, RECOVERY_CHECK)]
    #[case::already_due(-5, RECOVERY_CHECK)]
    #[tokio::test]
    async fn idle_worker_sleeps_until_the_next_due_analysis(
        #[future(awt)] stored_job: StoredJob,
        #[case] due_in: i64,
        #[case] expected: Duration,
    ) {
        let control = &stored_job.job.control;
        let original = control
            .repository
            .get(&stored_job.job.lens_id)
            .await
            .unwrap()
            .unwrap();
        let now: DateTime<Utc> = "2026-10-09T00:00:00Z".parse().unwrap();
        let queued = Lens {
            next_run_at: now + chrono::TimeDelta::seconds(due_in),
            jobs: Vec::new(),
            ..original.clone()
        };
        control
            .repository
            .replace(&original, &queued)
            .await
            .unwrap();

        assert_eq!(control.idle_wait(now).await, expected);
    }

    #[rstest]
    #[case::queued(false)]
    #[case::reclaimable(true)]
    #[tokio::test]
    async fn queued_jobs_on_later_pages_do_not_wait_for_failing_readiness_queries(
        #[future(awt)] readiness_queue: ReadinessQueue,
        #[case] reclaimable: bool,
    ) {
        let fixture = readiness_queue;
        let control = &fixture.control;
        let worker = control.worker().await.unwrap();
        let original = control
            .repository
            .get(&fixture.stored.job.lens_id)
            .await
            .unwrap()
            .unwrap();
        let waiting = Lens {
            jobs: vec![wire::Job {
                status: if reclaimable {
                    wire::JobStatus::Running
                } else {
                    wire::JobStatus::Queued
                },
                attempts: i64::from(reclaimable),
                worker_id: reclaimable.then(|| "previous-worker".into()),
                lease_until: reclaimable.then_some(fixture.now - chrono::TimeDelta::minutes(1)),
                created_at: fixture.now - chrono::TimeDelta::minutes(1),
                ..original.jobs[0].clone()
            }],
            ..original.clone()
        };
        control
            .repository
            .replace(&original, &waiting)
            .await
            .unwrap();
        let page = control
            .repository
            .due(&worker.scope, &fixture.now, 20, None)
            .await
            .unwrap();
        assert_eq!(page.len(), 20);
        assert!(!page.iter().any(|entry| entry.lens.id == original.id));
        assert!(
            control
                .automatic_ready(&fixture.initial[0], fixture.now)
                .await
                .is_err()
        );
        assert_eq!(fixture.source.received_requests().await.unwrap().len(), 1);

        let claim = control
            .claim_at(&worker, fixture.now)
            .await
            .unwrap()
            .expect("Queued work must not depend on another agent's trace source");

        assert_eq!(claim.lens_id, original.id);
        assert_eq!(claim.job.id, original.jobs[0].id);
        assert_eq!(claim.job.status, wire::JobStatus::Running);
        assert_eq!(claim.job.worker_id.as_deref(), Some(worker.id.as_str()));
        assert_eq!(claim.job.attempts, i64::from(reclaimable) + 1);
        assert!(
            claim
                .job
                .lease_until
                .is_some_and(|lease| lease > fixture.now)
        );
        assert_eq!(fixture.source.received_requests().await.unwrap().len(), 1);
        let unchanged: Vec<_> = control
            .repository
            .lenses(&worker.scope)
            .await
            .unwrap()
            .into_iter()
            .filter(|lens| lens.id.starts_with("auto-agent-"))
            .collect();
        assert_eq!(
            serde_json::to_value(unchanged).unwrap(),
            serde_json::to_value(fixture.initial).unwrap()
        );
    }

    #[rstest]
    #[tokio::test]
    async fn failing_readiness_queries_leave_every_candidate_unchanged_and_return_no_claim(
        #[future(awt)] readiness_queue: ReadinessQueue,
    ) {
        let fixture = readiness_queue;
        let control = &fixture.control;
        let worker = control.worker().await.unwrap();
        let before = control.repository.lenses(&worker.scope).await.unwrap();
        assert!(
            control
                .automatic_ready(&fixture.initial[0], fixture.now)
                .await
                .is_err()
        );
        assert_eq!(fixture.source.received_requests().await.unwrap().len(), 1);

        assert!(
            control
                .claim_at(&worker, fixture.now)
                .await
                .unwrap()
                .is_none()
        );

        assert_eq!(
            fixture.source.received_requests().await.unwrap().len(),
            fixture.initial.len() + 1
        );
        assert_eq!(
            serde_json::to_value(control.repository.lenses(&worker.scope).await.unwrap()).unwrap(),
            serde_json::to_value(before).unwrap()
        );
    }

    #[rstest]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stopping_during_a_scan_leaves_work_queued_meanwhile_unclaimed(
        #[future(awt)] readiness_queue: ReadinessQueue,
    ) {
        let fixture = readiness_queue;
        let control = &fixture.control;
        let worker = control.worker().await.unwrap();
        let original = control
            .repository
            .get(&fixture.stored.job.lens_id)
            .await
            .unwrap()
            .unwrap();
        control
            .repository
            .replace(
                &original,
                &Lens {
                    jobs: Vec::new(),
                    settings: wire::LensSettings {
                        enabled: false,
                        ..original.settings.clone()
                    },
                    ..original.clone()
                },
            )
            .await
            .unwrap();
        fixture.source.reset().await;
        let entered = Arc::new(Notify::new());
        let signal = entered.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let (resume, wait) = std::sync::mpsc::channel();
        let wait = Mutex::new(wait);
        wiremock::Mock::given(wiremock::matchers::method("POST"))
            .respond_with(move |_: &wiremock::Request| {
                if count.fetch_add(1, Ordering::SeqCst) == 0 {
                    signal.notify_one();
                    let _ = wait.lock().unwrap().recv_timeout(Duration::from_secs(20));
                }
                wiremock::ResponseTemplate::new(503)
            })
            .mount(&fixture.source)
            .await;
        let clock = AtomicI64::new(fixture.now.timestamp_millis());
        let queued_at = fixture.now + chrono::TimeDelta::minutes(6);
        let queued = lens_investigations::create_lens(
            original.settings.clone(),
            original.scope.clone(),
            queued_at,
            "queued-during-shutdown",
            "new-job",
        )
        .unwrap();
        let (stop, stopping) = watch::channel(false);
        let scan = control.claim_with_clock(
            &worker,
            || DateTime::from_timestamp_millis(clock.load(Ordering::SeqCst)).unwrap(),
            &stopping,
        );
        let shutdown = async {
            entered.notified().await;
            let created = control.repository.create(&queued).await.unwrap();
            clock.store(queued_at.timestamp_millis(), Ordering::SeqCst);
            stop.send(true).unwrap();
            resume.send(()).unwrap();
            created
        };
        let both = async { tokio::join!(scan, shutdown) };
        let (claim, created) = tokio::time::timeout(Duration::from_secs(10), both)
            .await
            .expect("The scan must enter its first readiness probe and then stop");

        assert!(claim.unwrap().is_none());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let unclaimed = control.repository.get(&queued.id).await.unwrap().unwrap();
        assert_eq!(
            serde_json::to_value(&unclaimed).unwrap(),
            serde_json::to_value(&created).unwrap()
        );
    }

    #[rstest]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn work_queued_during_a_readiness_probe_is_claimed_next_with_a_fresh_lease(
        #[future(awt)] readiness_queue: ReadinessQueue,
    ) {
        let fixture = readiness_queue;
        let control = &fixture.control;
        let worker = control.worker().await.unwrap();
        let original = control
            .repository
            .get(&fixture.stored.job.lens_id)
            .await
            .unwrap()
            .unwrap();
        control
            .repository
            .replace(
                &original,
                &Lens {
                    jobs: Vec::new(),
                    settings: wire::LensSettings {
                        enabled: false,
                        ..original.settings.clone()
                    },
                    ..original.clone()
                },
            )
            .await
            .unwrap();
        fixture.source.reset().await;
        let entered = Arc::new(Notify::new());
        let signal = entered.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let (release, wait) = std::sync::mpsc::channel();
        let wait = Mutex::new(wait);
        wiremock::Mock::given(wiremock::matchers::method("POST"))
            .respond_with(move |_: &wiremock::Request| {
                if count.fetch_add(1, Ordering::SeqCst) == 0 {
                    signal.notify_one();
                    wait.lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(20))
                        .unwrap();
                }
                wiremock::ResponseTemplate::new(503)
            })
            .mount(&fixture.source)
            .await;
        let clock = Arc::new(AtomicI64::new(fixture.now.timestamp_millis()));
        let task_clock = clock.clone();
        let task_control = control.clone();
        let task_worker = worker.clone();
        let claim_task = tokio::spawn(async move {
            let (_running, stop) = watch::channel(false);
            task_control
                .claim_with_clock(
                    &task_worker,
                    move || {
                        DateTime::from_timestamp_millis(task_clock.load(Ordering::SeqCst)).unwrap()
                    },
                    &stop,
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(10), entered.notified())
            .await
            .expect("The scheduled scan must enter its first readiness probe");
        let queued_at = DateTime::from_timestamp_millis(clock.load(Ordering::SeqCst)).unwrap()
            + chrono::TimeDelta::minutes(6);
        let queued = lens_investigations::create_lens(
            original.settings.clone(),
            original.scope.clone(),
            queued_at,
            "queued-during-readiness",
            "new-job",
        )
        .unwrap();
        control.repository.create(&queued).await.unwrap();
        clock.store(queued_at.timestamp_millis(), Ordering::SeqCst);
        release.send(()).unwrap();

        let claim = tokio::time::timeout(Duration::from_secs(10), claim_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .expect("New queued work must precede the remaining readiness probes");

        assert_eq!(claim.lens_id, queued.id);
        assert_eq!(claim.job.id, "new-job");
        assert_eq!(claim.job.worker_id.as_deref(), Some(worker.id.as_str()));
        assert_eq!(claim.job.attempts, 1);
        assert_eq!(claim.job.status, wire::JobStatus::Running);
        assert_eq!(
            claim.job.lease_until,
            Some(queued_at + chrono::TimeDelta::minutes(5))
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let unchanged: Vec<_> = control
            .repository
            .lenses(&worker.scope)
            .await
            .unwrap()
            .into_iter()
            .filter(|lens| lens.id.starts_with("auto-agent-"))
            .collect();
        assert_eq!(
            serde_json::to_value(unchanged).unwrap(),
            serde_json::to_value(fixture.initial).unwrap()
        );
    }

    fn unavailable() -> Error {
        CheckpointError::Store(RepositoryError::Unavailable(Box::new(
            std::io::Error::from(std::io::ErrorKind::ConnectionReset),
        )))
        .into()
    }

    #[rstest]
    #[case::checkpoint_outage(unavailable(), 503, true)]
    #[case::state_outage(
        Error::StateStorage(litellm_storage_clickhouse::Error::QueryFailed(503)),
        503,
        true
    )]
    #[case::checkpoint_conflict(CheckpointError::Store(RepositoryError::Conflict).into(), 409, false)]
    #[case::unconfirmed_write(RepositoryError::WriteUnconfirmed.into(), 409, false)]
    #[case::unconfirmed_checkpoint(CheckpointError::Store(RepositoryError::WriteUnconfirmed).into(), 409, false)]
    #[case::invalid_progress(CheckpointError::Invalid(lens_investigations::Error::ReviewCount).into(), 422, false)]
    #[case::oversized_response(
        Error::StateStorage(litellm_storage_clickhouse::Error::ResponseTooLarge),
        413,
        false
    )]
    fn local_errors_preserve_control_failure_semantics(
        #[case] input: Error,
        #[case] status: u16,
        #[case] retryable: bool,
    ) {
        let error = backend_error(input);
        assert!(error.is_control_failure());
        assert_eq!(error.retryable(), retryable);
        assert!(matches!(error, Error::Control { status: actual, .. } if actual == status));
    }

    #[rstest]
    #[case::write(RepositoryError::WriteUnconfirmed.into())]
    #[case::checkpoint(CheckpointError::Store(RepositoryError::WriteUnconfirmed).into())]
    fn unconfirmed_writes_preserve_their_diagnostic(#[case] input: Error) {
        let Error::Control { diagnostic, .. } = backend_error(input) else {
            panic!("Expected a control failure");
        };
        assert_eq!(
            diagnostic,
            Some(RepositoryError::WriteUnconfirmed.to_string())
        );
    }

    #[rstest]
    #[case::checkpoint(CheckpointError::Ownership.into())]
    #[case::active_job(Error::JobOwnershipLost)]
    fn confirmed_ownership_loss_remains_typed_and_nonretryable(#[case] input: Error) {
        let error = backend_error(input);
        assert!(matches!(error, Error::JobOwnershipLost));
        assert!(error.is_control_failure());
        assert!(!error.retryable());
        assert_eq!(error.status(), http::StatusCode::CONFLICT);
    }

    struct WaitingJob {
        sample: Mutex<wire::Sample>,
        sample_entered: Notify,
        sample_ready: Notify,
        pulse_seen: Notify,
        pulse_calls: AtomicUsize,
        heartbeat_error: Mutex<Option<Error>>,
        progress_error: Mutex<Option<Error>>,
        model_error: Mutex<Option<Error>>,
        model_calls: AtomicUsize,
        finish_error: Mutex<Option<Error>>,
        finish_stalled: AtomicBool,
        results: Mutex<Vec<wire::Result>>,
    }

    #[fixture]
    fn waiting_job() -> Arc<WaitingJob> {
        Arc::new(WaitingJob {
            sample: Mutex::new(
                serde_json::from_value(
                    serde_json::json!({"executions":[],"eligible":0,"selected":0}),
                )
                .unwrap(),
            ),
            sample_entered: Notify::new(),
            sample_ready: Notify::new(),
            pulse_seen: Notify::new(),
            pulse_calls: AtomicUsize::new(0),
            heartbeat_error: Mutex::new(None),
            progress_error: Mutex::new(None),
            model_error: Mutex::new(None),
            model_calls: AtomicUsize::new(0),
            finish_error: Mutex::new(None),
            finish_stalled: AtomicBool::new(false),
            results: Mutex::new(vec![]),
        })
    }

    impl JobBackend for WaitingJob {
        fn sample(&self) -> BoxFuture<'_, Result<wire::Sample, Error>> {
            Box::pin(async move {
                self.sample_entered.notify_one();
                self.sample_ready.notified().await;
                Ok(self.sample.lock().unwrap().clone())
            })
        }

        fn reviews(&self) -> BoxFuture<'_, Result<Vec<wire::Review>, Error>> {
            Box::pin(async { Ok(vec![]) })
        }

        fn content<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
            _: usize,
        ) -> BoxFuture<'a, Result<wire::ExecutionContent, Error>> {
            Box::pin(async { Err(Error::InvalidRequest) })
        }

        fn model<'a>(
            &'a self,
            _: &'a wire::ModelRequest,
            _: Option<lens_analysis::ResponseSchema<'a>>,
        ) -> BoxFuture<'a, Result<wire::ModelResult, Error>> {
            Box::pin(async move {
                self.model_calls.fetch_add(1, Ordering::SeqCst);
                Err(backend_error(
                    self.model_error
                        .lock()
                        .unwrap()
                        .take()
                        .unwrap_or(Error::InvalidRequest),
                ))
            })
        }

        fn progress<'a>(&'a self, _: &'a wire::Progress) -> BoxFuture<'a, Result<(), Error>> {
            Box::pin(async move {
                self.progress_error
                    .lock()
                    .unwrap()
                    .take()
                    .map_or(Ok(()), |error| Err(backend_error(error)))
            })
        }

        fn heartbeat(&self) -> BoxFuture<'_, Result<(), Error>> {
            Box::pin(async move {
                self.pulse_calls.fetch_add(1, Ordering::SeqCst);
                self.pulse_seen.notify_one();
                if let Some(error) = self.heartbeat_error.lock().unwrap().take() {
                    return Err(heartbeat_error(error));
                }
                Ok(())
            })
        }

        fn finish<'a>(&'a self, result: &'a wire::Result) -> BoxFuture<'a, Result<(), Error>> {
            Box::pin(async move {
                self.results.lock().unwrap().push(result.clone());
                if self.finish_stalled.load(Ordering::SeqCst) {
                    std::future::pending::<()>().await;
                }
                self.finish_error
                    .lock()
                    .unwrap()
                    .take()
                    .map_or(Ok(()), |error| Err(backend_error(error)))
            })
        }
    }

    #[rstest]
    #[case::storage_recovers(unavailable(), false)]
    #[case::write_conflict(RepositoryError::Conflict.into(), false)]
    #[case::checkpoint_conflict(CheckpointError::Store(RepositoryError::Conflict).into(), false)]
    #[case::unconfirmed_write(RepositoryError::WriteUnconfirmed.into(), false)]
    #[case::unconfirmed_checkpoint(CheckpointError::Store(RepositoryError::WriteUnconfirmed).into(), false)]
    #[case::ownership_revoked(CheckpointError::Ownership.into(), true)]
    #[case::expired_lease(Error::JobOwnershipLost, true)]
    #[tokio::test(start_paused = true)]
    async fn heartbeat_storage_failure_keeps_work_alive_but_revocation_stops_it(
        waiting_job: Arc<WaitingJob>,
        #[case] error: Error,
        #[case] revoked: bool,
    ) {
        let backend = waiting_job;
        *backend.heartbeat_error.lock().unwrap() = Some(error);
        let client = JobClient::local(backend.clone(), 1, Arc::new(Semaphore::new(1)));
        let claim = serde_json::from_str(include_str!("../tests/fixtures/claim.json")).unwrap();
        let task = tokio::spawn(crate::worker::execute(claim, client));
        tokio::time::timeout(Duration::from_secs(1), backend.sample_entered.notified())
            .await
            .unwrap();
        tokio::time::advance(Duration::from_secs(30)).await;
        tokio::time::timeout(Duration::from_secs(1), backend.pulse_seen.notified())
            .await
            .unwrap();
        if revoked {
            tokio::time::timeout(Duration::from_secs(1), task)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(backend.pulse_calls.load(Ordering::SeqCst), 1);
            assert!(backend.results.lock().unwrap().is_empty());
            return;
        }
        assert!(!task.is_finished());
        tokio::time::advance(Duration::from_secs(30)).await;
        tokio::time::timeout(Duration::from_secs(1), backend.pulse_seen.notified())
            .await
            .unwrap();
        assert!(!task.is_finished());
        assert_eq!(backend.pulse_calls.load(Ordering::SeqCst), 2);
        backend.sample_ready.notify_one();
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let results = backend.results.lock().unwrap();
        assert_eq!(results.len(), 1);
        assert!(results[0].error.is_empty());
    }

    #[rstest]
    #[case::conflict(CheckpointError::Store(RepositoryError::Conflict).into())]
    #[case::unconfirmed(CheckpointError::Store(RepositoryError::WriteUnconfirmed).into())]
    #[case::http_conflict(rejected(409, "The operation conflicted"))]
    #[tokio::test(start_paused = true)]
    async fn ordinary_progress_conflicts_record_a_failed_result_once(
        waiting_job: Arc<WaitingJob>,
        #[case] error: Error,
    ) {
        *waiting_job.sample.lock().unwrap() =
            serde_json::from_str(include_str!("../tests/fixtures/sample.json")).unwrap();
        *waiting_job.progress_error.lock().unwrap() = Some(error);
        waiting_job.sample_ready.notify_one();
        let client = JobClient::local(waiting_job.clone(), 1, Arc::new(Semaphore::new(1)));
        let claim = serde_json::from_str(include_str!("../tests/fixtures/claim.json")).unwrap();
        tokio::time::timeout(
            Duration::from_secs(1),
            crate::worker::execute(claim, client),
        )
        .await
        .unwrap()
        .unwrap();
        let results = waiting_job.results.lock().unwrap();
        assert_eq!(results.len(), 1);
        assert!(results[0].error.contains("HTTP 409"));
        assert!(results[0].findings.is_empty());
        assert_eq!(
            lens_investigations::result_status(&results[0]),
            lens_investigations::TerminalStatus::Failed
        );
        assert_eq!(waiting_job.model_calls.load(Ordering::SeqCst), 0);
    }

    #[rstest]
    #[case::conflict(RepositoryError::Conflict.into())]
    #[case::unconfirmed(RepositoryError::WriteUnconfirmed.into())]
    #[case::provider_conflict(rejected(409, "Provider rejected request"))]
    #[tokio::test(start_paused = true)]
    async fn model_write_failures_are_not_replayed(
        waiting_job: Arc<WaitingJob>,
        #[case] error: Error,
    ) {
        *waiting_job.model_error.lock().unwrap() = Some(error);
        let client = JobClient::local(waiting_job.clone(), 1, Arc::new(Semaphore::new(1)));
        let request = crate::model::request(
            wire::ModelRequestPurpose::Investigate,
            serde_json::json!({}),
        )
        .unwrap();
        let error = tokio::time::timeout(Duration::from_secs(1), client.model(&request))
            .await
            .unwrap()
            .unwrap_err();
        assert!(matches!(error, Error::Control { status: 409, .. }));
        assert!(!error.retryable());
        assert_eq!(waiting_job.model_calls.load(Ordering::SeqCst), 1);
    }

    #[rstest]
    #[tokio::test(start_paused = true)]
    async fn failure_persistence_conflicts_are_returned_to_the_worker_loop(
        waiting_job: Arc<WaitingJob>,
    ) {
        *waiting_job.sample.lock().unwrap() =
            serde_json::from_str(include_str!("../tests/fixtures/sample.json")).unwrap();
        *waiting_job.progress_error.lock().unwrap() = Some(RepositoryError::Conflict.into());
        *waiting_job.finish_error.lock().unwrap() = Some(RepositoryError::WriteUnconfirmed.into());
        waiting_job.sample_ready.notify_one();
        let client = JobClient::local(waiting_job.clone(), 1, Arc::new(Semaphore::new(1)));
        let claim = serde_json::from_str(include_str!("../tests/fixtures/claim.json")).unwrap();
        let error = tokio::time::timeout(
            Duration::from_secs(1),
            crate::worker::execute(claim, client),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert!(matches!(error, Error::Control { status: 409, .. }));
        assert_eq!(waiting_job.results.lock().unwrap().len(), 1);
    }
    #[rstest]
    #[tokio::test(start_paused = true)]
    async fn draining_work_keeps_its_heartbeat_and_finishes_before_the_deadline(
        waiting_job: Arc<WaitingJob>,
    ) {
        let (stop, stopping) = watch::channel(false);
        let client = JobClient::local(waiting_job.clone(), 1, Arc::new(Semaphore::new(1)));
        let claim = serde_json::from_str(include_str!("../tests/fixtures/claim.json")).unwrap();
        let task = tokio::spawn(crate::worker::execute_until(
            claim,
            client,
            drained(stopping),
        ));
        tokio::time::timeout(
            Duration::from_secs(1),
            waiting_job.sample_entered.notified(),
        )
        .await
        .unwrap();
        tokio::time::advance(Duration::from_secs(29)).await;
        stop.send(true).unwrap();
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::time::timeout(Duration::from_secs(1), waiting_job.pulse_seen.notified())
            .await
            .unwrap();
        assert!(!task.is_finished());
        waiting_job.sample_ready.notify_one();
        let outcome = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(outcome, Execution::Finished);
        assert_eq!(waiting_job.pulse_calls.load(Ordering::SeqCst), 1);
        let results = waiting_job.results.lock().unwrap();
        assert_eq!(results.len(), 1);
        assert!(results[0].error.is_empty());
    }

    #[rstest]
    #[tokio::test(start_paused = true)]
    async fn drain_deadline_cancels_unfinished_work_without_recording_a_result(
        waiting_job: Arc<WaitingJob>,
    ) {
        let (stop, stopping) = watch::channel(false);
        let client = JobClient::local(waiting_job.clone(), 1, Arc::new(Semaphore::new(1)));
        let claim = serde_json::from_str(include_str!("../tests/fixtures/claim.json")).unwrap();
        let run = crate::worker::execute_until(claim, client, drained(stopping));
        let shutdown = async {
            waiting_job.sample_entered.notified().await;
            stop.send(true).unwrap();
            tokio::time::Instant::now()
        };
        let both = async { tokio::join!(run, shutdown) };
        let (outcome, stopped_at) = tokio::time::timeout(SHUTDOWN_DRAIN * 2, both)
            .await
            .unwrap();
        assert_eq!(outcome.unwrap(), Execution::Interrupted);
        assert_eq!(tokio::time::Instant::now() - stopped_at, SHUTDOWN_DRAIN);
        assert_eq!(Arc::strong_count(&waiting_job), 1);
        assert!(waiting_job.results.lock().unwrap().is_empty());
        assert_eq!(waiting_job.pulse_calls.load(Ordering::SeqCst), 0);
    }

    #[rstest]
    #[tokio::test(start_paused = true)]
    async fn drain_deadline_cancels_recording_a_failed_analysis(waiting_job: Arc<WaitingJob>) {
        *waiting_job.sample.lock().unwrap() =
            serde_json::from_str(include_str!("../tests/fixtures/sample.json")).unwrap();
        *waiting_job.progress_error.lock().unwrap() = Some(rejected(422, "Invalid progress"));
        waiting_job.finish_stalled.store(true, Ordering::SeqCst);
        waiting_job.sample_ready.notify_one();
        let client = JobClient::local(waiting_job.clone(), 1, Arc::new(Semaphore::new(1)));
        let claim = serde_json::from_str(include_str!("../tests/fixtures/claim.json")).unwrap();
        let (_stop, stopping) = watch::channel(true);
        let outcome = tokio::time::timeout(
            SHUTDOWN_DRAIN * 2,
            crate::worker::execute_until(claim, client, drained(stopping)),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(outcome, Execution::Interrupted);
        assert_eq!(waiting_job.results.lock().unwrap().len(), 1);
    }

    #[rstest]
    #[case::conflict(|| RepositoryError::Conflict.into(), 7, 63)]
    #[case::unconfirmed(|| RepositoryError::WriteUnconfirmed.into(), 7, 63)]
    #[case::checkpoint_outage(unavailable, 7, 63)]
    #[case::state_outage(|| Error::StateStorage(litellm_storage_clickhouse::Error::Transport), 7, 63)]
    #[case::ownership_lost(|| CheckpointError::Ownership.into(), 1, 0)]
    #[case::reassigned(|| Error::JobOwnershipLost, 1, 0)]
    #[case::invalid_progress(|| CheckpointError::Invalid(lens_investigations::Error::ReviewCount).into(), 1, 0)]
    #[case::rejected(|| rejected(422, "Review references a trace outside this job"), 1, 0)]
    #[tokio::test(start_paused = true)]
    async fn only_storage_failures_are_repeated_and_the_last_one_is_returned(
        #[case] error: fn() -> Error,
        #[case] attempts: usize,
        #[case] seconds: u64,
    ) {
        let calls = AtomicUsize::new(0);
        let started = tokio::time::Instant::now();
        let result: Result<(), Error> = saved(|| async {
            calls.fetch_add(1, Ordering::SeqCst);
            Err(error())
        })
        .await;
        assert_eq!(result.unwrap_err().to_string(), error().to_string());
        assert_eq!(calls.load(Ordering::SeqCst), attempts);
        assert_eq!(started.elapsed(), Duration::from_secs(seconds));
    }

    #[rstest]
    #[tokio::test]
    async fn released_claims_are_reclaimed_at_once_and_the_old_attempt_cannot_release_the_new_one(
        #[future(awt)] stored_job: StoredJob,
    ) {
        let job = &stored_job.job;
        let control = &job.control;
        let worker = control.worker().await.unwrap();
        let (_, claimed) = job.assigned().await.unwrap();
        let released_at = claimed.lease_until.unwrap() - chrono::TimeDelta::minutes(1);

        job.release_at(released_at).await.unwrap();
        let lens = job.lens().await.unwrap();
        let released = current_job(&lens).unwrap();
        assert_eq!(released.lease_until, Some(released_at));
        assert_eq!(released.status, wire::JobStatus::Running);
        assert_eq!(released.attempts, claimed.attempts);

        let reclaimed = control
            .claim_at(&worker, released_at)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reclaimed.job.id, claimed.id);
        assert_eq!(reclaimed.job.attempts, claimed.attempts + 1);
        assert!(matches!(
            job.release_at(released_at).await,
            Err(Error::JobOwnershipLost)
        ));
        let lens = job.lens().await.unwrap();
        let current = current_job(&lens).unwrap();
        assert_eq!(current.attempts, reclaimed.job.attempts);
        assert_eq!(current.lease_until, reclaimed.job.lease_until);
    }

    fn other_worker(job: &LocalJob, now: DateTime<Utc>) -> (LocalJob, DateTime<Utc>) {
        let job = LocalJob {
            worker_id: "other-worker".into(),
            ..job.clone()
        };
        (job, now)
    }

    fn earlier_attempt(job: &LocalJob, now: DateTime<Utc>) -> (LocalJob, DateTime<Utc>) {
        let job = LocalJob {
            attempt: job.attempt - 1,
            ..job.clone()
        };
        (job, now)
    }

    fn other_job(job: &LocalJob, now: DateTime<Utc>) -> (LocalJob, DateTime<Utc>) {
        let job = LocalJob {
            job_id: "other-job".into(),
            ..job.clone()
        };
        (job, now)
    }

    fn expired_lease(job: &LocalJob, now: DateTime<Utc>) -> (LocalJob, DateTime<Utc>) {
        (job.clone(), now + chrono::TimeDelta::minutes(1))
    }

    #[rstest]
    #[case::other_worker(other_worker)]
    #[case::earlier_attempt(earlier_attempt)]
    #[case::other_job(other_job)]
    #[case::expired_lease(expired_lease)]
    #[tokio::test]
    async fn release_leaves_claims_it_does_not_own_unchanged(
        #[future(awt)] stored_job: StoredJob,
        #[case] stale: fn(&LocalJob, DateTime<Utc>) -> (LocalJob, DateTime<Utc>),
    ) {
        let (before, claimed) = stored_job.job.assigned().await.unwrap();
        let live = claimed.lease_until.unwrap() - chrono::TimeDelta::minutes(1);
        let (job, now) = stale(&stored_job.job, live);

        assert!(matches!(
            job.release_at(now).await,
            Err(Error::JobOwnershipLost)
        ));
        let after = stored_job.job.lens().await.unwrap();
        assert_eq!(
            serde_json::to_value(&after).unwrap(),
            serde_json::to_value(&before).unwrap()
        );
    }

    #[rstest]
    #[tokio::test]
    async fn a_claim_that_lands_after_shutdown_is_released_without_running(
        #[future(awt)] stored_job: StoredJob,
    ) {
        let job = &stored_job.job;
        let control = &job.control;
        let worker = control.worker().await.unwrap();
        let (_, claimed) = job.assigned().await.unwrap();
        let released_at = claimed.lease_until.unwrap() - chrono::TimeDelta::minutes(1);
        job.release_at(released_at).await.unwrap();
        let landed = control
            .claim_at(&worker, released_at)
            .await
            .unwrap()
            .unwrap();
        let (_stop, stopping) = watch::channel(true);

        assert!(
            control
                .run_claim(landed, stopping, || released_at)
                .await
                .unwrap()
        );
        let lens = job.lens().await.unwrap();
        let released = current_job(&lens).unwrap().clone();
        assert_eq!(released.status, wire::JobStatus::Running);
        assert_eq!(released.attempts, claimed.attempts + 1);
        assert_eq!(released.lease_until, Some(released_at));
        assert!(released.sample.is_none());
        let reclaimed = control
            .claim_at(&worker, released_at)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reclaimed.job.attempts, claimed.attempts + 2);
    }

    #[rstest]
    #[tokio::test]
    async fn a_stopped_worker_claims_no_new_work(#[future(awt)] stored_job: StoredJob) {
        let job = &stored_job.job;
        let (_, claimed) = job.assigned().await.unwrap();
        let released_at = claimed.created_at;
        job.release_at(released_at).await.unwrap();
        let (_stop, stopping) = watch::channel(true);

        job.control.clone().serve_until(stopping).await;
        let lens = job.lens().await.unwrap();
        let current = current_job(&lens).unwrap();
        assert_eq!(current.attempts, claimed.attempts);
        assert_eq!(current.lease_until, Some(released_at));
    }

    #[rstest]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_worker_progress_recovers_after_a_committed_write_times_out(
        #[future(awt)] stored_job: StoredJob,
    ) {
        let count = Arc::new(AtomicUsize::new(0));
        let publications = count.clone();
        let (_server, job) = stored_job
            .with_failing_saves(move || {
                (publications.fetch_add(1, Ordering::SeqCst) == 0).then_some(FailedSave {
                    written: true,
                    answered_after: Duration::from_secs(15),
                })
            })
            .await;
        let client = JobClient::local(Arc::new(job), 4, Arc::new(Semaphore::new(4)));
        let tasks = (0..4).map(|index| {
            let client = client.clone();
            async move {
                client
                    .progress(&wire::Progress {
                        activity: Some(wire::Activity {
                            id: format!("candidate-{index}"),
                            phase: wire::ActivityPhase::Investigate,
                            label: "Checking candidate".into(),
                            execution_ids: vec![],
                            started_at: Utc::now(),
                            operations: vec![],
                            tool_calls: vec![],
                            finished: false,
                        }),
                        ..Default::default()
                    })
                    .await
            }
        });
        let results = futures_util::future::join_all(tasks).await;
        results.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
        let saved = stored_job
            .job
            .control
            .repository
            .get("lens")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.jobs[0].activities.len(), 4);
        assert!(count.load(Ordering::SeqCst) >= 2);
    }
}
