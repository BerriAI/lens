use std::sync::{Arc, atomic::Ordering};

use crate::{eval_judge::GatewayJudge, eval_runtime::EvalRuntime};
use axum::Router;
use lens_auth::ingestion::Ingestion;
use lens_auth::{Authentication, Settings};
use lens_server::datasets::DatasetConfig;
use lens_server::tracing::TraceConfig;
use litellm_storage_clickhouse::{
    datasets::Datasets, evals::EvalStore, ingestion::IngestionKeys, sessions::Sessions,
    state::ClickHouseState,
};
use litellm_traces_clickhouse::evals::EvalTraces;
use tokio::task::JoinHandle;

use crate::{Error, State, local_credentials::LocalCredentials, storage::TraceApi};
use lens_investigations::WorkerRepository;
use lens_server::models::ModelCatalog;
use sha2::{Digest, Sha256};

const GATEWAY_RELOAD: std::time::Duration = std::time::Duration::from_secs(30);
const GATEWAY_RETRY: std::time::Duration = std::time::Duration::from_secs(2);
const GATEWAY_RETRY_LIMIT: std::time::Duration = std::time::Duration::from_secs(60);

pub async fn retry_storage_startup<T, E: Into<Error>>(
    mut operation: impl AsyncFnMut() -> Result<T, E>,
) -> Result<T, Error> {
    let mut delay = std::time::Duration::from_secs(1);
    loop {
        match operation().await.map_err(Into::into) {
            Err(error) if error.storage_temporarily_unavailable() => {
                tracing::warn!(
                    retry_in_seconds = delay.as_secs(),
                    "Waiting for Lens storage during startup"
                );
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(std::time::Duration::from_secs(15));
            }
            result => return result,
        }
    }
}

pub struct EvalConfig {
    pub public_url: String,
    pub judge: GatewayJudge,
}

pub struct Application {
    pub router: Router,
    pub credentials: Arc<LocalCredentials<IngestionKeys>>,
    pub local_worker: Option<crate::local::LocalControl>,
    pub signals_worker: Option<crate::signals::SignalsWorker>,
    pub alert_rules: Option<crate::alert_rules::AlertRules>,
    pub signal_alerts: Option<Arc<crate::signal_alerts::SignalAlerts>>,
    pub company_worker: Option<crate::company::CompanyWorker>,
    pub usage_worker: Option<crate::company::UsageWorker>,
    pub profiles_worker: Option<crate::task_profiles::ProfilesWorker>,
    pub evals: EvalRuntime,
    pub optimizations: crate::optimizations::Optimizations,
    authentication: Arc<Authentication<Sessions>>,
}

impl Application {
    pub fn with_external_usage(mut self) -> Result<Self, Error> {
        if let Some(router) = crate::external_usage::router(self.authentication.clone())? {
            self.router = self.router.merge(router);
        }
        Ok(self)
    }

    pub fn with_signal_alerts(
        mut self,
        seed: &str,
        ui_url: url::Url,
        legacy_findings: bool,
    ) -> Result<Self, Error> {
        let alerts = crate::signal_alerts::SignalAlerts::new(
            self.authentication.clone(),
            seed,
            ui_url,
            legacy_findings,
        )?;
        self.router = self.router.merge(alerts.router());
        self.signal_alerts = Some(alerts);
        Ok(self)
    }
    pub fn with_github(
        mut self,
        github: Option<lens_server::github::GitHubApp>,
        public_url: url::Url,
        admin_token: &str,
        service_url: Option<url::Url>,
        service_enabled: bool,
    ) -> Result<Self, Error> {
        self.router = self.router.merge(lens_server::github::router(
            self.authentication.clone(),
            litellm_storage_clickhouse::github::GitHubStore(self.authentication.sessions.0.clone()),
            lens_server::github::GitHubSettings::new(
                github,
                public_url,
                admin_token,
                service_url,
                service_enabled,
            )?,
        ));
        Ok(self)
    }

    pub async fn with_local(
        self,
        state: Arc<State>,
        deployments: Vec<lens_analysis::Deployment>,
        evaluation_deployments: Vec<lens_decisions::Deployment>,
        seed: &str,
        gateway: Option<lens_inference::GatewayBase>,
    ) -> Result<Self, Error> {
        let models =
            crate::gateway::Models::new(deployments, evaluation_deployments, gateway, None)?;
        self.with_models(state, models, seed).await
    }

