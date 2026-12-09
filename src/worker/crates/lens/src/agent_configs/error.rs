use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use litellm_storage_clickhouse::Error as StorageError;
use serde_json::json;

#[derive(Debug, thiserror::Error)]
pub(super) enum Error {
    #[error("{0}")]
    Invalid(String),
    #[error("A newer version was saved. Reload the draft or compare versions before saving.")]
    StaleVersion,
    #[error("The environment changed. Refresh and review the deployment diff again.")]
    DeploymentConflict,
    #[error("A different user must approve this release.")]
    SelfApproval,
    #[error("You do not have access to this agent configuration")]
    Forbidden,
    #[error("Agent configuration version or label not found")]
    NotFound,
    #[error("Prompt version or label not found in {0}")]
    RuntimeNotFound(String),
    #[error(transparent)]
    Auth(#[from] lens_auth::Error),
    #[error("Agent configuration storage failed")]
    Storage(#[from] StorageError),
    #[error("Agent configuration data is invalid")]
    Data(#[from] serde_json::Error),
    #[error(transparent)]
    Traces(#[from] lens_server::tracing::TraceReadError),
    #[error("Agent findings could not be loaded")]
    Findings(#[from] lens_investigations::RepositoryError),
    #[error("Prompt assistant gateway error: {0}")]
    Gateway(#[source] crate::error::OptimizationError),
    #[error("No system prompt was detected in recent model calls for this agent and team")]
    NoPrompt,
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Invalid(_) => StatusCode::BAD_REQUEST,
            Self::StaleVersion => {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({"code": "stale_version", "detail": self.to_string()})),
                )
                    .into_response();
            }
            Self::DeploymentConflict => StatusCode::CONFLICT,
            Self::Forbidden | Self::SelfApproval => StatusCode::FORBIDDEN,
            Self::NotFound | Self::RuntimeNotFound(_) => StatusCode::NOT_FOUND,
            Self::NoPrompt => StatusCode::NOT_FOUND,
            Self::Auth(_) => StatusCode::UNAUTHORIZED,
            Self::Storage(StorageError::StateConflict) => {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({"detail": "Configuration changed; refresh and try again"})),
                )
                    .into_response();
            }
            Self::Storage(_) | Self::Data(_) => StatusCode::INTERNAL_SERVER_ERROR,
            Self::Traces(_) | Self::Findings(_) => StatusCode::SERVICE_UNAVAILABLE,
            Self::Gateway(_) => StatusCode::BAD_GATEWAY,
        };
        (status, Json(json!({"detail": self.to_string()}))).into_response()
    }
}
