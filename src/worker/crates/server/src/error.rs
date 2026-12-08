use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub(crate) enum McpHttpError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    Connection(#[from] lens_auth::McpError),
    #[error(transparent)]
    Store(#[from] lens_auth::StoreError),
    #[error(transparent)]
    Trace(#[from] TraceHttpError),
}

impl IntoResponse for McpHttpError {
    fn into_response(self) -> Response {
        use lens_auth::McpError;
        let detail = self.to_string();
        let status = match self {
            Self::Authentication(error) => return SessionError::from(error).into_response(),
            Self::Trace(error) => return error.into_response(),
            Self::Connection(McpError::Invalid(_)) => StatusCode::BAD_REQUEST,
            Self::Connection(McpError::Exists) => StatusCode::CONFLICT,
            Self::Connection(McpError::Forbidden) => StatusCode::FORBIDDEN,
            Self::Connection(McpError::Unauthorized | McpError::Expired | McpError::Revoked) => {
                StatusCode::UNAUTHORIZED
            }
            Self::Connection(McpError::NotFound) => StatusCode::NOT_FOUND,
            _ => StatusCode::SERVICE_UNAVAILABLE,
        };
        (status, Json(serde_json::json!({"detail":detail}))).into_response()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum GitHubError {
    #[error(
        "The stored GitHub connection could not be opened. Reconnect GitHub or restore the Lens admin credential used when connecting"
    )]
    Credentials,
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error("GitHub connection storage is unavailable")]
    Storage(#[from] litellm_storage_clickhouse::Error),
    #[error("Invalid GitHub App configuration: {0}")]
    Configuration(&'static str),
    #[error("A GitHub App has not been configured for this Lens deployment")]
    NotConfigured,
    #[error("{0}")]
    Invalid(&'static str),
    #[error("You cannot manage this GitHub connection")]
    Forbidden,
    #[error("GitHub authorization expired or was already used. Connect again")]
    Expired,
    #[error("Too many GitHub connection requests. Try again in a minute")]
    RateLimited,
    #[error("GitHub rejected the request (HTTP {status})")]
    Upstream { status: u16 },
    #[error("GitHub could not be reached. Try connecting again")]
    Transport(#[source] reqwest::Error),
    #[error("GitHub returned an invalid response")]
    Decode(#[source] reqwest::Error),
    #[error("The GitHub App could not authenticate. Check its private key")]
    Signing(#[source] jsonwebtoken::errors::Error),
}

impl IntoResponse for GitHubError {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Authentication(_) => {
                let Self::Authentication(error) = self else {
                    unreachable!()
                };
                return SessionError::from(error).into_response();
            }
            Self::Invalid(_) => StatusCode::BAD_REQUEST,
            Self::Forbidden => StatusCode::FORBIDDEN,
            Self::Expired => StatusCode::GONE,
            Self::RateLimited => StatusCode::TOO_MANY_REQUESTS,
            Self::Storage(litellm_storage_clickhouse::Error::StateConflict) => StatusCode::CONFLICT,
            Self::Upstream { .. } | Self::Transport(_) | Self::Decode(_) => StatusCode::BAD_GATEWAY,
            _ => StatusCode::SERVICE_UNAVAILABLE,
        };
        (status, Json(serde_json::json!({"detail":self.to_string()}))).into_response()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum TraceReadError {
    #[error("{0}")]
    InvalidRequest(String),
    #[error("Trace changed while paging; refresh the trace to continue")]
    Changed,
    #[error("Trace is too large for this view. Use a filtered trace query.")]
    TooLarge,
    #[error("ClickHouse reached its memory limit while reading traces. Try again shortly.")]
    MemoryLimit,
    #[error("Traces are temporarily unavailable. Please try again.")]
    Unavailable,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum McpToolError {
    #[error("This credential cannot read Lens analysis data")]
    Forbidden,
    #[error(transparent)]
    Analysis(#[from] McpAnalysisError),
    #[error("Unknown tool {0}")]
    UnknownTool(String),
    #[error("Invalid arguments: {0}")]
    Arguments(#[from] serde_json::Error),
    #[error("{argument} must be between 1 and {max}")]
    OutOfRange { argument: &'static str, max: usize },
    #[error(transparent)]
    Read(#[from] TraceReadError),
    #[error("{resource} not found")]
    Missing { resource: &'static str },
}

#[derive(Debug, thiserror::Error)]
pub enum McpAnalysisError {
    #[error("{0} not found")]
    NotFound(&'static str),
    #[error("Lens analysis data is temporarily unavailable")]
    Unavailable,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum TraceHttpError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    Validation(#[from] DatasetError),
    #[error("{0}")]
    Forbidden(&'static str),
    #[error("Trace {0} not found")]
    MissingTrace(String),
    #[error("Log record {0} not found")]
    MissingLog(String),
    #[error("Span {0} not found")]
    MissingSpan(String),
    #[error("Span diagnostic not found or no longer available")]
    MissingDiagnostic,
    #[error("{source}")]
    Read {
        source: TraceReadError,
        retry_after_seconds: i64,
    },
    #[error("{0}")]
    Query(TraceReadError),
    #[error("Trace query help is temporarily unavailable")]
    Help,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum IngestionHttpError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    Validation(#[from] DatasetError),
    #[error(transparent)]
    Ingestion(#[from] lens_auth::IngestionError),
}

impl IntoResponse for IngestionHttpError {
    fn into_response(self) -> Response {
        use lens_auth::IngestionError;
        let error = match self {
            Self::Authentication(error) => return SessionError::from(error).into_response(),
            Self::Validation(error) => return error.into_response(),
            Self::Ingestion(error) => error,
        };
        let status = match &error {
            IngestionError::Forbidden(_) => StatusCode::FORBIDDEN,
            IngestionError::InvalidExpiry | IngestionError::InvalidLength { .. } => {
                StatusCode::UNPROCESSABLE_ENTITY
            }
            IngestionError::AlreadyExists | IngestionError::KeyLimit => StatusCode::CONFLICT,
            IngestionError::Store(lens_auth::StoreError::Conflict) => StatusCode::CONFLICT,
            IngestionError::CatalogLimit | IngestionError::Random(_) | IngestionError::Store(_) => {
                StatusCode::SERVICE_UNAVAILABLE
            }
        };
        (
            status,
            Json(serde_json::json!({"detail":error.to_string()})),
        )
            .into_response()
    }
}

impl IntoResponse for TraceHttpError {
    fn into_response(self) -> Response {
        use serde_json::json;
        let (status, detail) = match self {
            Self::Authentication(error) => return SessionError::from(error).into_response(),
            Self::Validation(error) => return error.into_response(),
            error @ Self::Forbidden(_) => (StatusCode::FORBIDDEN, error.to_string()),
            error @ (Self::MissingTrace(_)
            | Self::MissingLog(_)
            | Self::MissingSpan(_)
            | Self::MissingDiagnostic) => (StatusCode::NOT_FOUND, error.to_string()),
            Self::Read {
                source,
                retry_after_seconds,
            } => {
                let (status, code) = match source {
                    TraceReadError::InvalidRequest(_) => {
                        (StatusCode::BAD_REQUEST, "invalid_request")
                    }
                    TraceReadError::Changed => (StatusCode::CONFLICT, "trace_changed"),
                    TraceReadError::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "too_large"),
                    TraceReadError::MemoryLimit => {
                        (StatusCode::SERVICE_UNAVAILABLE, "storage_memory_limit")
                    }
                    TraceReadError::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
                };
                let mut response = (
                    status,
                    Json(json!({"detail":{"code":code,"message":source.to_string()}})),
                )
                    .into_response();
                if status == StatusCode::SERVICE_UNAVAILABLE
                    && let Ok(header) = retry_after_seconds.to_string().parse()
                {
                    response
                        .headers_mut()
                        .insert(axum::http::header::RETRY_AFTER, header);
                }
                return response;
            }
            Self::Query(TraceReadError::InvalidRequest(message)) => {
                (StatusCode::BAD_REQUEST, message)
            }
            Self::Query(_) => (
                StatusCode::SERVICE_UNAVAILABLE,
                "Trace SQL query failed or exceeded reader limits".to_owned(),
            ),
            Self::Help => (StatusCode::SERVICE_UNAVAILABLE, self.to_string()),
        };
        (status, Json(json!({"detail":detail}))).into_response()
    }
}

#[derive(Debug)]
pub struct ValidationError {
    pub(crate) value: serde_json::Value,
    pub(crate) input: Option<Box<serde_json::value::RawValue>>,
}

impl From<serde_json::Value> for ValidationError {
    fn from(value: serde_json::Value) -> Self {
        Self { value, input: None }
    }
}

impl Serialize for ValidationError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::{Error, SerializeMap};
        let fields = self
            .value
            .as_object()
            .ok_or_else(|| S::Error::custom("validation error must be an object"))?;
        let mut map = serializer.serialize_map(Some(fields.len()))?;
        for (key, value) in fields {
            if key == "input"
                && let Some(input) = &self.input
            {
                map.serialize_entry(key, input)?;
            } else {
                map.serialize_entry(key, value)?;
            }
        }
        map.end()
    }
}

#[cfg(test)]
impl std::ops::Deref for ValidationError {
    type Target = serde_json::Value;

    fn deref(&self) -> &Self::Target {
        &self.value
    }
}

#[cfg(test)]
impl PartialEq<serde_json::Value> for ValidationError {
    fn eq(&self, other: &serde_json::Value) -> bool {
        &self.value == other
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("Invalid request: {0}")]
    InvalidRequest(&'static str),
    #[error("Not Found")]
    NotFound,
    #[error("Not authenticated")]
    Unauthorized,
    #[error("Internal Server Error")]
    Internal(#[source] Box<dyn std::error::Error + Send + Sync>),
}

#[derive(Debug, thiserror::Error)]
pub enum SessionError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error("invalid session request")]
    Validation(Vec<serde_json::Value>),
    #[error("session could not be generated")]
    Entropy(#[source] rand::Error),
}

#[derive(Debug, thiserror::Error)]
pub enum DatasetError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    Storage(#[from] lens_datasets::StoreError),
    #[error("invalid dataset request")]
    Validation(Vec<ValidationError>),
    #[error("Lens requires proxy administrator access")]
    ForbiddenRead,
    #[error("Only proxy admins can configure or run Lens")]
    ForbiddenWrite,
    #[error("Dataset not found")]
    NotFound,
    #[error("Dataset already exists")]
    AlreadyExists,
    #[error("Dataset changed, reload")]
    Changed,
    #[error(transparent)]
    Revision(#[from] lens_datasets::RevisionProblem),
    #[error("{source}")]
    Read {
        source: lens_datasets::ReadError,
        retry_after_seconds: i64,
    },
    #[error("Lens is temporarily unavailable")]
    Decode(#[source] serde_json::Error),
}

impl IntoResponse for DatasetError {
    fn into_response(self) -> Response {
        use lens_datasets::{ReadError, StoreError};
        let (status, detail) = match self {
            Self::Authentication(error) => return SessionError::from(error).into_response(),
            Self::Storage(error) => (
                match error {
                    StoreError::Conflict => StatusCode::CONFLICT,
                    StoreError::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
                },
                serde_json::json!(error.to_string()),
            ),
            Self::Validation(errors) => {
                #[derive(Serialize)]
                struct ValidationBody {
                    detail: Vec<ValidationError>,
                }
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(ValidationBody { detail: errors }),
                )
                    .into_response();
            }
            Self::Read {
                source: error,
                retry_after_seconds,
            } => {
                let (status, code) = match error {
                    ReadError::LensNotFound => {
                        return (
                            StatusCode::NOT_FOUND,
                            Json(serde_json::json!({"detail": error.to_string()})),
                        )
                            .into_response();
                    }
                    ReadError::TraceChanged(_) => (StatusCode::CONFLICT, "trace_changed"),
                    ReadError::InvalidRequest(_) => (StatusCode::BAD_REQUEST, "invalid_request"),
                    ReadError::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "too_large"),
                    ReadError::Unavailable(_) => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
                    ReadError::Storage(error) => return Self::Storage(error).into_response(),
                };
                let mut response = (
                    status,
                    Json(
                        serde_json::json!({"detail": {"code": code, "message": error.to_string()}}),
                    ),
                )
                    .into_response();
                if matches!(error, ReadError::Unavailable(_))
                    && let Ok(value) = retry_after_seconds.to_string().parse()
                {
                    response
                        .headers_mut()
                        .insert(axum::http::header::RETRY_AFTER, value);
                }
                return response;
            }
            error @ (Self::ForbiddenRead | Self::ForbiddenWrite) => {
                (StatusCode::FORBIDDEN, serde_json::json!(error.to_string()))
            }
            error @ Self::NotFound => (StatusCode::NOT_FOUND, serde_json::json!(error.to_string())),
            error @ (Self::AlreadyExists | Self::Changed) => {
                (StatusCode::CONFLICT, serde_json::json!(error.to_string()))
            }
            error @ Self::Revision(_) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                serde_json::json!(error.to_string()),
            ),
            error @ Self::Decode(_) => (
                StatusCode::SERVICE_UNAVAILABLE,
                serde_json::json!(error.to_string()),
            ),
        };
        (status, Json(serde_json::json!({"detail": detail}))).into_response()
    }
}

pub fn storage_memory_response(detail: &'static str) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(serde_json::json!({"detail": detail, "code": "storage_memory_limit"})),
    )
        .into_response()
}

impl IntoResponse for SessionError {
    fn into_response(self) -> Response {
        use lens_auth::{Error, StoreError};
        let (status, detail) = match self {
            Self::Validation(errors) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                serde_json::Value::Array(errors),
            ),
            Self::Entropy(_) => (
                StatusCode::SERVICE_UNAVAILABLE,
                serde_json::Value::from("Lens is temporarily unavailable"),
            ),
            Self::Authentication(Error::Store(store))
                if litellm_storage_clickhouse::sessions::memory_limited(&store) =>
            {
                return storage_memory_response("Lens storage is unavailable");
            }
            Self::Authentication(error) => {
                let status = match &error {
                    Error::Unauthorized(_) => StatusCode::UNAUTHORIZED,
                    Error::OriginMismatch => StatusCode::FORBIDDEN,
                    Error::Store(StoreError::Conflict) | Error::GatewayLocked => {
                        StatusCode::CONFLICT
                    }
                    Error::InvalidGateway => StatusCode::UNPROCESSABLE_ENTITY,
                    Error::Store(StoreError::Unavailable(_)) | Error::Configuration(_) => {
                        StatusCode::SERVICE_UNAVAILABLE
                    }
                };
                (status, serde_json::Value::from(error.to_string()))
            }
        };
        (status, Json(serde_json::json!({"detail": detail}))).into_response()
    }
}

#[derive(Serialize)]
struct ErrorBody {
    detail: String,
    code: &'static str,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, code) = match &self {
            Self::NotFound => (StatusCode::NOT_FOUND, "not_found"),
            Self::InvalidRequest(_) => (StatusCode::UNPROCESSABLE_ENTITY, "invalid_request"),
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized"),
            Self::Internal(_) => (StatusCode::INTERNAL_SERVER_ERROR, "internal_error"),
        };
        (
            status,
            Json(ErrorBody {
                detail: self.to_string(),
                code,
            }),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use axum::{body::to_bytes, http::StatusCode, response::IntoResponse};
    use lens_investigations::RepositoryError;
    use rstest::rstest;

    use super::{ApiError, InvestigationError};

    #[rstest]
    #[case::not_found(
        ApiError::NotFound,
        StatusCode::NOT_FOUND,
        r#"{"detail":"Not Found","code":"not_found"}"#
    )]
    #[case::unauthorized(
        ApiError::Unauthorized,
        StatusCode::UNAUTHORIZED,
        r#"{"detail":"Not authenticated","code":"unauthorized"}"#
    )]
    #[case::internal(
        ApiError::Internal(Box::new(std::io::Error::other("private source detail"))),
        StatusCode::INTERNAL_SERVER_ERROR,
        r#"{"detail":"Internal Server Error","code":"internal_error"}"#
    )]
    #[tokio::test]
    async fn api_errors_return_generic_json(
        #[case] error: ApiError,
        #[case] expected_status: StatusCode,
        #[case] expected_body: &str,
    ) {
        let response = error.into_response();
        let status = response.status();
        let body = to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("error response body is readable");

        assert_eq!(status, expected_status);
        assert_eq!(body.as_ref(), expected_body.as_bytes());
    }

    #[rstest]
    #[case::conflict(RepositoryError::Conflict, StatusCode::CONFLICT)]
    #[case::unconfirmed(RepositoryError::WriteUnconfirmed, StatusCode::CONFLICT)]
    #[case::unavailable(
        RepositoryError::Unavailable(Box::new(std::io::Error::other("private detail"))),
        StatusCode::SERVICE_UNAVAILABLE
    )]
    #[tokio::test]
    async fn investigation_storage_errors_preserve_retry_and_diagnostic_semantics(
        #[case] error: RepositoryError,
        #[case] status: StatusCode,
    ) {
        let message = error.to_string();
        let response = InvestigationError::from(error).into_response();
        assert_eq!(response.status(), status);
        assert!(!response.headers().contains_key("retry-after"));
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({"detail": message})
        );
    }
}

#[cfg(test)]
mod session_tests {
    use super::SessionError;
    use axum::{body::to_bytes, response::IntoResponse};
    use lens_auth::{Error, StoreError};
    use rstest::rstest;
    use serde_json::{Value, json};

    #[rstest]
    #[tokio::test]
    async fn a_session_lookup_can_report_storage_pressure() {
        let source = litellm_storage_clickhouse::Error::MemoryLimit;
        let error = Error::Store(StoreError::Unavailable(Box::new(source)));
        let response = SessionError::from(error).into_response();
        assert_eq!(response.status(), 503);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"detail": "Lens storage is unavailable", "code": "storage_memory_limit"})
        );
    }

    #[rstest]
    #[case::unauthorized(Error::Unauthorized("Sign in to Lens"), 401, "Sign in to Lens")]
    #[case::origin(
        Error::OriginMismatch,
        403,
        "Lens session requests must come from the Lens origin"
    )]
    #[case::conflict(
        Error::Store(StoreError::Conflict),
        409,
        "Lens state changed; retry the operation"
    )]
    #[case::storage(
        Error::Store(StoreError::Unavailable(Box::new(std::io::Error::other(
            "private database detail"
        )))),
        503,
        "Lens storage is unavailable"
    )]
    #[tokio::test]
    async fn authentication_errors_preserve_python_shape(
        #[case] error: Error,
        #[case] status: u16,
        #[case] message: &str,
    ) {
        let response = SessionError::from(error).into_response();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()["content-type"], "application/json");
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({"detail":message})
        );
    }
}