    pub async fn with_models(
        mut self,
        state: Arc<State>,
        models: crate::gateway::Models,
        seed: &str,
    ) -> Result<Self, Error> {
        let authentication = self.authentication.clone();
        let alert_rules = crate::alert_rules::AlertRules::new(
            authentication.clone(),
            crate::SourceReader(state.clone()),
        );
        self.router = self.router.merge(alert_rules.router());
        self.alert_rules = Some(alert_rules);
        let models = models.connected_by(move || {
            let (base, key) = authentication.settings.connected_model_gateway()?;
            crate::gateway::GatewayConfig::new(&base, key).ok()
        });
        let company_wake = crate::wake::Wake::default();
        self.router = self.router.merge(crate::company::models_router(
            self.authentication.clone(),
            models.clone(),
            state.clone(),
            company_wake.clone(),
        ));
        self.usage_worker = Some(crate::company::UsageWorker {
            refresh: std::time::Duration::from_secs(60),
            owner: uuid::Uuid::new_v4().to_string(),
            bucket_sessions: 125_000,
            state: state.clone(),
            store: self.authentication.sessions.0.clone(),
        });
        self.company_worker = Some(crate::company::CompanyWorker {
            wake: company_wake.clone(),
            state: state.clone(),
            store: self.authentication.sessions.0.clone(),
            models: models.clone(),
        });
        tokio::spawn(reconnect(models.clone(), company_wake));
        self.optimizations.configure(&models)?;
        let signals = crate::signals::SignalsWorker {
            repository: crate::signals::CachedSignals::new(
                litellm_storage_clickhouse::signals::Signals(
                    self.authentication.sessions.0.clone(),
                ),
                state.wake.clone(),
            ),
            sources: crate::SourceReader(state.clone()),
            models: models.clone(),
        };
        let repository = litellm_storage_clickhouse::investigations::Investigations(
            self.authentication.sessions.0.clone(),
        );
        retry_storage_startup(async || repository.initialize().await).await?;
        let token_hash = format!(
            "{:x}",
            Sha256::digest(format!("lens.local.worker.v1\0{seed}"))
        );
        let worker = lens_contract::investigations::Worker {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Lens".into(),
            scope: lens_contract::investigations::Scope {
                all_teams: true,
                ..Default::default()
            },
            last_seen: chrono::Utc::now(),
            revoked: false,
            analysis_key_id: (!models.analysis().models().is_empty()).then(|| token_hash.clone()),
        };
        retry_storage_startup(async || {
            repository
                .configure_service_worker(&worker, &token_hash)
                .await
        })
        .await?;
        let control = crate::local::LocalControl::new(
            repository,
            crate::SourceReader(state),
            models.clone(),
            token_hash,
        )
        .with_investigator_environment();
        self.router = self.router.merge(crate::reports::router(
            self.authentication.clone(),
            control.sources.clone(),
            models.clone(),
        ));
        let mcp_reads = lens_server::tracing::AdminTools(Arc::new(crate::mcp::Reads {
            store: self.authentication.sessions.0.clone(),
            investigations: control.repository.clone(),
            signals: litellm_storage_clickhouse::signals::Signals(
                self.authentication.sessions.0.clone(),
            ),
            models: models.clone(),
        }));
        let wake = control.wake.clone();
        self.router = self
            .router
            .merge(
                lens_server::investigations::router(
                    self.authentication.clone(),
                    control.repository.clone(),
                    Arc::new(control.clone()),
                )
                .layer(axum::middleware::from_fn(
                    move |request: axum::extract::Request, next: axum::middleware::Next| {
                        let wake = wake.clone();
                        async move {
                            let write = !request.method().is_safe();
                            let response = next.run(request).await;
                            if write && response.status().is_success() {
                                wake.notify();
                            }
                            response
                        }
                    },
                )),
            )
            .merge(lens_server::activity::router(
                self.authentication.clone(),
                control.repository.clone(),
                Some(control.sources.clone()),
            ))
            .merge(lens_server::models::with_catalog(
                self.authentication.clone(),
                models.clone(),
            ))
            .merge(crate::signals::tuning::router(
                self.authentication.clone(),
                control.sources.clone(),
                models.clone(),
            ))
            .merge(lens_server::signals::with_catalog(
                self.authentication.clone(),
                signals.repository.uncached(),
                models,
            ))
            .layer(axum::Extension(mcp_reads));
        self.local_worker = Some(control);
        self.signals_worker = Some(signals);
        Ok(self)
    }

