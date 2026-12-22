pub(crate) mod analysis;
mod dashboard;
pub(crate) mod evidence;
mod http;
mod outcomes;
mod pace;
mod rollup;
pub mod skills;

pub use analysis::CompanyWorker;
pub(crate) use http::analysis_policy;
pub use http::{models_router, router};
pub use rollup::UsageWorker;
pub(crate) use rollup::{deletion_lease, reset_usage_state};

use chrono::Utc;
use lens_contract::signals::SignalAnswer;
use litellm_storage_clickhouse::state::{Change, ClickHouseState};
use serde::{Deserialize, Serialize};

pub use litellm_storage_clickhouse::workspace::{Mode, POLICY, Policy, developer, policy};

pub async fn initialize(store: &ClickHouseState) -> Result<(), crate::Error> {
    let previous = store.read(POLICY).await?;
    if !previous.value.is_null() {
        let policy: Policy = serde_json::from_value(previous.value.clone())?;
        if !policy.mode.developer() {
            return Ok(());
        }
        let migrated = switched(&policy, Mode::Company, false);
        return save_policy(store, previous, migrated).await;
    }
    let settings = store
        .heads(&["ingestion-keys/catalog", "signals/config"])
        .await?;
    let existing = settings.iter().any(|head| head.revision > 0)
        || !store.keys("lens/", "", 1).await?.is_empty();
    let mode = if existing {
        Mode::Company
    } else {
        Mode::Unconfigured
    };
    save_policy(
        store,
        previous,
        Policy {
            mode,
            company_since_ms: 0,
        },
    )
    .await
}

