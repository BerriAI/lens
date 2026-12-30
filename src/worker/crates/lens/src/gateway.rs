mod discovery;

use std::{
    sync::{Arc, RwLock},
    time::Duration,
};

use lens_analysis::AnalysisModels;
use lens_decisions::EvaluationModels;
use lens_server::models::{GatewayStatus, ModelCatalog};
use tokio::sync::Mutex;
use url::Url;

use crate::{Error, error::GatewayError};

#[derive(Clone)]
pub struct GatewayConfig {
    pub(crate) base: Url,
    pub(crate) key: String,
}

impl GatewayConfig {
    pub fn new(base: &str, key: String) -> Result<Self, Error> {
        let mut base: Url = base
            .parse()
            .map_err(|_| Error::Configuration("LENS_GATEWAY_API_BASE"))?;
        if !matches!(base.scheme(), "http" | "https")
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
        {
            return Err(Error::Configuration(
                "LENS_GATEWAY_API_BASE must be an HTTP URL without credentials, query or fragment",
            ));
        }
        if key.trim().is_empty() {
            return Err(Error::Configuration("LENS_GATEWAY_API_KEY"));
        }
        let path = base.path().trim_end_matches('/');
        let path = path.strip_suffix("/v1").unwrap_or(path).to_owned();
        base.set_path(&path);
        Ok(Self { base, key })
    }
    pub(crate) fn endpoint(&self, path: &str) -> String {
        format!("{}{path}", self.base.as_str().trim_end_matches('/'))
    }

    pub(crate) fn key(&self) -> &str {
        &self.key
    }
}

struct Snapshot {
    analysis: Arc<AnalysisModels>,
    evaluation: Arc<EvaluationModels>,
    embedding: Arc<Vec<String>>,
    status: GatewayStatus,
}

struct Registry {
    snapshot: RwLock<Arc<Snapshot>>,
    configured: Arc<Snapshot>,
    refresh: Mutex<()>,
    client: reqwest::Client,
    connection: Option<GatewayConfig>,
    connected: RwLock<Option<Connected>>,
    attempted: RwLock<Option<(String, String)>>,
    signing: Option<lens_inference::GatewayBase>,
    analysis: Vec<lens_analysis::Deployment>,
    evaluation: Vec<lens_decisions::Deployment>,
    http: litellm_http::HttpSettings,
}

type Connected = Arc<dyn Fn() -> Option<GatewayConfig> + Send + Sync>;

#[derive(Clone)]
pub struct Models(Arc<Registry>);

impl Models {
    pub(crate) fn optimization_config(
        &self,
    ) -> Option<(GatewayConfig, Option<lens_inference::GatewayBase>)> {
        self.connection()
            .map(|connection| (connection, self.0.signing.clone()))
    }

    pub(crate) fn http(&self) -> &litellm_http::HttpSettings {
        &self.0.http
    }

    pub fn new(
        analysis: Vec<lens_analysis::Deployment>,
        evaluation: Vec<lens_decisions::Deployment>,
        signing: Option<lens_inference::GatewayBase>,
        connection: Option<GatewayConfig>,
    ) -> Result<Self, Error> {
        Self::with_http(
            analysis,
            evaluation,
            signing,
            connection,
            crate::config::http_settings(),
        )
    }

    pub fn with_http(
        analysis: Vec<lens_analysis::Deployment>,
        evaluation: Vec<lens_decisions::Deployment>,
        signing: Option<lens_inference::GatewayBase>,
        connection: Option<GatewayConfig>,
        http: litellm_http::HttpSettings,
    ) -> Result<Self, Error> {
        let (analysis_models, evaluation_models) =
            compile(analysis.clone(), evaluation.clone(), signing.clone(), &http)?;
        if evaluation_models
            .models()
            .iter()
            .any(|alias| analysis_models.models().contains(alias))
        {
            return Err(Error::Configuration(
                "Analysis and evaluation model aliases must be different",
            ));
        }
        let status = GatewayStatus {
            configured: connection.is_some(),
            api_base: connection
                .as_ref()
                .map(|connection| connection.base.to_string().trim_end_matches('/').to_owned()),
            ..Default::default()
        };
        let config = litellm_http::Resolution::from(&http).config;
        let client = reqwest::ClientBuilder::try_from(&config)?
            .user_agent(lens_inference::LENS_AGENT)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(10))
            .build()?;
        let configured = Arc::new(Snapshot {
            analysis: analysis_models,
            evaluation: evaluation_models,
            embedding: Arc::default(),
            status,
        });
        Ok(Self(Arc::new(Registry {
            snapshot: RwLock::new(configured.clone()),
            configured,
            refresh: Mutex::new(()),
            client,
            connection,
            connected: RwLock::new(None),
            attempted: RwLock::new(None),
            signing,
            analysis,
            evaluation,
            http,
        })))
    }

    fn snapshot(&self) -> Arc<Snapshot> {
        let attempted = self
            .0
            .attempted
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if attempted.is_some() && attempted != self.connection().as_ref().map(attempt) {
            return self.0.configured.clone();
        }
        self.0
            .snapshot
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub(crate) fn connection(&self) -> Option<GatewayConfig> {
        self.0.connection.clone().or_else(|| {
            let connected = self
                .0
                .connected
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            connected.and_then(|connected| connected())
        })
    }

    pub fn connected_by(
        self,
        connected: impl Fn() -> Option<GatewayConfig> + Send + Sync + 'static,
    ) -> Self {
        *self
            .0
            .connected
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Arc::new(connected));
        self
    }

    pub(crate) fn client(&self) -> reqwest::Client {
        self.0.client.clone()
    }

    pub fn analysis(&self) -> Arc<AnalysisModels> {
        self.snapshot().analysis.clone()
    }
    pub fn evaluation(&self) -> Arc<EvaluationModels> {
        self.snapshot().evaluation.clone()
    }

    pub fn embedding_models(&self) -> Vec<String> {
        self.snapshot().embedding.as_ref().clone()
    }

    async fn discover(&self, connection: &GatewayConfig) -> Result<Snapshot, GatewayError> {
        let discovered = discovery::fetch(
            &self.0.client,
            connection,
            &self.0.analysis,
            &self.0.evaluation,
        )
        .await?;
        let mut analysis = self.0.analysis.clone();
        let mut evaluation = self.0.evaluation.clone();
        let analysis_count = discovered.analysis.len();
        let evaluation_count = discovered.evaluation.len();
        let embedding = Arc::new(discovered.embedding);
        analysis.extend(discovered.analysis);
        evaluation.extend(discovered.evaluation);
        let (analysis, evaluation) =
            compile(analysis, evaluation, self.0.signing.clone(), &self.0.http)
                .map_err(|_| GatewayError::Models)?;
        let mut status = self.gateway();
        status.connected = true;
        status.analysis_models = analysis_count;
        status.evaluation_models = evaluation_count;
        status.last_refreshed = Some(chrono::Utc::now());
        status.error = (discovered.unavailable > 0).then(|| {
            GatewayError::Metadata {
                count: discovered.unavailable,
            }
            .to_string()
        });
        Ok(Snapshot {
            analysis,
            evaluation,
            embedding,
            status,
        })
    }
}

