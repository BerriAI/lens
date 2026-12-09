use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Variable {
    Str {
        #[serde(default = "required", skip_serializing_if = "is_required")]
        required: bool,
    },
    Int {
        #[serde(default = "required", skip_serializing_if = "is_required")]
        required: bool,
    },
    Float {
        #[serde(default = "required", skip_serializing_if = "is_required")]
        required: bool,
    },
    Bool {
        #[serde(default = "required", skip_serializing_if = "is_required")]
        required: bool,
    },
    Enum {
        values: Vec<String>,
        #[serde(default = "required", skip_serializing_if = "is_required")]
        required: bool,
    },
}

fn required() -> bool {
    true
}
fn is_required(required: &bool) -> bool {
    *required
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Prompt {
    pub template: String,
    #[serde(default)]
    pub variables: BTreeMap<String, Variable>,
    pub output_schema: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Params {
    pub temperature: Option<f64>,
    pub max_tokens: Option<u32>,
    pub top_p: Option<f64>,
    pub tools: Option<Vec<Map<String, Value>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop: Option<StopSequences>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence_penalty: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frequency_penalty: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(untagged)]
pub enum StopSequences {
    One(String),
    Many(Vec<String>),
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub model: String,
    #[serde(default)]
    pub params: Params,
    pub prompts: BTreeMap<String, Prompt>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SaveConfig {
    pub config: Config,
    pub message: String,
    pub base_version: u32,
}

#[derive(
    Clone, Copy, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum Label {
    #[default]
    Production,
    Staging,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct RevisionInfo {
    pub version: u32,
    pub author: String,
    pub created_at: DateTime<Utc>,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct Revision {
    pub id: String,
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linked_agent: Option<String>,
    #[serde(flatten)]
    pub info: RevisionInfo,
    pub config: Config,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, JsonSchema)]
pub struct History {
    pub labels: BTreeMap<Label, u32>,
    pub versions: Vec<RevisionInfo>,
    #[serde(default)]
    pub deployments: Vec<DeploymentEvent>,
    #[serde(default)]
    pub require_approval: bool,
    #[serde(default)]
    pub pending_release: Option<ReleaseRequest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<PromptIdentity>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct PromptIdentity {
    pub name: String,
    pub agent: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct PromptSummary {
    #[serde(flatten)]
    pub prompt: PromptIdentity,
    pub team: String,
    pub production: Option<u32>,
    pub model: String,
    pub updated_at: DateTime<Utc>,
    pub author: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Promotion {
    pub label: Label,
    pub version: u32,
    pub reason: Option<String>,
    pub base_version: Option<u32>,
    #[serde(default)]
    pub approve: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct ReleaseRequest {
    pub label: Label,
    pub version: u32,
    pub base_version: u32,
    pub requester: String,
    pub requester_id: String,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct DeploymentEvent {
    pub label: Label,
    pub previous_version: Option<u32>,
    pub version: u32,
    pub author: String,
    pub created_at: DateTime<Utc>,
    pub reason: Option<String>,
    #[serde(default)]
    pub requested_by: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TestCase {
    pub input: String,
    #[serde(default)]
    pub variables: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Trial {
    pub config: Config,
    pub case: TestCase,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct TrialResult {
    pub production: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub production_error: Option<String>,
    pub draft: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ChatRequest {
    pub config: Config,
    pub model: String,
    pub messages: Vec<ChatMessage>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(tag = "role", content = "content", rename_all = "snake_case")]
pub enum ChatMessage {
    User(String),
    Assistant(String),
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct DraftChange {
    pub field: String,
    pub before: Option<Value>,
    pub after: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct ChatStep {
    pub tool: String,
    pub changes: Vec<DraftChange>,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct ChatReply {
    pub config: Config,
    pub message: String,
    pub steps: Vec<ChatStep>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(tag = "tool", rename_all = "snake_case", deny_unknown_fields)]
pub enum DraftEdit {
    /// Select the runtime model from the gateway catalog.
    SetModel { model: String },
    /// Set or clear runtime parameters. Omitted keys are kept; null clears a key.
    SetParameters { parameters: Map<String, Value> },
    /// Add a named prompt or update its template without changing its other fields.
    SetPrompt { name: String, template: String },
    /// Rename a prompt and keep its contents.
    RenamePrompt { name: String, new_name: String },
    /// Delete a named prompt.
    RemovePrompt { name: String },
    /// Add or replace a variable's type, enum values, and required flag.
    SetVariable {
        prompt: String,
        name: String,
        variable: Variable,
    },
    /// Delete a variable declaration.
    RemoveVariable { prompt: String, name: String },
    /// Set a prompt's output JSON schema, or clear it with null.
    SetOutputSchema {
        prompt: String,
        schema: Option<Map<String, Value>>,
    },
}

impl DraftEdit {
    pub fn tool_schema() -> Value {
        schemars::schema_for!(Self).to_value()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct DetectedPrompt {
    pub config: Config,
    pub trace_id: String,
}

fn identifier(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

pub fn validate_prompt_name(name: &str) -> Result<(), String> {
    let mut bytes = name.bytes();
    if name.len() <= 64
        && bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        Ok(())
    } else {
        Err(format!(
            "Invalid prompt name: {name}. Use a letter or underscore first, then letters, digits, underscores, or hyphens (up to 64 characters)."
        ))
    }
}

impl Prompt {
    fn validate(&self) -> Result<(), String> {
        if self.template.trim().is_empty() {
            return Err("template is empty".into());
        }
        let mut remaining = self.template.as_str();
        let mut used = BTreeSet::new();
        while let Some((before, after)) = remaining.split_once("{{") {
            if before.contains("}}") {
                return Err("unexpected closing braces".into());
            }
            let (name, rest) = after.split_once("}}").ok_or("unclosed variable")?;
            let name = name.trim();
            if !identifier(name) {
                return Err(format!("invalid variable: {name}"));
            }
            if !self.variables.contains_key(name) {
                return Err(format!("undeclared variable: {name}"));
            }
            used.insert(name);
            remaining = rest;
        }
        if remaining.contains("}}") {
            return Err("unexpected closing braces".into());
        }
        for (name, variable) in &self.variables {
            if !used.contains(name.as_str()) {
                return Err(format!("unused variable: {name}"));
            }
            if let Variable::Enum { values, .. } = variable
                && (values.is_empty()
                    || values.iter().any(|value| value.is_empty())
                    || values.iter().collect::<BTreeSet<_>>().len() != values.len())
            {
                return Err(format!("enum values must be nonempty and unique: {name}"));
            }
        }
        Ok(())
    }
}

impl Config {
    pub fn validate(&self) -> Result<(), String> {
        if self.model.trim().is_empty() || self.model.len() > 256 {
            return Err("model must have 1–256 bytes".into());
        }
        if self
            .params
            .temperature
            .is_some_and(|x| !(0.0..=2.0).contains(&x))
            || self.params.top_p.is_some_and(|x| !(0.0..=1.0).contains(&x))
            || self.params.max_tokens == Some(0)
            || self
                .params
                .presence_penalty
                .is_some_and(|x| !(-2.0..=2.0).contains(&x))
            || self
                .params
                .frequency_penalty
                .is_some_and(|x| !(-2.0..=2.0).contains(&x))
        {
            return Err("invalid model parameters".into());
        }
        if self.prompts.is_empty() || self.prompts.len() > 32 {
            return Err("provide 1–32 named prompts".into());
        }
        for (name, prompt) in &self.prompts {
            validate_prompt_name(name)?;
            prompt
                .validate()
                .map_err(|error| format!("{name}: {error}"))?;
        }
        Ok(())
    }
}
