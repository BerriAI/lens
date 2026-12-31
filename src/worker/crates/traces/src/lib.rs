macro_rules_attribute::attribute_alias! {
    #[apply(wire_type)] =
        #[derive(serde::Serialize, serde::Deserialize)]
        #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))];
    #[apply(response_type)] =
        #[derive(serde::Serialize)]
        #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))];
    #[apply(request_type)] =
        #[derive(serde::Deserialize)]
        #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))];
}

mod error;
mod normalize;
mod otlp;
pub mod query;
mod query_access;
pub mod request;
mod resolve;
pub mod response;
#[cfg(feature = "schema")]
pub mod schema;
mod shared;
mod tenant;
mod ui;
mod view;
pub mod wire;

pub use error::{Error, InvalidCallKey, InvalidQuery, InvalidScope};
pub use normalize::{
    AgentMetadata, AgentType, CallEvidence, CallEvidenceKind, CallKey, Integration, NormalizedSpan,
    ObservationType,
};
pub use otlp::{
    CodexContentState, CodexEventKind, CodexMessageRole, CodexProjection, DecodeLimits,
    DecodedEvent, DecodedLogBatch, DecodedLogRecord, DecodedSpan, LogValue, decode_otlp,
    decode_otlp_log_batch, decode_otlp_log_batch_with_limits, decode_otlp_logs,
    decode_otlp_logs_with_limits, decode_otlp_with_limits,
};
pub use query::ReadQuery;
pub use query_access::QueryScope;
pub use request::LogListRequest;
pub use resolve::{
    LedgerRequest, MatchedRequest, ModelCall, SpendLookup, iso_time, listed_owner, listed_summary,
    model_calls, resolve_trace,
};
pub use response::{OtelLogPage, OtelLogRecord, OtelLogSummary};
pub use shared::{Shared, SharedIdentity};
pub use tenant::Tenant;
pub use ui::{ChatRole, UiContent, UiField, UiMessage, UiToolCall, to_ui_content};
pub use view::{
    AgentNode, ExportedSpan, ExportedSpanDetail, ExportedSpanRecord, ExportedTrace,
    PromptCacheUsage, PullRequestState, RunSource, RunSourceType, Span, SpanDetail, SpanErrorPage,
    SpanEvent, SpanStatus, SpendMatch, Trace, TraceConversationPage, TraceConversationTurn,
    TraceOutcome, TracePage, TracePromptCache, TracePromptConfig, TraceSummary, TraceTaskKind,
    TraceTaskType,
};