    pub fn with_profiles(
        mut self,
        state: Arc<State>,
        defaults: lens_contract::profiles::DiscoveryModelChoice,
    ) -> Self {
        let store = self.authentication.sessions.0.clone();
        let models = self
            .local_worker
            .as_ref()
            .and_then(|worker| match &worker.models {
                crate::gateway::AnalysisSource::Connected(models) => Some(models.clone()),
                crate::gateway::AnalysisSource::Static(_) => None,
            });
        self.router = self.router.merge(lens_server::profiles::router(
            self.authentication.clone(),
            crate::task_profiles::ProfilesApi::new(state.clone(), store.clone(), models.clone()),
            defaults,
        ));
        self.profiles_worker =
            models.map(|models| crate::task_profiles::ProfilesWorker::new(state, store, models));
        self
    }

    pub fn with_service(self, state: Arc<State>, url: String, release: String) -> Self {
        let authentication = self.authentication.clone();
        state.service_token_connected_by(move || authentication.settings.connected_service_token());
        {
            let authentication = self.authentication.clone();
            tokio::spawn(async move {
                let mut tick = tokio::time::interval_at(
                    tokio::time::Instant::now() + GATEWAY_RELOAD,
                    GATEWAY_RELOAD,
                );
                loop {
                    tick.tick().await;
                    if authentication.refresh_gateway().await.is_err() {
                        tracing::warn!("Lens could not reload the connected gateway; retrying");
                    }
                }
            });
        }
        let router = self.router.merge(lens_server::service::router(
            self.authentication.clone(),
            LocalService {
                state,
                url,
                release,
                gateway_connected: {
                    let authentication = self.authentication.clone();
                    Box::new(move || authentication.settings.gateway_connected())
                },
            },
        ));
        let router = router.layer(axum::middleware::from_fn_with_state(
            self.authentication.clone(),
            crate::company::analysis_policy,
        ));
        Self { router, ..self }
    }
}

async fn reconnect(models: crate::gateway::Models, wake: crate::wake::Wake) {
    let mut delay = std::time::Duration::ZERO;
    let mut waiting = false;
    loop {
        tokio::time::sleep(delay).await;
        let status = models.gateway();
        if !status.configured || loaded(&status) {
            delay = GATEWAY_RELOAD;
            continue;
        }
        let status = models.refresh().await;
        if loaded(&status) {
            wake.notify();
            if waiting {
                tracing::info!("Lens loaded the gateway models");
            }
            waiting = false;
            delay = GATEWAY_RETRY;
            continue;
        }
        if !waiting {
            let error = status
                .error
                .unwrap_or_else(|| "The gateway returned no usable models".into());
            tracing::warn!(
                error = %error,
                "Lens has no gateway models, so model work waits; retrying until they load"
            );
        }
        waiting = true;
        delay = (delay * 2).clamp(GATEWAY_RETRY, GATEWAY_RETRY_LIMIT);
    }
}

fn loaded(status: &lens_server::models::GatewayStatus) -> bool {
    status.connected && status.analysis_models + status.evaluation_models > 0
}

struct LocalService {
    state: Arc<State>,
    url: String,
    release: String,
    gateway_connected: Box<dyn Fn() -> bool + Send + Sync>,
}

impl lens_server::service::ServiceProvider for LocalService {
    fn connection(&self) -> lens_server::service::ServiceConnection {
        lens_server::service::ServiceConnection {
            url: self.url.clone(),
            connected: true,
            configured: true,
            release: self.release.clone(),
            gateway_connected: self.state.gateway_connected() || (self.gateway_connected)(),
            status: lens_server::service::ServiceStatus {
                storage_ready: self.state.schema_ready.load(Ordering::Acquire),
                credentials_ready: self.state.credentials.ready(),
                release: self.release.clone(),
                protocol_version: crate::wire::PROTOCOL_VERSION,
                public_contract: 1,
            },
        }
    }
}

