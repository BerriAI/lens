use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Variable {
    Str,
    Int,
    Float,
    Bool,
    Enum { values: Vec<String> },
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
    #[serde(flatten)]
    pub info: RevisionInfo,
    pub config: Config,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, JsonSchema)]
pub struct History {
    pub labels: BTreeMap<Label, u32>,
    pub versions: Vec<RevisionInfo>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Promotion {
    pub label: Label,
    pub version: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ImproveConfig {
    pub config: Config,
    pub model: String,
    pub instruction: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Proposal {
    pub config: Config,
    pub rationale: String,
}

impl Proposal {
    pub fn schema() -> serde_json::Result<String> {
        serde_json::to_string(&schemars::schema_for!(Self))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct ProposalWithEvidence {
    #[serde(flatten)]
    pub proposal: Proposal,
    pub recent_traces: usize,
    pub recent_findings: usize,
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
            if let Variable::Enum { values } = variable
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
        {
            return Err("invalid model parameters".into());
        }
        if self.prompts.is_empty() || self.prompts.len() > 32 {
            return Err("provide 1–32 named prompts".into());
        }
        for (name, prompt) in &self.prompts {
            if name.len() > 64 || !identifier(name) {
                return Err(format!("invalid prompt name: {name}"));
            }
            prompt
                .validate()
                .map_err(|error| format!("{name}: {error}"))?;
        }
        Ok(())
    }
}
