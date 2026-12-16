use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use litellm_traces_cache::ReadError;
use litellm_traces_clickhouse::Error as StoreError;

#[derive(Debug, thiserror::Error)]
pub enum SignalAlertError {
    #[error("{0}")]
    Invalid(&'static str),
    #[error("Only administrators can configure signal alerts")]
    Forbidden,
    #[error("Authentication failed")]
    Authentication(#[from] lens_auth::Error),
    #[error("Alert settings changed. Refresh and try again")]
    Conflict,
    #[error("Alert storage is unavailable")]
    Storage(#[from] litellm_storage_clickhouse::Error),
    #[error("Alert settings could not be read")]
    Json(#[from] serde_json::Error),
    #[error("The saved webhook could not be decrypted. Re-enter it after changing the admin token")]
    Secret,
    #[error("Slack did not confirm delivery. Check the channel and webhook before retrying")]
    Delivery,
}

impl IntoResponse for SignalAlertError {
    fn into_response(self) -> Response {
        let status = match self {
            Self::Invalid(_) => StatusCode::UNPROCESSABLE_ENTITY,
            Self::Forbidden => StatusCode::FORBIDDEN,
            Self::Authentication(_) => StatusCode::UNAUTHORIZED,
            Self::Conflict | Self::Storage(litellm_storage_clickhouse::Error::StateConflict) => {
                StatusCode::CONFLICT
            }
            _ => StatusCode::SERVICE_UNAVAILABLE,
        };
        (status, Json(serde_json::json!({"detail":self.to_string()}))).into_response()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum OptimizationError {
    #[error("{0}")]
    Invalid(&'static str),
    #[error("Optimization not found")]
    NotFound,
    #[error("This credential cannot perform this action")]
    Forbidden,
    #[error("The optimization changed; refresh and try again")]
    Conflict,
    #[error("Optimization storage is unavailable")]
    Storage(#[from] litellm_storage_clickhouse::Error),
    #[error("Optimization data is invalid")]
    Json(#[from] serde_json::Error),
    #[error("Authentication failed")]
    Authentication(#[from] lens_auth::Error),
    #[error("Configure a reachable gateway")]
    Gateway,
    #[error("{0}")]
    GatewayRequest(&'static str),
    #[error("The gateway returned HTTP {}", .0.as_u16())]
    GatewayStatus(reqwest::StatusCode),
    #[error("Trace or dataset evidence is unavailable")]
    Evidence,
}

impl IntoResponse for OptimizationError {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Invalid(_) => StatusCode::UNPROCESSABLE_ENTITY,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Forbidden => StatusCode::FORBIDDEN,
            Self::Authentication(_) => StatusCode::UNAUTHORIZED,
            Self::Conflict | Self::Storage(litellm_storage_clickhouse::Error::StateConflict) => {
                StatusCode::CONFLICT
            }
            _ => StatusCode::SERVICE_UNAVAILABLE,
        };
        (
            status,
            Json(serde_json::json!({"detail": self.to_string()})),
        )
            .into_response()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum GatewayError {
    #[error(
        "Cannot reach the LiteLLM gateway. Check the URL and network connection, then refresh."
    )]
    Connection,
    #[error(
        "The LiteLLM gateway rejected model discovery (HTTP {status}). Check the gateway API key and model access."
    )]
    Rejected { status: u16 },
    #[error(
        "The gateway returned an invalid model catalog. Check that this URL serves LiteLLM /model_group/info."
    )]
    Response,
    #[error("The gateway model catalog could not be loaded. Existing models remain available.")]
    Models,
    #[error(
        "{count} gateway models are unavailable because their model type, pricing or token limits are missing or invalid."
    )]
    Metadata { count: usize },
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    SignalAlert(#[from] SignalAlertError),
    #[error(transparent)]
    Optimization(#[from] OptimizationError),
    #[error(transparent)]
    GitHub(#[from] lens_server::github::GitHubError),
    #[error("Configure an analysis model before using the eval judge scorer")]
    EvalJudgeUnavailable,
    #[error("Eval evidence exceeds the judge model context window")]
    EvalJudgeContext,
    #[error("The eval judge returned an incomplete or invalid response")]
    EvalJudgeResponse,
    #[error("The eval judge could not match the trial to its recorded evidence")]
    EvalJudgeEvidence,
    #[error("The report reached its analysis budget. Raise the budget or narrow the scope.")]
    ReportBudgetExceeded,
    #[error(transparent)]
    Investigation(#[from] lens_investigations::Error),
    #[error(transparent)]
    InvestigationStorage(#[from] lens_investigations::RepositoryError),
    #[error(transparent)]
    Checkpoint(#[from] lens_investigations::CheckpointError),
    #[error(transparent)]
    Inference(#[from] lens_inference::Error),
    #[error(transparent)]
    Analysis(#[from] lens_analysis::Error),
    #[error(transparent)]
    Evaluation(#[from] lens_decisions::Error),
    #[error(transparent)]
    Decision(#[from] lens_signals::DecisionsError),
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error("Lens ingestion credential storage failed")]
    Ingestion(#[from] lens_auth::IngestionError),
    #[error("Lens application state storage failed")]
    StateStorage(#[from] litellm_storage_clickhouse::Error),
    #[error("{schema} response invalid after {attempts} attempts: {detail}")]
    ModelValidation {
        schema: &'static str,
        attempts: usize,
        detail: String,
    },
    #[error(
        "The analysis model refused this request under its content policy.{}",
        reason.as_ref().map(|reason| format!(" Provider reason: {reason}")).unwrap_or_default()
    )]
    ModelRefused { reason: Option<String> },
    #[error(
        "The service rejected a worker request (HTTP {status}): {}", diagnostic.as_deref().unwrap_or("Check worker access, model availability and investigation budget.")
    )]
    Control {
        status: u16,
        retry_after: Option<u64>,
        diagnostic: Option<String>,
    },
    #[error("This worker no longer owns the job")]
    JobOwnershipLost,
    #[error(
        "The worker received an invalid response. Check that the gateway and worker versions match."
    )]
    Json(#[from] serde_json::Error),
    #[error("Trace content ended before its truncated span was complete")]
    EvidenceIncomplete,
    #[error("Trace span disappeared during a content read")]
    EvidenceSpanMissing,
    #[error("Trace content repeated a pagination cursor")]
    EvidenceCursorRepeated,
    #[error("Trace content returned a different execution")]
    EvidenceExecutionChanged,
    #[error("Trace content could not be read. Check Lens storage availability.")]
    EvidenceUnavailable,
    #[error("Python computation cancelled")]
    PythonCancelled,
    #[error("Python exceeded its 60-second elapsed-time limit")]
    PythonTimedOut,
    #[error("Python analysis requires the Linux Lens image with Landlock and seccomp support")]
    PythonUnsupportedPlatform,
    #[error("Python exceeded its scratch directory-depth limit")]
    PythonScratchTooDeep,
    #[error("Python exceeded its scratch storage or file-count limit")]
    PythonScratchTooLarge,
    #[error("Python output exceeded 4 MiB on one stream. Print a smaller result.")]
    PythonOutputTooLarge,
    #[error("Python syscall policy is missing from the worker image")]
    PythonPolicyMissing,
    #[error("Python resource monitoring failed: {0}")]
    PythonMonitorIo(#[source] std::io::Error),
    #[error(
        "The Lens task alone exceeds the model context window. Use a model with more context or shorten the investigation instructions."
    )]
    TaskContext,
    #[error(
        "The compacted task exceeds the model context window. Use a larger-context model or shorter instructions."
    )]
    CompactedContext,
    #[error(
        "The investigation repeated the same tool request without making progress. Start a new investigation or use a different analysis model."
    )]
    ToolNoProgress,
    #[error(
        "Python input exceeds its size limit. Use query for aggregates and select fewer spans."
    )]
    PythonInputTooLarge,
    #[error("Unknown span IDs in Python request")]
    UnknownPythonSpan,
    #[error("Unknown execution IDs in Python request")]
    UnknownPythonExecution,
    #[error("The smallest candidate comparison exceeds model context. Use a larger-context model.")]
    CandidateContext,
    #[error("The analysis conversation exceeds the model context window.")]
    Context(Box<crate::wire::ModelRequest>),
    #[error("invalid Lens configuration: {0}")]
    Configuration(&'static str),
    #[error("credential is invalid or expired")]
    Unauthorized,
    #[error("tracing credentials have not propagated yet")]
    CredentialsPending,
    #[error("Lens is temporarily unavailable")]
    Unavailable,
    #[error("request exceeds the size limit")]
    TooLarge,
    #[error("invalid request")]
    InvalidRequest,
    #[error("Only yes/no signals can be used here")]
    BinarySignalOnly,
    #[error("trace changed; restart pagination")]
    TraceChanged,
    #[error("trace storage failed")]
    Storage(#[from] StoreError),
    #[error("HTTP client configuration failed")]
    Http(#[from] litellm_http::Error),
    #[error("HTTP request failed")]
    Request(#[from] reqwest::Error),
    #[error("service I/O failed")]
    Io(#[from] std::io::Error),
}

impl Error {
    pub(crate) fn storage_temporarily_unavailable(&self) -> bool {
        use litellm_storage_clickhouse::Error as Storage;
        let storage = match self {
            Self::StateStorage(error) | Self::Storage(StoreError::Storage(error)) => Some(error),
            Self::InvestigationStorage(lens_investigations::RepositoryError::Unavailable(
                error,
            ))
            | Self::Authentication(lens_auth::Error::Store(lens_auth::StoreError::Unavailable(
                error,
            )))
            | Self::Ingestion(lens_auth::IngestionError::Store(
                lens_auth::StoreError::Unavailable(error),
            )) => error.downcast_ref::<Storage>(),
            _ => None,
        };
        matches!(
            storage,
            Some(
                Storage::Transport
                    | Storage::MemoryLimit
                    | Storage::SchemaFailed(408 | 429 | 502..=504)
                    | Storage::QueryFailed(408 | 429 | 502..=504)
                    | Storage::StateFailed {
                        status: 408 | 429 | 502..=504,
                        ..
                    }
            )
        )
    }

    pub(crate) fn save_can_be_repeated(&self) -> bool {
        matches!(
            self,
            Self::InvestigationStorage(_)
                | Self::Checkpoint(lens_investigations::CheckpointError::Store(_))
        ) || self.storage_temporarily_unavailable()
    }

    pub fn is_control_failure(&self) -> bool {
        matches!(
            self,
            Self::Control { .. }
                | Self::Request(_)
                | Self::JobOwnershipLost
                | Self::ReportBudgetExceeded
        )
    }
    pub fn retryable(&self) -> bool {
        matches!(
            self,
            Self::Request(_)
                | Self::Control {
                    status: 429 | 500 | 502 | 503 | 504,
                    ..
                }
        )
    }

    pub fn status(&self) -> StatusCode {
        match self {
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::CredentialsPending => StatusCode::TOO_MANY_REQUESTS,
            Self::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::InvalidRequest | Self::BinarySignalOnly => StatusCode::BAD_REQUEST,
            Self::TraceChanged | Self::JobOwnershipLost => StatusCode::CONFLICT,
            Self::Storage(error) => storage_status(error),
            _ => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
}

fn storage_status(error: &StoreError) -> StatusCode {
    use litellm_storage_clickhouse::Error as TransportError;
    match error {
        StoreError::Decode(litellm_traces::Error::TooLarge)
        | StoreError::InsertTooLarge
        | StoreError::Storage(TransportError::InsertTooLarge) => StatusCode::PAYLOAD_TOO_LARGE,
        StoreError::Decode(_)
        | StoreError::InvalidRow
        | StoreError::InvalidQuery
        | StoreError::InvalidParameters
        | StoreError::InvalidScope
        | StoreError::Storage(TransportError::QueryFailed(400 | 404)) => StatusCode::BAD_REQUEST,
        StoreError::Cached(error) => storage_status(error),
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

impl From<ReadError<StoreError>> for Error {
    fn from(error: ReadError<StoreError>) -> Self {
        match error {
            ReadError::InvalidParameters
            | ReadError::InvalidCursor(_)
            | ReadError::AmbiguousTrace => Self::InvalidRequest,
            ReadError::TraceChanged => Self::TraceChanged,
            ReadError::TooLarge => Self::TooLarge,
            ReadError::Store(error) => Self::Storage(StoreError::Cached(error)),
            ReadError::Encode(_) => Self::Unavailable,
        }
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let status = self.status();
        let code = match (&self, status) {
            (Self::JobOwnershipLost, _) => "job_ownership_lost",
            (_, StatusCode::BAD_REQUEST) => "invalid_request",
            (_, StatusCode::CONFLICT) => "trace_changed",
            (_, StatusCode::PAYLOAD_TOO_LARGE) => "too_large",
            (_, StatusCode::UNAUTHORIZED) => "unauthorized",
            (_, StatusCode::TOO_MANY_REQUESTS) => "pending_credentials",
            _ => "unavailable",
        };
        let mut response = (status, Json(serde_json::json!({"code": code}))).into_response();
        if matches!(
            status,
            StatusCode::SERVICE_UNAVAILABLE | StatusCode::TOO_MANY_REQUESTS
        ) {
            response
                .headers_mut()
                .insert("retry-after", http::HeaderValue::from_static("5"));
        }
        response
    }
}

#[derive(Debug, PartialEq, thiserror::Error)]
pub enum EmbedError {
    #[error("the embedding model could not be reached")]
    Connection,
    #[error("the embedding model rejected the request with status {0}")]
    Rejected(u16),
    #[error("the embedding model returned an invalid reply")]
    InvalidReply,
}

#[derive(Debug, PartialEq, thiserror::Error)]
pub enum DiscoveryError {
    #[error("the model is rate limited")]
    RateLimited(Option<u64>),
    #[error("the {0} model call failed")]
    Provider(&'static str),
    #[error("the {0} model returned an unusable reply")]
    InvalidReply(&'static str),
    #[error("too few runs to discover tasks; at least 20 unrecorded runs are needed")]
    TooFewRuns,
    #[error("clustering failed on this sample")]
    Clustering,
    #[error("no recurring kind of work was found in this sample; try a longer range or more runs")]
    NoGroups,
    #[error("the {0} model is not configured on the gateway")]
    Unconfigured(&'static str),
    #[error("discovery did not finish within its time budget")]
    TimedOut,
    #[error("discovery was cancelled or replaced")]
    Cancelled,
    #[error("task discovery state could not be read")]
    StateUnavailable,
    #[error(transparent)]
    Embedding(#[from] EmbedError),
}

#[derive(Debug, thiserror::Error)]
pub enum TraceDeletionError {
    #[error("Sign in to Lens to manage traces")]
    Auth(#[from] lens_auth::Error),
    #[error("Only gateway administrators can delete traces")]
    Forbidden,
    #[error("Select a service or explicitly select all services")]
    Scope,
    #[error("This preview has expired or contains no traces. Preview again.")]
    Expired,
    #[error("Another trace deletion is in progress")]
    Busy,
    #[error("Trace deletion storage is unavailable")]
    Storage(#[from] litellm_storage_clickhouse::Error),
    #[error("Trace deletion data is unavailable")]
    Traces(#[from] litellm_traces_clickhouse::Error),
    #[error("The deletion record could not be read")]
    Record(#[from] serde_json::Error),
}
impl IntoResponse for TraceDeletionError {
    fn into_response(self) -> Response {
        let status = match self {
            Self::Auth(_) => StatusCode::UNAUTHORIZED,
            Self::Forbidden => StatusCode::FORBIDDEN,
            Self::Scope => StatusCode::UNPROCESSABLE_ENTITY,
            Self::Expired => StatusCode::GONE,
            Self::Busy | Self::Storage(litellm_storage_clickhouse::Error::StateConflict) => {
                StatusCode::CONFLICT
            }
            _ => StatusCode::SERVICE_UNAVAILABLE,
        };
        (status, Json(serde_json::json!({"detail":self.to_string()}))).into_response()
    }
}