async fn save_policy(
    store: &ClickHouseState,
    previous: litellm_storage_clickhouse::state::Snapshot,
    policy: Policy,
) -> Result<(), crate::Error> {
    let value = serde_json::to_value(policy)?;
    match store.commit(vec![Change { previous, value }]).await {
        Ok(_) | Err(litellm_storage_clickhouse::Error::StateConflict) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn switched(old: &Policy, mode: Mode, backfill: bool) -> Policy {
    let company_since_ms = if backfill {
        0
    } else if mode.company() && !old.mode.company() {
        Utc::now().timestamp_millis()
    } else {
        old.company_since_ms
    };
    Policy {
        mode,
        company_since_ms,
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Signal {
    id: String,
    name: String,
    #[serde(flatten)]
    rule: Rule,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Rule {
    Metadata {
        field: Field,
        minimum: u64,
    },
    Decision {
        question: String,
        #[serde(default, skip_serializing_if = "SignalAnswer::is_yes_no")]
        answer: SignalAnswer,
        #[serde(default = "decision_threshold")]
        threshold: f64,
    },
}
fn decision_threshold() -> f64 {
    0.9
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Field {
    ToolErrors,
    ToolCalls,
    InputTokens,
    OutputTokens,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Config {
    #[serde(default = "background_analysis_default")]
    background_analysis: bool,
    #[serde(default)]
    include_past_sessions: bool,
    categories: Vec<String>,
    #[serde(default)]
    disabled_categories: Vec<String>,
    signals: Vec<Signal>,
    #[serde(default)]
    model: String,
    #[serde(default)]
    embedding_model: String,
    #[serde(default)]
    efficient_model: String,
    #[serde(default)]
    smart_model: String,
}

fn background_analysis_default() -> bool {
    true
}

impl Config {
    fn ready(&self, models: &crate::gateway::Models) -> bool {
        let chat = models.analysis().models();
        models.evaluation().models().contains(&self.model)
            && models.embedding_models().contains(&self.embedding_model)
            && chat.contains(&self.efficient_model)
            && chat.contains(&self.smart_model)
    }

    fn analysis_revision(&self) -> u64 {
        use sha2::{Digest, Sha256};
        let questions: std::collections::BTreeMap<_, _> = self
            .signals
            .iter()
            .filter_map(|s| match &s.rule {
                Rule::Decision {
                    question,
                    threshold,
                    answer,
                } => Some((
                    &s.id,
                    if !answer.is_yes_no() {
                        serde_json::json!([question, answer])
                    } else if *threshold == decision_threshold() {
                        serde_json::json!(question)
                    } else {
                        serde_json::json!([question, threshold])
                    },
                )),
                _ => None,
            })
            .collect();
        let hash =
            Sha256::digest(serde_json::json!([self.model, self.categories, questions]).to_string());
        u64::from_be_bytes(hash[..8].try_into().expect("SHA256 has 32 bytes"))
    }
}
impl Default for Config {
    fn default() -> Self {
        Self {
            background_analysis: background_analysis_default(),
            include_past_sessions: false,
            categories: [
                "Implementation",
                "Debugging",
                "Code review",
                "Testing & evaluation",
                "Research",
                "Product design",
                "Product strategy",
                "Writing & editing",
                "Technical documentation",
                "Customer support",
                "Summarization",
                "Classification & tagging",
                "Data analysis",
                "Spreadsheets",
                "Data extraction",
                "Planning",
                "Operations",
                "Translation",
            ]
            .map(str::to_owned)
            .to_vec(),
            disabled_categories: Vec::new(),
            signals: Vec::new(),
            model: String::new(),
            embedding_model: String::new(),
            efficient_model: String::new(),
            smart_model: String::new(),
        }
    }
}
const CONFIG: &str = "company/config";
pub(crate) const RECENT_SAMPLE: &str = "company/recent-sample";
const SAMPLE_SIZE: usize = 12;
async fn configuration(store: &ClickHouseState) -> Result<(u64, Config), crate::Error> {
    let snapshot = store.read(CONFIG).await?;
    let config = stored_config(snapshot.value)?;
    Ok((snapshot.head.revision, config))
}

pub(crate) async fn signal_models(
    store: &ClickHouseState,
) -> Result<(String, [String; 2]), crate::Error> {
    let (_, config) = configuration(store).await?;
    Ok((config.model, [config.smart_model, config.efficient_model]))
}
fn stored_config(mut value: serde_json::Value) -> Result<Config, serde_json::Error> {
    if value.is_null() {
        return Ok(Config::default());
    }
    let explicit = value
        .as_object_mut()
        .and_then(|map| map.remove("explicit_signals"));
    let mut config: Config = serde_json::from_value(value)?;
    if explicit.is_none() {
        config.signals.retain(|s| {
            !matches!(
                (s.id.as_str(), s.name.as_str(), &s.rule),
                (
                    "tool-errors",
                    "Repeated step errors",
                    Rule::Metadata {
                        field: Field::ToolErrors,
                        minimum: 2
                    }
                ) | (
                    "large-context",
                    "Large input context",
                    Rule::Metadata {
                        field: Field::InputTokens,
                        minimum: 100_000
                    }
                )
            )
        });
    }
    Ok(config)
}

#[cfg(test)]
mod tuning_tests {
    use super::*;
    use rstest::rstest;
    #[rstest]
    fn removes_only_unchanged_legacy_placeholders() {
        let changed = serde_json::json!({"id":"large-context","name":"High context","kind":"metadata","field":"input_tokens","minimum":120000});
        let seed = serde_json::json!({"id":"tool-errors","name":"Repeated step errors","kind":"metadata","field":"tool_errors","minimum":2});
        let mut stored = serde_json::json!({"categories":[],"signals":[seed, changed]});
        assert_eq!(
            serde_json::json!(stored_config(stored.clone()).unwrap().signals),
            serde_json::json!([changed])
        );
        stored["explicit_signals"] = serde_json::json!(true);
        assert_eq!(
            serde_json::json!(stored_config(stored).unwrap().signals),
            serde_json::json!([seed, changed])
        );
    }

    #[rstest]
    fn tuning_a_threshold_recomputes_previously_filtered_company_scores() {
        let mut saved = serde_json::json!({"model":"judge","categories":[],"signals":[{"id":"refund","name":"Refund","kind":"decision","question":"Does the customer ask for a refund?"}]});
        let old: Config = serde_json::from_value(saved.clone()).unwrap();
        saved["signals"][0]["threshold"] = serde_json::json!(0.9);
        let same: Config = serde_json::from_value(saved.clone()).unwrap();
        assert_eq!(old.analysis_revision(), same.analysis_revision());
        saved["signals"][0]["threshold"] = serde_json::json!(0.62);
        let tuned: Config = serde_json::from_value(saved).unwrap();
        assert_ne!(old.analysis_revision(), tuned.analysis_revision());
    }
}
