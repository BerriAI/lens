use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, NaiveDateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize, de::Error};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Signal {
    #[serde(deserialize_with = "signal_id")]
    #[schemars(regex(pattern = "^[a-z][a-z0-9_]{0,63}$"))]
    pub id: String,
    #[serde(deserialize_with = "signal_name")]
    #[schemars(length(min = 1))]
    pub name: String,
    #[serde(deserialize_with = "signal_question")]
    #[schemars(length(min = 3))]
    pub question: String,
    #[serde(default = "default_enabled", skip_serializing_if = "is_enabled")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_threshold",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(range(min = 0.05, max = 0.95))]
    pub threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "SignalAnswer::is_yes_no")]
    pub answer: SignalAnswer,
}

#[derive(Deserialize)]
#[serde(remote = "Signal", deny_unknown_fields)]
struct SignalInput {
    #[serde(deserialize_with = "signal_id")]
    id: String,
    #[serde(deserialize_with = "signal_name")]
    name: String,
    #[serde(deserialize_with = "signal_question")]
    question: String,
    #[serde(default = "default_enabled")]
    enabled: bool,
    model: Option<String>,
    #[serde(default, deserialize_with = "optional_threshold")]
    threshold: Option<f64>,
    #[serde(default)]
    answer: SignalAnswer,
}

