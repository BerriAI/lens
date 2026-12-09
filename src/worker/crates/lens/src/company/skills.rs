mod discovery;

use super::{CompanyWorker, Config, analysis, configuration, policy};
use crate::{Error, State, gateway::Models, task_profiles::gateway};
use chrono::{NaiveDate, Utc};
use lens_contract::worker::{ModelRequest, ModelRequestPrompt, ModelRequestPurpose};
use lens_profiles::clustering::MAX_POINTS;
use lens_signals::{DecisionRequest, Decisions, DecisionsError};
use litellm_storage_clickhouse::{
    Parameter,
    state::{Change, ClickHouseState, Snapshot},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

pub use crate::{
    error::DiscoveryError,
    task_profiles::discovery::{Embeddings, Language},
};

const PREFIX: &str = "company/skills/";
const WINDOW_DAYS: u64 = 7;
const PROJECTION_DAYS: u64 = 30;
const LEASE_MS: i64 = 900_000;
const BUDGET: Duration = Duration::from_secs(600);
pub const MAX_ATTEMPTS: u32 = 5;
const INPUT_CHARACTERS: u64 = 4_000;
const ESTIMATE_METHOD: &str = "Based on the sampled traces over seven days, assuming one skill load replaces each repeated explanation. Token counts are estimated from text length.";

#[derive(Clone, Debug, Deserialize)]
struct Session {
    reference: String,
    signature: String,
    id: String,
    team: String,
    users: Vec<String>,
    text: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Reason {
    TooFewSessions,
    TooFewInstructions,
    NoCohesiveCluster,
    NoAudienceMatch,
    EvidenceRemoved,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Example {
    trace_ref: String,
    trace_id: String,
    instruction: String,
    input_tokens: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Evidence {
    trace_count: usize,
    user_count: usize,
    team_count: usize,
    input_tokens: u64,
    examples: Vec<Example>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Estimate {
    tokens_per_30_days: u64,
    skill_tokens: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Skill {
    title: String,
    text: String,
    evidence: Evidence,
    token_estimate: Estimate,
    #[serde(default)]
    sources: Vec<(String, String)>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Draft {
    eligible_trace_count: usize,
    cluster_count: usize,
    reason: Option<Reason>,
    skill: Option<Skill>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Record {
    Running {
        owner: String,
        until: i64,
        attempts: u32,
    },
    Failed {
        attempts: u32,
        retry_at: i64,
        #[serde(default)]
        rate_limited: bool,
    },
    Ready {
        draft: Draft,
        #[serde(default)]
        audience_checked: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Attempt {
    Unconfigured,
    Ready,
    Busy,
    Waiting,
    Exhausted,
    Failed,
    Superseded,
}

/// The workspace, one team or one person: whoever a draft is for and the only source of its evidence.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Entity {
    pub user: String,
    pub team: String,
}

impl Entity {
    fn key(&self, date: NaiveDate) -> String {
        let id = |kind: &str, id: &str| {
            use sha2::{Digest, Sha256};
            let digest = Sha256::digest(id);
            format!(
                "{PREFIX}{date}/{kind}/{}",
                digest[..16]
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<String>()
            )
        };
        match (self.user.is_empty(), self.team.is_empty()) {
            (false, _) => id("user", &self.user),
            (true, false) => id("team", &self.team),
            (true, true) => format!("{PREFIX}{date}/workspace"),
        }
    }
}

fn window(date: NaiveDate) -> (NaiveDate, NaiveDate) {
    (
        date - chrono::Days::new(WINDOW_DAYS),
        date - chrono::Days::new(1),
    )
}

fn complete(config: &Config) -> bool {
    [
        &config.model,
        &config.embedding_model,
        &config.efficient_model,
        &config.smart_model,
    ]
    .iter()
    .all(|model| !model.is_empty())
}

pub(super) async fn audiences(
    state: &State,
    date: NaiveDate,
    search: &str,
) -> Result<Vec<Value>, Error> {
    let params = [
        ("start".into(), Parameter::Text(window(date).0.to_string())),
        ("end".into(), Parameter::Text(date.to_string())),
        ("search".into(), Parameter::Text(search.into())),
    ]
    .into();
    analysis::rows(state, include_str!("skills/audiences.sql"), &params).await
}

enum Claim {
    Held(Snapshot),
    Denied(Attempt),
}

fn next_attempt(record: Option<&Record>, owner: &str, now: i64) -> Result<u32, Attempt> {
    let (attempts, free) = match record {
        None => return Ok(1),
        Some(Record::Ready {
            audience_checked: true,
            ..
        }) => return Err(Attempt::Ready),
        Some(Record::Ready {
            audience_checked: false,
            ..
        }) => return Ok(1),
        Some(Record::Running {
            owner: holder,
            until,
            attempts,
        }) => {
            if holder == owner {
                return Ok(*attempts);
            }
            (*attempts, *until <= now)
        }
        Some(Record::Failed {
            attempts, retry_at, ..
        }) => (*attempts, *retry_at <= now),
    };
    if attempts >= MAX_ATTEMPTS {
        return Err(Attempt::Exhausted);
    }
    if !free {
        return Err(match record {
            Some(Record::Running { .. }) => Attempt::Busy,
            _ => Attempt::Waiting,
        });
    }
    Ok(attempts + 1)
}

async fn claim(store: &ClickHouseState, key: &str, owner: &str) -> Result<(Claim, u32), Error> {
    let previous = store.read(key).await?;
    let record: Option<Record> = serde_json::from_value(previous.value.clone())?;
    let now = Utc::now().timestamp_millis();
    let attempts = match next_attempt(record.as_ref(), owner, now) {
        Ok(attempts) => attempts,
        Err(denied) => return Ok((Claim::Denied(denied), 0)),
    };
    let value = serde_json::to_value(Record::Running {
        owner: owner.into(),
        until: now + LEASE_MS,
        attempts,
    })?;
    match store
        .commit(vec![Change {
            previous,
            value: value.clone(),
        }])
        .await
    {
        Err(litellm_storage_clickhouse::Error::StateConflict) => {
            return Ok((Claim::Denied(Attempt::Busy), 0));
        }
        outcome => outcome?,
    }
    let held = store.read(key).await?;
    Ok(if held.value == value {
        (Claim::Held(held), attempts)
    } else {
        (Claim::Denied(Attempt::Busy), 0)
    })
}

async fn sessions(
    state: &State,
    entity: &Entity,
    date: NaiveDate,
    since_ms: i64,
) -> Result<Vec<Session>, Error> {
    let params = [
        (
            "start".into(),
            Parameter::Text(format!("{} 00:00:00", window(date).0)),
        ),
        ("end".into(), Parameter::Text(format!("{date} 00:00:00"))),
        ("user".into(), Parameter::Text(entity.user.clone())),
        ("team".into(), Parameter::Text(entity.team.clone())),
        ("since".into(), Parameter::Integer(since_ms)),
        ("characters".into(), Parameter::Unsigned(INPUT_CHARACTERS)),
        ("limit".into(), Parameter::Unsigned(MAX_POINTS as u64)),
    ]
    .into();
    analysis::rows(state, include_str!("sessions.sql"), &params).await
}

/// Drafts the skill for one entity and UTC day. The day's state record is the lock: one caller
/// holds it while it works, and a ready record is never replaced.
pub async fn draft(
    state: &State,
    store: &ClickHouseState,
    language: &(impl Language + Decisions),
    embeddings: &impl Embeddings,
    entity: &Entity,
    date: NaiveDate,
    owner: &str,
) -> Result<Attempt, Error> {
    let setting = policy(store).await?;
    let (_, config) = configuration(store).await?;
    if !config.background_analysis || !setting.mode.company() || !complete(&config) {
        return Ok(Attempt::Unconfigured);
    }
    let key = entity.key(date);
    let (held, attempts) = match claim(store, &key, owner).await? {
        (Claim::Held(held), attempts) => (held, attempts),
        (Claim::Denied(denied), _) => return Ok(denied),
    };
    let work = async {
        let sessions = sessions(state, entity, date, setting.company_since_ms)
            .await
            .map_err(|_| DiscoveryError::StateUnavailable)?;
        discovery::compose(language, embeddings, &config, entity, sessions).await
    };
    let outcome = tokio::time::timeout(BUDGET, work)
        .await
        .unwrap_or(Err(DiscoveryError::TimedOut));
    let (record, attempt) = match outcome {
        Ok(draft) => (
            Record::Ready {
                draft,
                audience_checked: true,
            },
            Attempt::Ready,
        ),
        Err(error) => {
            let retry_after = match error {
                DiscoveryError::RateLimited(hint) => Some(hint.unwrap_or(0)),
                DiscoveryError::Embedding(crate::error::EmbedError::Rejected(429)) => Some(0),
                _ => None,
            };
            let delay_ms = i64::try_from(retry_after.unwrap_or(0))
                .unwrap_or(i64::MAX)
                .saturating_mul(1000)
                .max(analysis::retry_delay_ms(attempts));
            tracing::warn!(%error, attempts, "Potential skill draft failed");
            (
                Record::Failed {
                    attempts: attempts.saturating_sub(u32::from(retry_after.is_some())),
                    retry_at: Utc::now().timestamp_millis().saturating_add(delay_ms),
                    rate_limited: retry_after.is_some(),
                },
                Attempt::Failed,
            )
        }
    };
    match store
        .commit(vec![Change {
            previous: held,
            value: serde_json::to_value(record)?,
        }])
        .await
    {
        Ok(()) => Ok(attempt),
        Err(litellm_storage_clickhouse::Error::StateConflict) => Ok(Attempt::Superseded),
        Err(error) => Err(error.into()),
    }
}

async fn evidence_available(
    state: &State,
    record: Option<&Record>,
    since_ms: i64,
) -> Result<bool, Error> {
    let Some(Record::Ready {
        draft,
        audience_checked: true,
    }) = record
    else {
        return Ok(false);
    };
    let Some(skill) = &draft.skill else {
        return Ok(false);
    };
    if skill.sources.is_empty() {
        return Ok(false);
    }
    #[derive(Deserialize)]
    struct Count {
        matching: usize,
    }
    let (ids, signatures) = skill.sources.iter().cloned().unzip();
    let params = [
        ("ids".into(), Parameter::Strings(ids)),
        ("signatures".into(), Parameter::Strings(signatures)),
        ("since".into(), Parameter::Integer(since_ms)),
    ]
    .into();
    let rows: Vec<Count> = analysis::rows(state, include_str!("supporting.sql"), &params).await?;
    Ok(rows
        .first()
        .is_some_and(|row| row.matching == skill.sources.len()))
}

fn view(
    date: NaiveDate,
    configured: bool,
    enabled: bool,
    record: Option<Record>,
    evidence_available: bool,
) -> Result<Value, Error> {
    let (start, end) = window(date);
    let today = Utc::now().date_naive();
    let status = match (&record, configured) {
        (
            Some(Record::Ready {
                audience_checked: true,
                ..
            }),
            _,
        ) => "ready",
        (Some(Record::Running { .. } | Record::Failed { .. }), _) if date < today => "failed",
        _ if date < today => "unavailable",
        (_, false) => "unconfigured",
        _ if !enabled => "paused",
        (None | Some(Record::Ready { .. }), _) => "pending",
        (Some(Record::Running { .. }), _) => "running",
        (Some(Record::Failed { .. }), _) => "failed",
    };
    let retrying = date == today
        && configured
        && enabled
        && matches!(record, Some(Record::Failed { attempts, .. }) if attempts < MAX_ATTEMPTS);
    let mut body = json!({
        "date": date, "status": status, "retrying": retrying, "window": {"start": start, "end": end},
        "eligible_trace_count": 0, "cluster_count": 0, "reason": null, "skill": null,
    });
    if retrying
        && matches!(
            record,
            Some(Record::Failed {
                rate_limited: true,
                ..
            })
        )
    {
        body["reason"] = json!("rate_limited");
    }
    let Some(Record::Ready {
        draft,
        audience_checked: true,
    }) = record
    else {
        return Ok(body);
    };
    body["eligible_trace_count"] = json!(draft.eligible_trace_count);
    body["cluster_count"] = json!(draft.cluster_count);
    body["reason"] = json!(draft.reason);
    if let Some(skill) = draft.skill {
        if !evidence_available {
            body["reason"] = json!(Reason::EvidenceRemoved);
            return Ok(body);
        }
        let net_tokens = ((skill.evidence.input_tokens as i64)
            - (skill.token_estimate.skill_tokens * skill.evidence.trace_count as u64) as i64)
            * PROJECTION_DAYS as i64
            / WINDOW_DAYS as i64;
        let mut evidence = serde_json::to_value(skill.evidence)?;
        evidence["kind"] = json!("observed");
        let mut estimate = serde_json::to_value(skill.token_estimate)?;
        estimate["kind"] = json!("estimated");
        estimate["net_tokens_per_30_days"] = json!(net_tokens);
        estimate["method"] = json!(ESTIMATE_METHOD);
        body["skill"] = json!({"title": skill.title, "text": skill.text, "evidence": evidence, "token_estimate": estimate});
    }
    Ok(body)
}

fn available(models: &Models, config: &Config) -> bool {
    let chat = models.analysis().models();
    (chat.contains(&config.model) || models.evaluation().models().contains(&config.model))
        && chat.contains(&config.efficient_model)
        && chat.contains(&config.smart_model)
        && models.embedding_models().contains(&config.embedding_model)
}

/// Reads an entity's draft for a day. Today's draft for a team or a person is started here, the
/// first time someone allowed to see that scope asks for it, so the daily worker only ever
/// drafts the workspace.
pub(super) async fn read(
    state: std::sync::Arc<State>,
    store: &ClickHouseState,
    models: &Models,
    entity: Entity,
    date: NaiveDate,
) -> Result<Value, Error> {
    let (_, config) = configuration(store).await?;
    let setting = policy(store).await?;
    let configured = setting.mode.company() && complete(&config);
    let stored = store.read(&entity.key(date)).await?;
    let record: Option<Record> = serde_json::from_value(stored.value)?;
    let has_evidence =
        evidence_available(&state, record.as_ref(), setting.company_since_ms).await?;
    let now = Utc::now();
    if configured
        && config.background_analysis
        && date == now.date_naive()
        && entity != Entity::default()
        && available(models, &config)
        && next_attempt(record.as_ref(), "", now.timestamp_millis()).is_ok()
    {
        let (store, models) = (store.clone(), models.clone());
        tokio::spawn(async move {
            let gateway = Gateway(&models);
            let owner = uuid::Uuid::new_v4().to_string();
            if draft(&state, &store, &gateway, &gateway, &entity, date, &owner)
                .await
                .is_err()
            {
                tracing::warn!("Potential skill draft could not be recorded");
            }
        });
    }
    view(
        date,
        configured,
        config.background_analysis,
        record,
        has_evidence,
    )
}

struct Gateway<'a>(&'a Models);

impl Decisions for Gateway<'_> {
    async fn complete(&self, request: &DecisionRequest) -> Result<Value, DecisionsError> {
        crate::signals::SignalModels {
            analysis: self.0.analysis(),
            evaluation: self.0.evaluation(),
        }
        .complete(request)
        .await
    }
}

impl Language for Gateway<'_> {
    async fn complete(&self, model: &str, prompt: String) -> Result<String, DiscoveryError> {
        let analysis = self.0.analysis();
        let prepared = analysis
            .prepare(
                model,
                &ModelRequest {
                    messages: Vec::new(),
                    prompt: ModelRequestPrompt::try_from(prompt.as_str())
                        .map_err(|_| DiscoveryError::InvalidReply("prompt"))?,
                    purpose: ModelRequestPurpose::Cluster,
                },
            )
            .await
            .map_err(|_| DiscoveryError::Unconfigured("language"))?;
        if prepared.context_exceeded {
            return Err(DiscoveryError::Provider("language"));
        }
        analysis
            .complete_with_gateway_metadata(&prepared, &gateway::InternalMetadata::new())
            .await
            .map(|completion| completion.result.content)
            .map_err(|error| match error {
                lens_analysis::Error::Provider {
                    status: 429,
                    retry_after,
                    ..
                } => DiscoveryError::RateLimited(retry_after),
                _ => DiscoveryError::Provider("language"),
            })
    }
}

impl Embeddings for Gateway<'_> {
    async fn embed(&self, model: &str, texts: &[String]) -> Result<Vec<Vec<f32>>, DiscoveryError> {
        let connection = self
            .0
            .connection()
            .ok_or(DiscoveryError::Unconfigured("embedding"))?;
        Ok(gateway::embed(&self.0.client(), &connection, model, texts).await?)
    }
}

impl CompanyWorker {
    async fn draft_today(&self, owner: &str) -> Result<Attempt, Error> {
        let (_, config) = configuration(&self.store).await?;
        if !available(&self.models, &config) {
            return Ok(Attempt::Unconfigured);
        }
        let gateway = Gateway(&self.models);
        let today = Utc::now().date_naive();
        draft(
            &self.state,
            &self.store,
            &gateway,
            &gateway,
            &Entity::default(),
            today,
            owner,
        )
        .await
    }

    pub async fn draft_skills(self) {
        let owner = uuid::Uuid::new_v4().to_string();
        let mut settings = self.wake.listen();
        loop {
            let delay = match self.draft_today(&owner).await {
                Ok(Attempt::Failed | Attempt::Busy | Attempt::Waiting | Attempt::Superseded) => 60,
                Ok(Attempt::Ready | Attempt::Exhausted | Attempt::Unconfigured) => 600,
                Err(_) => {
                    tracing::warn!("Potential skill drafting will retry");
                    60
                }
            };
            tokio::select! {
                _ = settings.changed() => {},
                () = tokio::time::sleep(Duration::from_secs(delay)) => {},
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    fn running(owner: &str, until: i64, attempts: u32) -> Option<Record> {
        Some(Record::Running {
            owner: owner.into(),
            until,
            attempts,
        })
    }

    fn failed(attempts: u32, retry_at: i64) -> Option<Record> {
        Some(Record::Failed {
            attempts,
            retry_at,
            rate_limited: false,
        })
    }

    #[rstest]
    #[case::first(None, Ok(1))]
    #[case::held_by_another(running("other", 200, 1), Err(Attempt::Busy))]
    #[case::held_by_this_worker(running("me", 200, 2), Ok(2))]
    #[case::abandoned(running("other", 100, 1), Ok(2))]
    #[case::backing_off(failed(1, 101), Err(Attempt::Waiting))]
    #[case::due(failed(1, 100), Ok(2))]
    #[case::out_of_attempts(failed(MAX_ATTEMPTS, 0), Err(Attempt::Exhausted))]
    #[case::abandoned_last_attempt(running("other", 0, MAX_ATTEMPTS), Err(Attempt::Exhausted))]
    fn a_day_is_claimed_by_one_worker_and_retried_with_backoff(
        #[case] record: Option<Record>,
        #[case] expected: Result<u32, Attempt>,
    ) {
        assert_eq!(next_attempt(record.as_ref(), "me", 100), expected);
    }
}
