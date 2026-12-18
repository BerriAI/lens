//! Trace read responses, as the LiteLLM UI consumes them.

use std::collections::BTreeMap;

use crate::ui::UiContent;

#[macro_rules_attribute::apply(crate::wire_type)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum SpanStatus {
    #[serde(alias = "STATUS_CODE_OK")]
    Ok,
    #[serde(alias = "STATUS_CODE_ERROR")]
    Error,
    #[serde(other)]
    Unset,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Debug, PartialEq)]
pub struct Span {
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: crate::ObservationType,
    pub agent: String,
    pub framework: String,
    pub start_offset_ms: f64,
    pub duration_ms: f64,
    pub status: SpanStatus,
    pub error: Option<String>,
    pub error_truncated: bool,
    pub input_preview: String,
    pub model: Option<String>,
    pub input_tokens: u32,
    pub output_tokens: u32,
    pub litellm_request_id: Option<String>,
    pub spend: Option<f64>,
    pub spend_log_request_id: Option<String>,
    pub spend_match: Option<SpendMatch>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum SpendMatch {
    Matched,
    NoCallId,
    NoSpendLog,
    Ambiguous,
    IncompleteEvidence,
}

/// One distinct agent in a trace: 200 invocations of `researcher` are one node.
#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Debug, PartialEq)]
pub struct AgentNode {
    pub name: String,
    pub parent_agent: Option<String>,
    pub invocations: u64,
    pub llm_calls: u64,
    pub tool_calls: u64,
    pub duration_ms: f64,
    pub spend: Option<f64>,
    pub priced_calls: u64,
}

#[macro_rules_attribute::apply(crate::wire_type)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum RunSourceType {
    Slack,
    Teams,
    Discord,
    Linear,
    Github,
    Jira,
    #[serde(other)]
    Custom,
}

/// The conversation that started the run, from the `agent.source.*` span attributes.
#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct RunSource {
    #[serde(rename = "type")]
    pub kind: RunSourceType,
    pub url: String,
    pub title: String,
    /// Who started the conversation, e.g. the Slack user's email.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub user: String,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct TraceOwner {
    pub user_id: String,
    pub user_email: String,
    pub key_alias: String,
    pub api_key_hash: String,
    pub team_id: String,
}

#[macro_rules_attribute::apply(crate::wire_type)]
#[derive(Clone, Debug, Eq, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TraceOutcome {
    Pr {
        url: String,
        number: u32,
        repo: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        state: Option<PullRequestState>,
    },
}

#[macro_rules_attribute::apply(crate::wire_type)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestState {
    Open,
    Draft,
    Closed,
    Merged,
}

#[macro_rules_attribute::apply(crate::wire_type)]
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
#[serde(rename_all = "snake_case")]
pub enum TraceTaskKind {
    Implementation,
    Documentation,
    Testing,
    CodeReview,
    Investigation,
    Planning,
}

#[macro_rules_attribute::apply(crate::wire_type)]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TraceTaskType {
    pub kind: TraceTaskKind,
    pub count: u64,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct TraceSummary {
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub resolution_limited: bool,
    pub trace_id: String,
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub trace_ref: String,
    pub name: String,
    pub service: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub owner: Option<TraceOwner>,
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub agent_names: Vec<String>,
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub frameworks: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompt_configs: Vec<TracePromptConfig>,
    pub input_preview: String,
    #[serde(default)]
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub output_preview: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outcomes: Vec<TraceOutcome>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub task_types: Vec<TraceTaskType>,
    pub start_time: String,
    /// When the trace's latest record ended
    #[serde(default)]
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub last_activity_time: String,
    pub duration_ms: f64,
    pub status: SpanStatus,
    pub span_count: u64,
    pub agent_count: u64,
    pub agent_invocations: u64,
    pub llm_calls: u64,
    pub tool_calls: u64,
    pub error_count: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub models: Vec<String>,
    pub spend: Option<f64>,
    pub priced_calls: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub source: Option<RunSource>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, serde::Deserialize)]
pub struct TracePromptConfig {
    pub id: String,
    pub version: u32,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PromptCacheUsage {
    pub input_tokens: u64,
    pub read_tokens: u64,
    pub write_tokens: u64,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TracePromptCache {
    pub trace: Option<PromptCacheUsage>,
    pub session: Option<PromptCacheUsage>,
    pub has_session: bool,
    pub grouped_session: bool,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Clone, Debug, PartialEq)]
pub struct Trace {
    /// Read-cache metadata from gateway resolution; display estimates must not clear it.
    #[serde(skip)]
    pub gateway_spend_pending: bool,
    pub summary: TraceSummary,
    pub agents: Vec<AgentNode>,
    pub spans: Vec<Span>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub prompt_cache: Option<TracePromptCache>,
    #[cfg_attr(feature = "schema", schemars(extend("x-python-optional" = true)))]
    pub next_cursor: Option<String>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct TracePage {
    pub data: Vec<TraceSummary>,
    pub next_cursor: Option<String>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct TraceConversationTurn {
    pub trace_id: String,
    pub trace_ref: String,
    pub span_id: String,
    pub start_time: String,
    pub input: String,
    pub output: String,
    pub input_ui: UiContent,
    pub output_ui: UiContent,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct TraceConversationPage {
    pub turns: Vec<TraceConversationTurn>,
    pub next_cursor: Option<String>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct SpanDetail {
    pub span_id: String,
    pub input_ui: UiContent,
    pub output_ui: UiContent,
    pub input: String,
    pub output: String,
    pub attributes: BTreeMap<String, String>,
    pub events: Vec<SpanEvent>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct SpanEvent {
    pub name: String,
    pub timestamp_ns: String,
    pub attributes: BTreeMap<String, String>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct SpanErrorPage {
    pub span_id: String,
    pub message: String,
    pub total_chars: u64,
    pub next_cursor: Option<String>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct ExportedSpanDetail {
    pub span_id: String,
    pub input: String,
    pub output: String,
    pub attributes: BTreeMap<String, String>,
    pub events: Vec<SpanEvent>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct ExportedSpan {
    #[serde(flatten)]
    pub span: Span,
    pub detail: Option<ExportedSpanDetail>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct ExportedTrace {
    pub exported_at: String,
    pub trace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_ref: Option<String>,
    pub summary: TraceSummary,
    pub agents: Vec<AgentNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_cache: Option<TracePromptCache>,
    pub spans: Vec<ExportedSpan>,
}

#[macro_rules_attribute::apply(crate::response_type)]
#[derive(Debug, PartialEq)]
pub struct ExportedSpanRecord {
    pub exported_at: String,
    pub trace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_ref: Option<String>,
    pub span: Span,
    pub detail: Option<ExportedSpanDetail>,
}
