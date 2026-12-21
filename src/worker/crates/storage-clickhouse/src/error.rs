#[derive(Clone, Debug, thiserror::Error)]
pub enum EvalError {
    #[error(transparent)]
    Storage(#[from] Error),
    #[error("eval run was not found")]
    RunNotFound,
    #[error("eval was not found")]
    EvalNotFound,
    #[error("eval run is closed")]
    RunClosed,
    #[error("eval run was cancelled")]
    RunCancelled,
    #[error("case does not belong to this eval run")]
    UnknownCase,
    #[error("trial index is outside this eval run's trial range")]
    InvalidTrial,
    #[error("invalid eval request: {0}")]
    InvalidRequest(&'static str),
    #[error("idempotency key is already used by a different eval request")]
    IdempotencyConflict,
    #[error("eval scoring lease expired or was replaced")]
    LeaseLost,
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum Error {
    #[error("invalid ClickHouse insert row")]
    InvalidRow,
    #[error("{0} must be a positive integer")]
    InvalidLimit(&'static str),
    #[error("invalid ClickHouse insert table")]
    InvalidTable,
    #[error("invalid ClickHouse HTTP URL")]
    InvalidUrl,
    #[error("database must be a nonempty SQL identifier and retention must be positive")]
    InvalidSchema,
    #[error(
        "Lens requires a dedicated Replicated database with one shard, the configured replica count, and replicated tables"
    )]
    InvalidReplication,
    #[error("SQL query must not be empty")]
    EmptySql,
    #[error("invalid ClickHouse query parameters")]
    InvalidParameters,
    #[error("unknown ClickHouse read query")]
    InvalidQuery,
    #[error("ClickHouse query failed with HTTP status {0}")]
    QueryFailed(u16),
    #[error("ClickHouse reached its memory limit")]
    MemoryLimit,
    #[error("ClickHouse insert failed with HTTP status {0}")]
    InsertFailed(u16),
    #[error("ClickHouse insert exceeds the encoded size limit")]
    InsertTooLarge,
    #[error("ClickHouse schema setup failed with HTTP status {0}")]
    SchemaFailed(u16),
    #[error("ClickHouse query exceeded the response size limit")]
    ResponseTooLarge,
    #[error("ClickHouse returned an invalid or failed JSON query response")]
    InvalidResponse,
    #[error("ClickHouse query transport failed")]
    Transport,
    #[error("ClickHouse mutation failed: {0}")]
    MutationFailed(String),
    #[error("state changed before publication")]
    StateConflict,
    #[error("state head already exists")]
    StateExists,
    #[error("invalid state commit")]
    InvalidState,
    #[error("state payload is not available")]
    StateUnavailable,
    #[error("ClickHouse state command failed with HTTP status {status} and code {code:?}")]
    StateFailed { status: u16, code: Option<u32> },
}