impl<'de> Deserialize<'de> for Signal {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let signal = SignalInput::deserialize(deserializer)?;
        if signal.threshold.is_some() && !signal.answer.is_yes_no() {
            return Err(D::Error::custom(
                "Signal threshold is only valid for yes/no",
            ));
        }
        signal.answer.validate().map_err(D::Error::custom)?;
        Ok(signal)
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum SignalAnswer {
    #[default]
    YesNo,
    Choice {
        #[serde(deserialize_with = "options")]
        #[schemars(length(min = 2, max = 20))]
        options: Vec<String>,
        #[serde(default, deserialize_with = "alert_options")]
        alert_on: Vec<String>,
    },
    Score {
        #[serde(deserialize_with = "levels")]
        #[schemars(length(min = 2, max = 10))]
        levels: Vec<String>,
        #[serde(default)]
        alert_on: ScoreRange,
    },
}

impl SignalAnswer {
    pub fn is_yes_no(&self) -> bool {
        matches!(self, Self::YesNo)
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        match self {
            Self::Choice { options, alert_on }
                if !alert_on.iter().all(|option| options.contains(option)) =>
            {
                Err("Alert options must be defined signal options")
            }
            Self::Score { levels, alert_on } => {
                let max_score = levels.len().saturating_sub(1) as f64;
                if ![alert_on.min, alert_on.max]
                    .into_iter()
                    .flatten()
                    .all(|value| (0.0..=max_score).contains(&value))
                    || matches!((alert_on.min, alert_on.max), (Some(min), Some(max)) if min > max)
                {
                    return Err("Alert score range must be ordered and within the signal levels");
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ScoreRange {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TypedAnswer {
    Choice {
        choice: String,
        confidence: f64,
    },
    Score {
        score: f64,
        confidence: f64,
        probabilities: Vec<f64>,
    },
}

impl TypedAnswer {
    pub fn from_distribution(
        probabilities: Vec<f64>,
        level_count: usize,
        confidence: Option<f64>,
        reported_score: Option<f64>,
    ) -> Option<Self> {
        if level_count < 2
            || probabilities.len() != level_count
            || !probabilities.iter().all(|p| (0.0..=1.0).contains(p))
            || reported_score
                .is_some_and(|score| !(0.0..=(level_count - 1) as f64).contains(&score))
        {
            return None;
        }
        let total = probabilities.iter().sum::<f64>();
        if (total - 1.0).abs() > 0.01 {
            return None;
        }
        let confidence =
            confidence.unwrap_or_else(|| probabilities.iter().copied().fold(0.0, f64::max));
        if !(0.0..=1.0).contains(&confidence) {
            return None;
        }
        let score = probabilities
            .iter()
            .enumerate()
            .map(|(index, probability)| index as f64 * (probability / total))
            .sum::<f64>()
            .min((level_count - 1) as f64);
        Some(Self::Score {
            score,
            confidence,
            probabilities,
        })
    }
}

impl SignalAnswer {
    pub fn matching_score(
        &self,
        threshold: f64,
        binary_score: Option<f64>,
        answer: Option<&TypedAnswer>,
    ) -> Option<f64> {
        match (self, answer) {
            (SignalAnswer::YesNo, None) => binary_score.filter(|score| *score >= threshold),
            (
                SignalAnswer::Choice { alert_on, .. },
                Some(TypedAnswer::Choice { choice, confidence }),
            ) if alert_on.contains(choice) => Some(*confidence),
            (
                SignalAnswer::Score { alert_on, .. },
                Some(TypedAnswer::Score {
                    score, confidence, ..
                }),
            ) if (alert_on.min.is_some() || alert_on.max.is_some())
                && alert_on.min.is_none_or(|min| *score >= min)
                && alert_on.max.is_none_or(|max| *score <= max) =>
            {
                Some(*confidence)
            }
            _ => None,
        }
    }
}

impl Signal {
    pub fn matching_score(
        &self,
        config: &SignalConfig,
        binary_score: Option<f64>,
        answer: Option<&TypedAnswer>,
    ) -> Option<f64> {
        if !self.enabled || self.effective_model(config).is_empty() {
            return None;
        }
        self.answer
            .matching_score(self.effective_threshold(config), binary_score, answer)
    }

    pub fn effective_model<'a>(&'a self, config: &'a SignalConfig) -> &'a str {
        self.model
            .as_deref()
            .filter(|model| !model.is_empty())
            .unwrap_or(&config.model)
    }

    pub fn effective_threshold(&self, config: &SignalConfig) -> f64 {
        self.threshold.unwrap_or(config.threshold)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SignalConfig {
    #[serde(default)]
    pub model: String,
    #[serde(default = "default_threshold", deserialize_with = "threshold")]
    #[schemars(range(min = 0.05, max = 0.95))]
    pub threshold: f64,
    #[serde(default = "default_signals", deserialize_with = "signals")]
    pub signals: Vec<Signal>,
}

impl Default for SignalConfig {
    fn default() -> Self {
        Self {
            model: String::new(),
            threshold: default_threshold(),
            signals: default_signals(),
        }
    }
}

impl SignalConfig {
    pub fn enabled_signals(&self) -> impl Iterator<Item = &Signal> {
        self.signals.iter().filter(|signal| signal.enabled)
    }

    pub fn shared_active_model(&self) -> Option<&str> {
        let mut models = self
            .enabled_signals()
            .map(|signal| signal.effective_model(self))
            .filter(|model| !model.is_empty());
        let first = models.next()?;
        models.all(|model| model == first).then_some(first)
    }
}

fn default_enabled() -> bool {
    true
}

fn is_enabled(enabled: &bool) -> bool {
    *enabled
}

fn default_threshold() -> f64 {
    0.95
}

fn default_signals() -> Vec<Signal> {
    [
        ("user_frustration", "User frustration", "Does the user show frustration, annoyance or dissatisfaction with the agent in this run, for example complaints, irritated corrections, all caps, profanity, or giving up on the task? Count actual dissatisfaction expressed by this user about the agent or its service, including dry sarcasm or giving up because of the agent. Capitalization, neutral corrections, quoted complaints, and anger about outside events or one's own mistakes are not sufficient. A later successful answer does not erase a real complaint."),
        ("missing_capability", "Missing capability", "Does this run show a required action blocked by an absent capability: no integration, no required tool or dataset, or a standing permission limit that remains at the end? Require direct evidence that the needed facility does not exist or is disabled for this agent. A tool returning an error, denial, stale row, or empty field on one call is not enough: the capability exists and the operation or data failed. A clearly separate required facility can still be absent. Also exclude missing input, policy refusals, temporary or resolved limits, and cases where an accepted alternative completes the required action."),
        ("repeated_request", "Repeated request", "Did the user make the same concrete request in two distinct live user turns? Count an explicit retry or rephrasing that still seeks the same requested result, including after access was restored. Supplying a missing field, reporting that access is restored, or consenting to a proposed next step is not by itself another request. A change of target, a new follow-up, or reformatting a result already delivered as requested is not repetition. Quoted dialogue, duplicated history pasted into later model inputs, and automatic tool retries do not add user turns."),
    ]
    .into_iter()
    .map(|(id, name, question)| Signal { id: id.into(), name: name.into(), question: question.into(), enabled: true, model: None, threshold: None, answer: SignalAnswer::YesNo })
    .collect()
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SignalFlag {
    pub signal_id: String,
    pub name: String,
    #[serde(deserialize_with = "score")]
    #[schemars(range(min = 0, max = 1))]
    pub score: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<SignalEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<TypedAnswer>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SignalEvidence {
    pub span_id: String,
    pub quote: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NoulAnswer {
    Noul {
        #[serde(deserialize_with = "score")]
        #[schemars(range(min = 0, max = 1))]
        noul: f64,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TraceSignalStatus {
    Unclassified,
    Pending,
    Classified,
    Failed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TraceSignals {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
    pub trace_id: String,
    #[serde(default)]
    pub trace_ref: String,
    pub status: TraceSignalStatus,
    #[serde(default)]
    pub flags: Vec<SignalFlag>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub answers: Vec<SignalAnswerView>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub classified_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SignalAnswerView {
    pub signal_id: String,
    pub name: String,
    pub answer: TypedAnswer,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
pub struct SignalOverview {
    pub since: DateTime<Utc>,
    pub limit: u32,
    pub truncated: bool,
    pub evaluated: u32,
    pub failed: u32,
    pub partial: u32,
    pub matches: Vec<TraceSignals>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SignalStep {
    pub kind: String,
    pub name: String,
    pub content: String,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SignalStatus {
    #[default]
    Pending,
    Classified,
    Failed,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, JsonSchema)]
pub struct SignalData {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
    #[serde(default)]
    pub status: SignalStatus,
    #[serde(default, deserialize_with = "scores")]
    pub scores: BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub answers: BTreeMap<String, TypedAnswer>,
    #[serde(default)]
    pub evidence: BTreeMap<String, SignalEvidence>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<SignalFailure>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_failures: BTreeMap<String, SignalModelFailure>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SignalFailure {
    Permanent,
    Transient { retry_after_seconds: Option<u64> },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
pub struct SignalModelFailure {
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<SignalFailure>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SignalAttemptStatus {
    Classified,
    Failed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SignalAttempt {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
    pub status: SignalAttemptStatus,
    #[serde(default, deserialize_with = "scores")]
    pub scores: BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub answers: BTreeMap<String, TypedAnswer>,
    #[serde(default)]
    pub evidence: BTreeMap<String, SignalEvidence>,
    pub model: String,
    #[serde(default)]
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<SignalFailure>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_failures: BTreeMap<String, SignalModelFailure>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct StoredTraceSignal {
    pub trace_id: String,
    #[serde(default)]
    pub trace_ref: String,
    pub config_key: String,
    pub span_count: i64,
    #[serde(default, deserialize_with = "timestamp")]
    pub claimed_until: Option<DateTime<Utc>>,
    #[serde(default, deserialize_with = "timestamp")]
    pub classified_at: Option<DateTime<Utc>>,
    pub data: Value,
}

fn signal_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let id = String::deserialize(deserializer)?;
    if id.len() > 64
        || !id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return Err(D::Error::custom("Invalid signal ID"));
    }
    Ok(id)
}

fn signal_text<'de, D: Deserializer<'de>>(deserializer: D, min: usize) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if value.chars().count() < min {
        return Err(D::Error::custom(
            "Signal text length is outside the allowed range",
        ));
    }
    Ok(value)
}

fn signal_name<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    signal_text(deserializer, 1)
}

fn signal_question<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    signal_text(deserializer, 3)
}

fn probability(value: Value, min: f64, max: f64) -> Option<f64> {
    let number = value
        .as_f64()
        .or_else(|| value.as_bool().map(|flag| u8::from(flag) as f64))
        .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))?;
    (number.is_finite() && (min..=max).contains(&number)).then_some(number)
}

fn threshold<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    checked_threshold(Value::deserialize(deserializer)?)
}

fn optional_threshold<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<f64>, D::Error> {
    Option::<Value>::deserialize(deserializer)?
        .map(checked_threshold)
        .transpose()
}

fn options<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    labels(deserializer, 20)
}

fn levels<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    labels(deserializer, 10)
}

fn labels<'de, D: Deserializer<'de>>(deserializer: D, max: usize) -> Result<Vec<String>, D::Error> {
    let values = alert_options(deserializer)?;
    if !(2..=max).contains(&values.len()) {
        return Err(D::Error::custom(format_args!(
            "Signals need between 2 and {max} options or levels"
        )));
    }
    Ok(values)
}

fn alert_options<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    let values: Vec<String> = Vec::<String>::deserialize(deserializer)?
        .into_iter()
        .map(|value| value.trim().to_owned())
        .collect();
    if values
        .iter()
        .any(|label| !(1..=80).contains(&label.chars().count()))
        || values.iter().collect::<BTreeSet<_>>().len() != values.len()
    {
        return Err(D::Error::custom(
            "Signal labels must be unique and contain between 1 and 80 characters",
        ));
    }
    Ok(values)
}

fn checked_threshold<E: Error>(value: Value) -> Result<f64, E> {
    probability(value, 0.05, 0.95)
        .ok_or_else(|| E::custom("Signal threshold must be finite and between 0.05 and 0.95"))
}

fn score<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    probability(Value::deserialize(deserializer)?, 0.0, 1.0)
        .ok_or_else(|| D::Error::custom("Signal score must be finite and between 0 and 1"))
}

fn scores<'de, D: Deserializer<'de>>(deserializer: D) -> Result<BTreeMap<String, f64>, D::Error> {
    BTreeMap::<String, Value>::deserialize(deserializer)?
        .into_iter()
        .map(|(key, value)| {
            probability(value, 0.0, 1.0)
                .map(|score| (key, score))
                .ok_or_else(|| D::Error::custom("Signal score must be finite and between 0 and 1"))
        })
        .collect()
}

fn signals<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<Signal>, D::Error> {
    let signals = Vec::<Signal>::deserialize(deserializer)?;
    if signals
        .iter()
        .map(|signal| &signal.id)
        .collect::<BTreeSet<_>>()
        .len()
        != signals.len()
    {
        return Err(D::Error::custom("Signal IDs must be unique"));
    }
    Ok(signals)
}

fn timestamp<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<DateTime<Utc>>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .map(|value| {
            DateTime::parse_from_rfc3339(&value)
                .map(|value| value.with_timezone(&Utc))
                .or_else(|_| {
                    NaiveDateTime::parse_from_str(&value, "%Y-%m-%dT%H:%M:%S%.f")
                        .map(|value| value.and_utc())
                })
                .or_else(|_| {
                    NaiveDateTime::parse_from_str(&value, "%Y-%m-%d %H:%M:%S%.f")
                        .map(|value| value.and_utc())
                })
                .map_err(D::Error::custom)
        })
        .transpose()
}