pub async fn router(
    state: &Arc<State>,
    settings: Settings,
    datasets: DatasetConfig,
    evals: EvalConfig,
) -> Result<(Router, JoinHandle<()>), Error> {
    let application = initialize(state, settings, datasets, TraceConfig::default(), evals).await?;
    let task = application.evals.start();
    Ok((application.router, task))
}

pub async fn initialize(
    state: &Arc<State>,
    settings: Settings,
    datasets: DatasetConfig,
    traces: TraceConfig,
    evals: EvalConfig,
) -> Result<Application, Error> {
    retry_storage_startup(async || state.storage.ensure_schema().await).await?;
    let connection = state.storage.config.storage();
    let store = ClickHouseState::new(state.storage.client.clone(), connection.reader().clone());
    let keeper_path = format!("/lens/{}", connection.database());
    retry_storage_startup(async || store.initialize(&keeper_path).await).await?;
    retry_storage_startup(async || crate::company::initialize(&store).await).await?;
    let authentication = Arc::new(Authentication {
        settings,
        sessions: Sessions(store.clone()),
    });
    retry_storage_startup(async || authentication.refresh_gateway().await).await?;
    let traces_reader = EvalTraces::new(state.storage.client.clone(), connection.reader().clone());
    let optimizations = crate::optimizations::Optimizations::new(state.clone(), store.clone());
    let endpoint_config = std::env::var("LENS_AGENT_ENDPOINTS").unwrap_or_else(|_| "[]".into());
    let policy = lens_server::endpoints::EndpointPolicy::parse(&endpoint_config)
        .map_err(|_| Error::Configuration("Invalid LENS_AGENT_ENDPOINTS configuration"))?;
    let endpoints = lens_server::endpoints::Endpoints::new(EvalStore::new(store.clone()), policy);
    let judge = evals.judge.clone();
    let endpoint_api = endpoints.router(
        authentication.clone(),
        evals.public_url.clone(),
        move |model| judge.supports(model),
    );
    let eval_runtime = EvalRuntime::new(
        EvalStore::new(store.clone()),
        traces_reader.clone(),
        evals.judge.scoped(store.clone()),
        endpoints,
    );
    let (eval_api, eval_cases) = lens_server::evals::split_router_with_traces(
        authentication.clone(),
        store.clone(),
        evals.public_url,
        traces_reader,
    );
    let ingestion = Ingestion(IngestionKeys(store.clone()));
    let credentials = Arc::new(LocalCredentials::new(
        ingestion.clone(),
        state.credentials.clone(),
    ));
    let router =
        lens_server::sessions::router_with_endpoint_registration(authentication.clone(), true)
            .merge(crate::company::router(
                authentication.clone(),
                state.clone(),
            ))
            .merge(crate::trace_deletion::router(
                authentication.clone(),
                state.clone(),
            ))
            .merge(endpoint_api)
            .merge(lens_server::datasets::router(
                authentication.clone(),
                Datasets(store.clone()),
                state.storage.dataset_reader(store),
                datasets,
            ))
            .merge(lens_server::tracing::router(
                authentication.clone(),
                TraceApi(state.clone()),
                traces,
            ))
            .merge(lens_server::feedback::router(
                authentication.clone(),
                crate::FeedbackApi(state.clone()),
            ))
            .merge(eval_api)
            .merge(crate::optimizations::router(
                authentication.clone(),
                optimizations.clone(),
            ));
    let router = router.merge(lens_server::ingestion::router(
        authentication.clone(),
        ingestion,
        credentials.clone(),
    ));
    state.schema_ready.store(true, Ordering::Release);
    Ok(Application {
        router: lens_server::evals::with_contract_cases(router, eval_cases),
        credentials,
        local_worker: None,
        signals_worker: None,
        alert_rules: None,
        signal_alerts: None,
        company_worker: None,
        usage_worker: None,
        profiles_worker: None,
        evals: eval_runtime,
        optimizations,
        authentication,
    })
}
