use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(
    Clone, Copy, Debug, Deserialize, Eq, Hash, JsonSchema, Ord, PartialEq, PartialOrd, Serialize,
)]
#[serde(rename_all = "snake_case")]
pub enum ProfileSource {
    Recorded,
    Enhanced,
    Pending,
    Failed,
    Unknown,
    Unconfigured,
    Unclassified,
}

#[derive(
    Clone, Copy, Debug, Deserialize, Eq, Hash, JsonSchema, Ord, PartialEq, PartialOrd, Serialize,
)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    FunctionCalling,
    Vision,
    Reasoning,
    StructuredOutput,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileWindow {
    pub agent: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

/// How much of the window the figures rest on. When `truncated` is set, `runs_listed` is a
/// lower bound and the request, cost and latency figures cover only `runs_resolved` runs.
#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileCoverage {
    pub runs_listed: u64,
    pub runs_resolved: u64,
    pub truncated: bool,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileTotals {
    pub runs: u64,
    pub requests: u64,
    pub matched_requests: u64,
    pub cost_observations: u64,
    pub spend_usd: Option<f64>,
    pub other_agent_requests: u64,
    pub shared_requests: u64,
}

/// Where discovery placed one sampled run; runs outside the discovery sample have no position.
#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct MapPoint {
    pub trace_id: String,
    pub profile_id: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileSummary {
    pub profile_id: String,
    pub name: String,
    pub source: ProfileSource,
    pub run_count: u64,
    pub share: f64,
    pub request_count: u64,
    pub cost_observations: u64,
    pub spend_usd: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfilesOverview {
    pub window: ProfileWindow,
    pub coverage: ProfileCoverage,
    pub totals: ProfileTotals,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unfiltered_runs: Option<u64>,
    pub profiles: Vec<ProfileSummary>,
    pub points: Vec<MapPoint>,
    #[serde(default)]
    pub pending_runs: u64,
}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ModelCapabilities {
    pub function_calling: Option<bool>,
    pub vision: Option<bool>,
    pub reasoning: Option<bool>,
    pub structured_output: Option<bool>,
}

/// A matrix column. `model_config_id` is the gateway deployment ID recorded on the ledger
/// row, or `None` when no matched ledger row carried one.
#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ModelColumn {
    pub column_key: String,
    pub model_config_id: Option<String>,
    pub model_name: String,
    pub model_group: String,
    pub provider: String,
    pub configured: bool,
    pub capabilities: ModelCapabilities,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct MatrixCell {
    pub profile_id: String,
    pub column_key: String,
    pub request_count: u64,
    pub avg_cost_usd: Option<f64>,
    pub cost_observations: u64,
    pub p95_latency_ms: Option<f64>,
    pub latency_observations: u64,
    pub eval_success_rate: Option<f64>,
    pub eval_sample_count: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompatibilityStatus {
    Compatible,
    Incompatible,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct Compatibility {
    pub profile_id: String,
    pub column_key: String,
    pub status: CompatibilityStatus,
    pub missing: Vec<Capability>,
    pub unknown: Vec<Capability>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileRef {
    pub profile_id: String,
    pub name: String,
    pub source: ProfileSource,
    /// Deprecated: always `None`; categories no longer state model requirements.
    pub required_capabilities: Option<Vec<Capability>>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfilesMatrix {
    pub window: ProfileWindow,
    pub coverage: ProfileCoverage,
    pub profiles: Vec<ProfileRef>,
    pub models: Vec<ModelColumn>,
    pub cells: Vec<MatrixCell>,
    /// Deprecated: always empty; requirements are not compared with deployments.
    pub compatibility: Vec<Compatibility>,
    pub other_agent_requests: u64,
}

#[derive(
    Clone, Copy, Debug, Deserialize, Eq, JsonSchema, Ord, PartialEq, PartialOrd, Serialize,
)]
#[serde(rename_all = "snake_case")]
pub enum FlowOutcome {
    Completed,
    Errored,
}

/// Tokens of the selected agent's requests that share a profile, a model column and an outcome.
#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct FlowPath {
    pub profile_id: String,
    pub column_key: String,
    pub outcome: FlowOutcome,
    pub harness: Option<String>,
    pub spend_usd: Option<f64>,
    pub request_count: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfilesFlow {
    pub window: ProfileWindow,
    pub coverage: ProfileCoverage,
    pub profiles: Vec<ProfileRef>,
    pub models: Vec<ModelColumn>,
    pub paths: Vec<FlowPath>,
    pub pending_runs: u64,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct TaskDefinition {
    pub task_id: String,
    pub name: String,
    pub description: String,
    pub inclusion_criteria: String,
    pub exclusion_criteria: String,
    /// Deprecated: discovery no longer generates requirements, so new categories leave it empty.
    pub required_capabilities: Vec<Capability>,
    pub example_trace_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileRunRef {
    pub trace_id: String,
    pub trace_ref: String,
    pub start_ms: i64,
    pub input_preview: String,
    /// False when the span budget ran out before this run was read, so `request_count` and
    /// `spend_usd` say nothing about it.
    pub resolved: bool,
    pub request_count: u64,
    pub spend_usd: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileDetail {
    pub window: ProfileWindow,
    pub coverage: ProfileCoverage,
    pub profile: ProfileSummary,
    pub definition: Option<TaskDefinition>,
    pub runs: Vec<ProfileRunRef>,
    pub models: Vec<MatrixCell>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaxonomyStatus {
    Discovering,
    Draft,
    Frozen,
    Failed,
    Cleared,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct DiscoveryPoint {
    pub team_id: String,
    pub api_key_hash: String,
    pub trace_id: String,
    pub task_id: Option<String>,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct DiscoveryJob {
    pub job_id: String,
    pub requested_at: DateTime<Utc>,
    pub lease_until: Option<DateTime<Utc>>,
    pub attempts: u32,
    pub max_runs: u32,
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct DiscoveryRun {
    pub start_ms: i64,
    pub end_ms: i64,
    pub requested_runs: u32,
    pub sampled_runs: u32,
}

/// Runs whose start falls in `[start_ms, end_ms)` are classified; an open window has no end.
#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ClassificationWindow {
    pub start_ms: i64,
    pub end_ms: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct TaxonomyModels {
    pub distill: String,
    pub embedding: String,
    pub synthesis: String,
    pub decision: String,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct Taxonomy {
    pub taxonomy_id: String,
    pub agent: String,
    /// Generation that assignments are keyed by; it only grows, even across resets.
    pub version: u32,
    /// Changes on every write, so a stale browser edit is rejected.
    pub revision: u32,
    pub status: TaxonomyStatus,
    pub tasks: Vec<TaskDefinition>,
    pub points: Vec<DiscoveryPoint>,
    pub job: Option<DiscoveryJob>,
    pub discovered_at: Option<DateTime<Utc>>,
    pub frozen_at: Option<DateTime<Utc>>,
    pub error: Option<String>,
    pub models: TaxonomyModels,
    pub discovery: Option<DiscoveryRun>,
    pub windows: Vec<ClassificationWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projection: Option<ProfileProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<String>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProjectionAnchor {
    pub vector: Vec<f32>,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileProjection {
    pub model: String,
    pub anchors: Vec<ProjectionAnchor>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<ProfileRunKey>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileRunKey {
    pub team_id: String,
    pub api_key_hash: String,
    pub trace_id: String,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct TaxonomyView {
    /// The discovery job, draft or failure under review.
    pub taxonomy: Option<Taxonomy>,
    /// The activated taxonomy that runs resolve against.
    pub active: Option<Taxonomy>,
    pub discovery_available: bool,
    pub can_write: bool,
}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DiscoveryModelChoice {
    pub discovery: String,
    pub embedding: String,
    pub classification: String,
}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileSettings {
    pub agent: String,
    pub enabled: bool,
    pub models: DiscoveryModelChoice,
    pub revision: u32,
    pub updated_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation: Option<ProfileAutomation>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileAutomation {
    pub start_ms: i64,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileStartRequest {
    #[serde(default)]
    pub reclassify: bool,
    pub agent: String,
    pub revision: u32,
    pub models: DiscoveryModelChoice,
    pub start_ms: i64,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkType {
    pub name: String,
    pub description: String,
}

/// Starts classification into a fixed list of work types, with no discovery step.
#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkTypesRequest {
    pub agent: String,
    pub revision: u32,
    pub classification: String,
    pub start_ms: i64,
    pub work_types: Vec<WorkType>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CategoryUpdate {
    pub agent: String,
    pub revision: u32,
    pub tasks: Vec<TaskDefinition>,
}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct DiscoveryModelOptions {
    pub discovery: Vec<String>,
    pub embedding: Vec<String>,
    pub classification: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct ProfileSettingsView {
    pub settings: ProfileSettings,
    pub defaults: DiscoveryModelChoice,
    pub options: DiscoveryModelOptions,
    pub can_write: bool,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileSettingsUpdate {
    pub agent: String,
    pub revision: u32,
    pub enabled: bool,
    pub models: DiscoveryModelChoice,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct DiscoveryPreviewRun {
    pub trace_id: String,
    pub start_ms: i64,
    pub input_preview: String,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
pub struct DiscoveryPreview {
    pub eligible_runs: u64,
    pub sample_runs: u32,
    pub previews: Vec<DiscoveryPreviewRun>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DiscoveryRequest {
    pub agent: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub max_runs: u32,
    /// Revision of the discovery or draft under review that a new discovery replaces, 0 when
    /// none is shown. Previews ignore it.
    #[serde(default)]
    pub revision: u32,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TaskEdit {
    pub agent: String,
    pub revision: u32,
    #[schemars(length(min = 1, max = 80))]
    pub name: String,
    #[schemars(length(max = 600))]
    pub description: String,
    #[schemars(length(max = 600))]
    pub inclusion_criteria: String,
    #[schemars(length(max = 600))]
    pub exclusion_criteria: String,
    /// Deprecated and ignored.
    #[serde(default)]
    pub required_capabilities: Vec<Capability>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TaxonomyRevisionRequest {
    pub agent: String,
    pub revision: u32,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ActivationRequest {
    pub agent: String,
    pub revision: u32,
    /// Also classify the draft's discovery range, not only runs that start after activation.
    #[serde(default)]
    pub backfill: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaxonomyTarget {
    #[default]
    Draft,
    Active,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ResetRequest {
    pub agent: String,
    pub revision: u32,
    #[serde(default)]
    pub target: TaxonomyTarget,
}