impl ModelCatalog for Models {
    fn model_groups(&self) -> Vec<lens_contract::activity::AnalysisModelInfo> {
        let snapshot = self.snapshot();
        snapshot
            .analysis
            .model_groups()
            .into_iter()
            .chain(snapshot.evaluation.model_groups())
            .collect()
    }
    fn gateway(&self) -> GatewayStatus {
        let mut status = self.snapshot().status.clone();
        let connection = self.connection();
        let attempted = self
            .0
            .attempted
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if attempted != connection.as_ref().map(attempt) {
            status.connected = false;
            status.analysis_models = 0;
            status.evaluation_models = 0;
            status.error = None;
            status.last_refreshed = None;
        }
        status.configured = connection.is_some();
        status.api_base = connection
            .map(|connection| connection.base.to_string().trim_end_matches('/').to_owned());
        status
    }
    async fn refresh(&self) -> GatewayStatus {
        let Some(connection) = &self.connection() else {
            return self.gateway();
        };
        let _refresh = self.0.refresh.lock().await;
        let snapshot = match self.discover(connection).await {
            Ok(snapshot) => snapshot,
            Err(error) => {
                let previous = self.snapshot();
                let mut status = previous.status.clone();
                status.connected = false;
                status.error = Some(error.to_string());
                Snapshot {
                    analysis: previous.analysis.clone(),
                    evaluation: previous.evaluation.clone(),
                    embedding: previous.embedding.clone(),
                    status,
                }
            }
        };
        *self
            .0
            .snapshot
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Arc::new(snapshot);
        *self
            .0
            .attempted
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(attempt(connection));
        self.gateway()
    }
}

fn attempt(connection: &GatewayConfig) -> (String, String) {
    (connection.base.to_string(), connection.key.clone())
}

fn compile(
    analysis: Vec<lens_analysis::Deployment>,
    evaluation: Vec<lens_decisions::Deployment>,
    signing: Option<lens_inference::GatewayBase>,
    http: &litellm_http::HttpSettings,
) -> Result<(Arc<AnalysisModels>, Arc<EvaluationModels>), Error> {
    let catalog = lens_analysis::bundled_catalog()?;
    let analysis = Arc::new(
        AnalysisModels::with_http(catalog.clone(), analysis, Default::default(), http)?
            .with_gateway(signing.clone()),
    );
    let evaluation = Arc::new(EvaluationModels::with_http(
        catalog,
        evaluation,
        Default::default(),
        http,
    )?);
    Ok((analysis, evaluation))
}

#[derive(Clone)]
pub enum AnalysisSource {
    Static(Arc<AnalysisModels>),
    Connected(Models),
}

impl AnalysisSource {
    pub(crate) fn refreshes(&self) -> bool {
        matches!(self, Self::Connected(models) if models.connection().is_some())
    }

    pub fn get(&self) -> Arc<AnalysisModels> {
        match self {
            Self::Static(models) => models.clone(),
            Self::Connected(models) => models.analysis(),
        }
    }

    pub(crate) fn default_model(&self) -> Option<String> {
        if let Self::Connected(models) = self
            && let Some(deployment) = models.0.analysis.first()
        {
            return Some(deployment.name.clone());
        }
        self.get().models().into_iter().next()
    }
}

impl From<Arc<AnalysisModels>> for AnalysisSource {
    fn from(models: Arc<AnalysisModels>) -> Self {
        Self::Static(models)
    }
}
impl From<Models> for AnalysisSource {
    fn from(models: Models) -> Self {
        Self::Connected(models)
    }
}
