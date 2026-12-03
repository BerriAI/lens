use chrono::{DateTime, TimeDelta, Utc};
use lens_contract::{
    feedback::TraceIdentity,
    signals::{
        SignalAnswer, SignalAnswerView, SignalConfig, SignalData, SignalFlag, SignalStatus,
        StoredTraceSignal, TraceSignalStatus, TraceSignals,
    },
    worker::Execution,
};
use sha2::{Digest, Sha256};

use crate::Error;

pub fn config_key(config: &SignalConfig) -> String {
    let single_model = single_model(config);
    let signals = config
        .enabled_signals()
        .map(|signal| {
            let mut value = serde_json::json!({"id":signal.id,"question":signal.question});
            match &signal.answer {
                SignalAnswer::YesNo => {}
                SignalAnswer::Choice { options, .. } => {
                    value["answer"] = serde_json::json!({"type":"choice","options":options});
                }
                SignalAnswer::Score { levels, .. } => {
                    value["answer"] = serde_json::json!({"type":"score","levels":levels});
                }
            }
            if single_model.is_none() {
                value["model"] = serde_json::json!(signal.effective_model(config));
            }
            value
        })
        .collect::<Vec<_>>();
    let payload = match single_model {
        Some(model) => serde_json::json!({"context_policy":1,"model":model,"signals":signals}),
        None => serde_json::json!({"context_policy":1,"signals":signals}),
    };
    format!("{:x}", Sha256::digest(payload.to_string().as_bytes()))
}

fn single_model(config: &SignalConfig) -> Option<&str> {
    let mut models = config
        .enabled_signals()
        .map(|signal| signal.effective_model(config));
    let first = models.next().unwrap_or(&config.model);
    models.all(|model| model == first).then_some(first)
}

pub fn enabled(config: &SignalConfig) -> bool {
    config
        .enabled_signals()
        .any(|signal| !signal.effective_model(config).is_empty())
}

pub fn candidate(
    trace: &Execution,
    existing: Option<&StoredTraceSignal>,
    config_key: &str,
    now: DateTime<Utc>,
) -> bool {
    let Some(existing) = existing else {
        return true;
    };
    if existing.claimed_until.is_some_and(|lease| lease > now) {
        return false;
    }
    if existing.config_key != config_key {
        return true;
    }
    let status = existing
        .data
        .get("status")
        .and_then(serde_json::Value::as_str);
    if status == Some("pending") {
        return existing.claimed_until.is_some();
    }
    if existing.span_count > trace.span_count {
        return false;
    }
    if existing.span_count < trace.span_count {
        return existing
            .classified_at
            .is_some_and(|time| time < now - TimeDelta::minutes(5));
    }
    retry_due(existing, status, now)
}

pub fn claimable(
    trace: &Execution,
    existing: Option<&StoredTraceSignal>,
    config_key: &str,
    now: DateTime<Utc>,
) -> bool {
    let Some(existing) = existing else {
        return true;
    };
    if existing.claimed_until.is_some_and(|lease| lease >= now) {
        return false;
    }
    if existing.config_key != config_key {
        return true;
    }
    let status = existing
        .data
        .get("status")
        .and_then(serde_json::Value::as_str);
    let expired_pending = status == Some("pending") && existing.claimed_until.is_some();
    let grew = trace.span_count > existing.span_count
        && existing
            .classified_at
            .is_some_and(|time| time < now - TimeDelta::minutes(5));
    expired_pending || grew || retry_due(existing, status, now)
}

fn retry_due(existing: &StoredTraceSignal, status: Option<&str>, now: DateTime<Utc>) -> bool {
    if !existing
        .classified_at
        .is_some_and(|time| time < now - TimeDelta::minutes(30))
    {
        return false;
    }
    if let Some(failures) = existing
        .data
        .get("model_failures")
        .and_then(serde_json::Value::as_object)
        .filter(|failures| !failures.is_empty())
    {
        return failures.values().any(|failure| {
            failure
                .pointer("/failure/kind")
                .and_then(serde_json::Value::as_str)
                != Some("permanent")
        });
    }
    status == Some("failed")
        && existing
            .data
            .pointer("/failure/kind")
            .and_then(serde_json::Value::as_str)
            != Some("permanent")
}

pub fn trace_signals(
    trace: &TraceIdentity,
    existing: Option<&StoredTraceSignal>,
    config: &SignalConfig,
) -> Result<TraceSignals, Error> {
    let mut result = TraceSignals {
        partial: false,
        trace_id: trace.trace_id.clone(),
        trace_ref: trace.trace_ref.clone(),
        status: TraceSignalStatus::Unclassified,
        flags: Vec::new(),
        answers: Vec::new(),
        model: String::new(),
        classified_at: None,
    };
    let Some(existing) = existing.filter(|row| row.config_key == config_key(config)) else {
        return Ok(result);
    };
    let object: serde_json::Map<String, serde_json::Value> =
        serde_json::from_value(existing.data.clone())?;
    let data: SignalData = serde_json::from_value(serde_json::Value::Object(object))?;
    result.partial = data.partial || !data.model_failures.is_empty();
    result.model = data.model;
    if data.status == SignalStatus::Pending {
        result.status = TraceSignalStatus::Pending;
        return Ok(result);
    }
    result.classified_at = existing.classified_at;
    result.answers = config
        .enabled_signals()
        .filter(|signal| !signal.answer.is_yes_no())
        .filter_map(|signal| {
            Some(SignalAnswerView {
                signal_id: signal.id.clone(),
                name: signal.name.clone(),
                answer: data.answers.get(&signal.id)?.clone(),
            })
        })
        .collect();
    if data.status == SignalStatus::Failed || !data.error.is_empty() {
        result.status = TraceSignalStatus::Failed;
        return Ok(result);
    }
    result.status = TraceSignalStatus::Classified;
    for signal in config.enabled_signals() {
        let answer = data
            .answers
            .get(&signal.id)
            .filter(|_| !signal.answer.is_yes_no());
        if let Some(score) =
            signal.matching_score(config, data.scores.get(&signal.id).copied(), answer)
        {
            result.flags.push(SignalFlag {
                signal_id: signal.id.clone(),
                name: signal.name.clone(),
                score,
                evidence: if answer.is_none() {
                    data.evidence.get(&signal.id).cloned()
                } else {
                    None
                },
                answer: answer.cloned(),
            });
        }
    }
    result
        .flags
        .sort_by(|left, right| right.score.total_cmp(&left.score));
    Ok(result)
}