#[derive(Debug, thiserror::Error)]
pub enum InvestigationAccessError {
    #[error("Choose a model configured on this LiteLLM instance")]
    ModelUnavailable,
    #[error("This key does not have access to the analysis model")]
    ModelForbidden,
    #[error(
        "No worker can use this analysis model. Choose a model available to the worker's virtual key, or update its model access and pricing."
    )]
    WorkerUnavailable,
    #[error("{reason}")]
    Rejected { status: StatusCode, reason: String },
    #[error("Lens is temporarily unavailable")]
    Unavailable(#[source] Box<dyn std::error::Error + Send + Sync>),
}

impl InvestigationAccessError {
    fn status(&self) -> StatusCode {
        match self {
            Self::ModelUnavailable | Self::WorkerUnavailable => StatusCode::BAD_REQUEST,
            Self::ModelForbidden => StatusCode::FORBIDDEN,
            Self::Rejected { status, .. } => *status,
            Self::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum InvestigationError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    Storage(#[from] lens_investigations::RepositoryError),
    #[error(transparent)]
    Request(#[from] DatasetError),
    #[error(transparent)]
    Access(#[from] InvestigationAccessError),
    #[error(transparent)]
    Domain(#[from] lens_investigations::Error),
    #[error("Lens requires proxy administrator access")]
    ForbiddenRead,
    #[error("Only proxy admins can configure or run Lens")]
    ForbiddenWrite,
    #[error("Lens not found")]
    NotFound,
    #[error("Investigation not found")]
    RunNotFound,
    #[error("Lens changed concurrently; retry the operation")]
    Changed,
    #[error("Choose execution IDs returned by the activity preview")]
    InvalidSelection,
}

impl IntoResponse for InvestigationError {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Authentication(_) | Self::Request(_) => {
                return match self {
                    Self::Authentication(error) => SessionError::from(error).into_response(),
                    Self::Request(error) => error.into_response(),
                    _ => unreachable!(),
                };
            }
            Self::Storage(
                lens_investigations::RepositoryError::Conflict
                | lens_investigations::RepositoryError::WriteUnconfirmed,
            )
            | Self::Changed => StatusCode::CONFLICT,
            Self::Storage(lens_investigations::RepositoryError::Unavailable(_)) => {
                StatusCode::SERVICE_UNAVAILABLE
            }
            Self::Access(error) => error.status(),
            Self::Domain(_) | Self::InvalidSelection => StatusCode::UNPROCESSABLE_ENTITY,
            Self::ForbiddenRead | Self::ForbiddenWrite => StatusCode::FORBIDDEN,
            Self::NotFound | Self::RunNotFound => StatusCode::NOT_FOUND,
        };
        (status, Json(serde_json::json!({"detail":self.to_string()}))).into_response()
    }
}

#[derive(Debug, thiserror::Error)]
#[error("Lens feedback is temporarily unavailable")]
pub struct FeedbackStoreError(#[source] pub Box<dyn std::error::Error + Send + Sync>);

#[derive(Debug, thiserror::Error)]
pub enum FeedbackError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    Request(#[from] DatasetError),
    #[error(transparent)]
    Storage(#[from] FeedbackStoreError),
    #[error("Lens requires proxy administrator access")]
    ForbiddenRead,
    #[error("Admin viewers cannot write feedback")]
    ForbiddenViewer,
    #[error("Feedback requires a team or API key")]
    ScopeRequired,
    #[error("Name the user who left this feedback")]
    AuthorRequired,
    #[error("Trace not found")]
    TraceNotFound,
    #[error("No feedback from this user on this trace")]
    FeedbackNotFound,
}

impl IntoResponse for FeedbackError {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Authentication(_) | Self::Request(_) => {
                return match self {
                    Self::Authentication(error) => SessionError::from(error).into_response(),
                    Self::Request(error) => error.into_response(),
                    _ => unreachable!(),
                };
            }
            Self::Storage(_) => StatusCode::SERVICE_UNAVAILABLE,
            Self::ForbiddenRead | Self::ForbiddenViewer | Self::ScopeRequired => {
                StatusCode::FORBIDDEN
            }
            Self::AuthorRequired => StatusCode::UNPROCESSABLE_ENTITY,
            Self::TraceNotFound | Self::FeedbackNotFound => StatusCode::NOT_FOUND,
        };
        (status, Json(serde_json::json!({"detail":self.to_string()}))).into_response()
    }
}
#[derive(Debug, thiserror::Error)]
pub enum ActivityReadError {
    #[error("Lens activity is temporarily unavailable")]
    Unavailable(#[source] Box<dyn std::error::Error + Send + Sync>),
    #[error("{0}")]
    Rejected(String),
}

#[derive(Debug, thiserror::Error)]
pub enum ActivityError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    Request(#[from] DatasetError),
    #[error(transparent)]
    Investigation(#[from] InvestigationError),
    #[error(transparent)]
    Storage(#[from] ActivityReadError),
    #[error("Preview window exceeds the supported calendar range")]
    Window,
    #[error("Execution not found")]
    ExecutionNotFound,
    #[error("Agent tracing is not enabled. Configure the Lens service and LITELLM_LENS_URL.")]
    TracingDisabled,
    #[error("Internal Server Error")]
    Transport,
}

impl IntoResponse for ActivityError {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Authentication(_) | Self::Request(_) | Self::Investigation(_) => {
                return match self {
                    Self::Authentication(error) => SessionError::from(error).into_response(),
                    Self::Request(error) => error.into_response(),
                    Self::Investigation(error) => error.into_response(),
                    _ => unreachable!(),
                };
            }
            Self::Transport => {
                return (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
                    .into_response();
            }
            Self::Storage(ActivityReadError::Unavailable(_)) => StatusCode::SERVICE_UNAVAILABLE,
            Self::Storage(ActivityReadError::Rejected(_)) => StatusCode::BAD_REQUEST,
            Self::Window => StatusCode::UNPROCESSABLE_ENTITY,
            Self::ExecutionNotFound => StatusCode::NOT_FOUND,
            Self::TracingDisabled => StatusCode::NOT_IMPLEMENTED,
        };
        (status, Json(serde_json::json!({"detail":self.to_string()}))).into_response()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SignalError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    Request(#[from] DatasetError),
    #[error(transparent)]
    Investigation(#[from] InvestigationError),
    #[error(transparent)]
    Storage(#[from] lens_signals::RepositoryError),
    #[error("Lens signal storage is unavailable")]
    Invalid(#[from] lens_signals::Error),
    #[error("Choose a System 1 model (evaluation mode) configured on this proxy")]
    Model,
}

impl IntoResponse for SignalError {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Authentication(_) | Self::Request(_) | Self::Investigation(_) => {
                return match self {
                    Self::Authentication(error) => SessionError::from(error).into_response(),
                    Self::Request(error) => error.into_response(),
                    Self::Investigation(error) => error.into_response(),
                    _ => unreachable!(),
                };
            }
            Self::Storage(_) | Self::Invalid(_) => StatusCode::SERVICE_UNAVAILABLE,
            Self::Model => StatusCode::BAD_REQUEST,
        };
        (status, Json(serde_json::json!({"detail":self.to_string()}))).into_response()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum EvalApiError {
    #[error("Endpoint registration and execution require proxy administrator access")]
    EndpointForbidden,
    #[error("The endpoint changed during registration. Reopen the form and retry")]
    EndpointChanged,
    #[error("The endpoint sample failed: {0}")]
    SampleFailed(String),
    #[error("Unsupported Lens contract version; send X-Lens-Contract: 1 or 2")]
    ContractVersion,
    #[error("Dataset not found")]
    DatasetNotFound,
    #[error("Dataset revision not found")]
    RevisionNotFound,
    #[error("Case does not belong to this run")]
    UnknownCase,
    #[error("Not authenticated for an eval team")]
    Unauthorized,
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error(transparent)]
    EvalStore(#[from] litellm_storage_clickhouse::EvalError),
    #[error(transparent)]
    Storage(#[from] litellm_storage_clickhouse::Error),
    #[error(transparent)]
    Request(#[from] ApiError),
    #[error("Invalid dataset state")]
    Dataset(#[from] serde_json::Error),
}

impl IntoResponse for EvalApiError {
    fn into_response(self) -> Response {
        use lens_contract::eval::{ApiError as Body, ApiErrorCode};
        use litellm_storage_clickhouse::EvalError;
        let detail = self.to_string();
        let (status, code) = match self {
            Self::EndpointForbidden => (StatusCode::FORBIDDEN, ApiErrorCode::Unauthorized),
            Self::EndpointChanged => {
                return (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({"detail":detail, "code":"endpoint_changed"})),
                )
                    .into_response();
            }
            Self::SampleFailed(_) => {
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(serde_json::json!({"detail":detail, "code":"sample_failed"})),
                )
                    .into_response();
            }
            Self::ContractVersion => (StatusCode::CONFLICT, ApiErrorCode::ContractVersion),
            Self::DatasetNotFound => (StatusCode::NOT_FOUND, ApiErrorCode::DatasetNotFound),
            Self::RevisionNotFound => (StatusCode::NOT_FOUND, ApiErrorCode::RevisionNotFound),
            Self::UnknownCase | Self::EvalStore(EvalError::UnknownCase) => {
                (StatusCode::NOT_FOUND, ApiErrorCode::UnknownCase)
            }
            Self::Unauthorized | Self::Authentication(lens_auth::Error::Unauthorized(_)) => {
                (StatusCode::UNAUTHORIZED, ApiErrorCode::Unauthorized)
            }
            Self::Authentication(lens_auth::Error::OriginMismatch) => {
                (StatusCode::FORBIDDEN, ApiErrorCode::Unauthorized)
            }
            Self::EvalStore(EvalError::RunNotFound) => {
                (StatusCode::NOT_FOUND, ApiErrorCode::RunNotFound)
            }
            Self::EvalStore(EvalError::EvalNotFound) => {
                (StatusCode::NOT_FOUND, ApiErrorCode::EvalNotFound)
            }
            Self::EvalStore(EvalError::RunClosed) => {
                (StatusCode::CONFLICT, ApiErrorCode::RunClosed)
            }
            Self::EvalStore(EvalError::RunCancelled) => {
                (StatusCode::CONFLICT, ApiErrorCode::RunCancelled)
            }
            Self::EvalStore(EvalError::InvalidTrial) => {
                return ApiError::InvalidRequest("trial is outside the run's trial range")
                    .into_response();
            }
            Self::EvalStore(EvalError::InvalidRequest(message)) => {
                return ApiError::InvalidRequest(message).into_response();
            }
            Self::EvalStore(EvalError::IdempotencyConflict) => {
                return ApiError::InvalidRequest("idempotency key belongs to a different request")
                    .into_response();
            }
            Self::Request(error) => return error.into_response(),
            error => return ApiError::Internal(Box::new(error)).into_response(),
        };
        (status, Json(Body { detail, code })).into_response()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum EvalCloserError {
    #[error(transparent)]
    Storage(#[from] litellm_storage_clickhouse::EvalError),
    #[error("Eval trace lookup failed")]
    Traces(#[source] Box<dyn std::error::Error + Send + Sync>),
    #[error("Eval trace lookup is temporarily unavailable")]
    TransientTraces(#[source] Box<dyn std::error::Error + Send + Sync>),
    #[error("Eval scoring failed")]
    Scoring(#[source] Box<dyn std::error::Error + Send + Sync>),
    #[error("Stored eval run is incomplete")]
    InvalidRun,
}

#[derive(Debug, PartialEq, thiserror::Error)]
pub enum ProfileStoreError {
    #[error("Profile data is temporarily unavailable")]
    Unavailable,
    #[error("Task discovery changed since it was loaded; reload and try again")]
    Conflict,
}

#[derive(Debug, thiserror::Error)]
pub enum ProfileHttpError {
    #[error(transparent)]
    Authentication(#[from] lens_auth::Error),
    #[error("{0}")]
    Forbidden(&'static str),
    #[error("{0}")]
    Invalid(&'static str),
    #[error("Profile not found in this agent and time range")]
    NotFound,
    #[error(transparent)]
    Store(#[from] ProfileStoreError),
}

impl IntoResponse for ProfileHttpError {
    fn into_response(self) -> Response {
        use serde_json::json;
        let detail = self.to_string();
        let status = match self {
            Self::Authentication(error) => return SessionError::from(error).into_response(),
            Self::Forbidden(_) => StatusCode::FORBIDDEN,
            Self::Invalid(_) => StatusCode::BAD_REQUEST,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Store(ProfileStoreError::Conflict) => StatusCode::CONFLICT,
            Self::Store(ProfileStoreError::Unavailable) => StatusCode::SERVICE_UNAVAILABLE,
        };
        (status, Json(json!({"detail": detail}))).into_response()
    }
}
