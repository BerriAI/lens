use super::{CompanyWorker, Config, analysis, configuration, policy};
use crate::{Error, State, gateway::Models, task_profiles::gateway};
use chrono::{NaiveDate, Utc};
use lens_contract::worker::{ModelRequest, ModelRequestPrompt, ModelRequestPurpose};
use lens_profiles::clustering::{self, MAX_POINTS, MIN_POINTS};
use litellm_storage_clickhouse::{
    Parameter,
    state::{Change, ClickHouseState, Snapshot},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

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
const EXTRACT_BATCH: usize = 10;
const INSTRUCTION_CHARACTERS: std::ops::RangeInclusive<usize> = 24..=800;
const MIN_CLUSTER: usize = 5;
const MIN_COHESION: f64 = 0.75;
const AUTHORING_EXAMPLES: usize = 12;
const EVIDENCE_EXAMPLES: usize = 5;
const SUPPORTING_EXAMPLES: usize = AUTHORING_EXAMPLES;
const SKILL_CHARACTERS: usize = 20_000;
const ASSUMPTIONS: [&str; 5] = [
    "Token counts are approximations: characters divided by 4, rounded up, with no tokenizer.",
    "Observed tokens count only the quoted instruction in each supporting session of the 7 day window.",
    "People keep repeating the instruction at the observed rate, so window totals are scaled by 30/7.",
    "With the skill, nobody types the instruction again and the agent loads the whole skill once in each of those sessions.",
    "Net savings are the avoided instruction tokens minus the skill loading tokens and can be negative.",
];

const EXTRACT_PROMPT: &str = "Each numbered item is what one person typed to an AI agent in one session.
For every item, find the standing instruction the person had to explain: a convention, preference, procedure or piece of background the agent would need again in later sessions.
Copy that instruction word for word from the item, as one contiguous passage of at most 600 characters. Never paraphrase, merge or correct it.
Use an empty string when the item only describes a one-off task.

Reply with only a JSON object {\"instructions\": [...]} holding one string per item, in the same order.

Items:
";

const AUTHOR_PROMPT: &str = "Several people gave an AI agent the same kind of instruction in separate sessions. Their instructions are numbered below.
Write one SKILL.md that teaches the agent this once, so nobody has to explain it again.

Rules:
- Start with YAML front matter between two --- lines holding name (lowercase words joined by hyphens, at most 64 characters) and description (one sentence saying when to use the skill).
- Follow with short imperative steps the agent can act on. Keep only what the instructions agree on.
- Never include names of people, companies, repositories or files, and never include credentials, addresses or identifiers.
- Reply with only the SKILL.md text.

Instructions:
";

#[derive(Clone, Debug, Deserialize)]
struct Session {
    reference: String,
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
    NotDrafted,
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
    skill_tokens: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Skill {
    title: String,
    text: String,
    evidence: Evidence,
    token_estimate: Estimate,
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
    },
    Ready {
        draft: Draft,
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

fn tokens(text: &str) -> u64 {
    (text.chars().count() as u64).div_ceil(4)
}

fn squashed(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn json_object(reply: &str) -> &str {
    match (reply.find('{'), reply.rfind('}')) {
        (Some(start), Some(end)) if end > start => &reply[start..=end],
        _ => reply,
    }
}

fn observed(text: &str, quote: &str) -> Option<String> {
    let quote = squashed(quote);
    (INSTRUCTION_CHARACTERS.contains(&quote.chars().count()) && squashed(text).contains(&quote))
        .then_some(quote)
}

async fn instructions(
    language: &impl Language,
    model: &str,
    sessions: &[Session],
) -> Result<Vec<Option<String>>, DiscoveryError> {
    #[derive(Deserialize)]
    struct Reply {
        instructions: Vec<String>,
    }
    let mut found = Vec::with_capacity(sessions.len());
    for batch in sessions.chunks(EXTRACT_BATCH) {
        let items: Vec<String> = batch
            .iter()
            .enumerate()
            .map(|(index, session)| {
                format!(
                    "{index}. {}",
                    serde_json::to_string(&session.text).unwrap_or_default()
                )
            })
            .collect();
        let reply = language
            .complete(model, format!("{EXTRACT_PROMPT}{}", items.join("\n")))
            .await?;
        let reply = serde_json::from_str::<Reply>(json_object(&reply))
            .ok()
            .filter(|reply| reply.instructions.len() == batch.len())
            .ok_or(DiscoveryError::InvalidReply("efficient"))?;
        found.extend(
            batch
                .iter()
                .zip(&reply.instructions)
                .map(|(session, quote)| observed(&session.text, quote)),
        );
    }
    Ok(found)
}

async fn embedded(
    embeddings: &impl Embeddings,
    model: &str,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, DiscoveryError> {
    let mut vectors = Vec::with_capacity(texts.len());
    for batch in texts.chunks(gateway::EMBED_BATCH) {
        let reply = embeddings.embed(model, batch).await?;
        if reply.len() != batch.len() {
            return Err(crate::error::EmbedError::InvalidReply.into());
        }
        vectors.extend(reply);
    }
    Ok(vectors)
}

fn similarities(vectors: &[&Vec<f32>]) -> Vec<f64> {
    let unit = |vector: &[f64]| {
        let norm = vector.iter().map(|value| value * value).sum::<f64>().sqrt();
        vector
            .iter()
            .map(|value| if norm > 0.0 { value / norm } else { 0.0 })
            .collect::<Vec<_>>()
    };
    let units: Vec<Vec<f64>> = vectors
        .iter()
        .map(|vector| {
            unit(
                &vector
                    .iter()
                    .map(|value| f64::from(*value))
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    let width = units.first().map_or(0, Vec::len);
    let centroid = unit(
        &(0..width)
            .map(|axis| units.iter().map(|vector| vector[axis]).sum::<f64>())
            .collect::<Vec<_>>(),
    );
    units
        .iter()
        .map(|vector| vector.iter().zip(&centroid).map(|(a, b)| a * b).sum())
        .collect()
}

fn selected(labels: &[Option<usize>], vectors: &[Vec<f32>]) -> Option<Vec<(usize, f64)>> {
    let mut clusters: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (index, label) in labels.iter().enumerate() {
        if let Some(label) = label {
            clusters.entry(*label).or_default().push(index);
        }
    }
    clusters
        .into_values()
        .filter(|members| members.len() >= MIN_CLUSTER)
        .filter_map(|members| {
            let alike = similarities(
                &members
                    .iter()
                    .map(|index| &vectors[*index])
                    .collect::<Vec<_>>(),
            );
            let cohesion = alike.iter().sum::<f64>() / alike.len() as f64;
            (cohesion >= MIN_COHESION).then(|| {
                let mut ranked: Vec<(usize, f64)> = members.into_iter().zip(alike).collect();
                ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
                (ranked.len() as f64 * cohesion, ranked)
            })
        })
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .map(|(_, ranked)| ranked)
}

fn skill_text(reply: &str) -> Option<(String, String)> {
    let text = reply.trim();
    let (front, body) = text.strip_prefix("---")?.split_once("\n---")?;
    let field = |name: &str| {
        front
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .map(|value| value.trim().trim_matches(['"', '\'']))
            .filter(|value| !value.is_empty())
    };
    let name = field("name:")?;
    field("description:")?;
    let mut title = name.replace(['-', '_'], " ");
    if let Some(first) = title.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    (!body.trim().is_empty() && text.chars().count() <= SKILL_CHARACTERS)
        .then(|| (title, text.to_owned()))
}

async fn compose(
    language: &impl Language,
    embeddings: &impl Embeddings,
    config: &Config,
    sessions: Vec<Session>,
) -> Result<Draft, DiscoveryError> {
    let empty = |cluster_count, reason| Draft {
        eligible_trace_count: sessions.len(),
        cluster_count,
        reason: Some(reason),
        skill: None,
    };
    if sessions.len() < MIN_POINTS {
        return Ok(empty(0, Reason::TooFewSessions));
    }
    let quotes: Vec<(usize, String)> = instructions(language, &config.efficient_model, &sessions)
        .await?
        .into_iter()
        .enumerate()
        .filter_map(|(index, quote)| Some((index, quote?)))
        .collect();
    if quotes.len() < MIN_POINTS {
        return Ok(empty(0, Reason::TooFewInstructions));
    }
    let texts: Vec<String> = quotes.iter().map(|(_, quote)| quote.clone()).collect();
    let vectors = embedded(embeddings, &config.embedding_model, &texts).await?;
    let layout = clustering::cluster(&vectors).map_err(|_| DiscoveryError::Clustering)?;
    let cluster_count = layout
        .labels
        .iter()
        .flatten()
        .collect::<BTreeSet<_>>()
        .len();
    let Some(ranked) = selected(&layout.labels, &vectors) else {
        return Ok(empty(cluster_count, Reason::NoCohesiveCluster));
    };
    let chosen: Vec<(&Session, &str)> = ranked
        .iter()
        .map(|(position, _)| {
            let (index, quote) = &quotes[*position];
            (&sessions[*index], quote.as_str())
        })
        .collect();
    let numbered: Vec<String> = chosen
        .iter()
        .take(AUTHORING_EXAMPLES)
        .enumerate()
        .map(|(index, (_, quote))| {
            format!(
                "{index}. {}",
                serde_json::to_string(quote).unwrap_or_default()
            )
        })
        .collect();
    let reply = language
        .complete(
            &config.smart_model,
            format!("{AUTHOR_PROMPT}{}", numbered.join("\n")),
        )
        .await?;
    let (title, text) = skill_text(&reply).ok_or(DiscoveryError::InvalidReply("smart"))?;
    let input_tokens: u64 = chosen.iter().map(|(_, quote)| tokens(quote)).sum();
    let evidence = Evidence {
        trace_count: chosen.len(),
        user_count: chosen
            .iter()
            .flat_map(|(session, _)| &session.users)
            .collect::<BTreeSet<_>>()
            .len(),
        team_count: chosen
            .iter()
            .map(|(session, _)| &session.team)
            .collect::<BTreeSet<_>>()
            .len(),
        input_tokens,
        examples: chosen
            .iter()
            .take(SUPPORTING_EXAMPLES)
            .map(|(session, quote)| Example {
                trace_ref: session.reference.clone(),
                trace_id: session.id.clone(),
                instruction: (*quote).to_owned(),
                input_tokens: tokens(quote),
            })
            .collect(),
    };
    Ok(Draft {
        eligible_trace_count: sessions.len(),
        cluster_count,
        reason: None,
        skill: Some(Skill {
            token_estimate: Estimate {
                skill_tokens: tokens(&text),
            },
            title,
            text,
            evidence,
        }),
    })
}

enum Claim {
    Held(Snapshot),
    Denied(Attempt),
}

fn next_attempt(record: Option<&Record>, owner: &str, now: i64) -> Result<u32, Attempt> {
    let (attempts, free) = match record {
        None => return Ok(1),
        Some(Record::Ready { .. }) => return Err(Attempt::Ready),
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
        Some(Record::Failed { attempts, retry_at }) => (*attempts, *retry_at <= now),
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

pub async fn draft(
    state: &State,
    store: &ClickHouseState,
    language: &impl Language,
    embeddings: &impl Embeddings,
    entity: &Entity,
    date: NaiveDate,
    owner: &str,
) -> Result<Attempt, Error> {
    let setting = policy(store).await?;
    let (_, config) = configuration(store).await?;
    if !setting.mode.company() || !complete(&config) {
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
        compose(language, embeddings, &config, sessions).await
    };
    let outcome = tokio::time::timeout(BUDGET, work)
        .await
        .unwrap_or(Err(DiscoveryError::TimedOut));
    let (record, attempt) = match outcome {
        Ok(draft) => (Record::Ready { draft }, Attempt::Ready),
        Err(error) => {
            tracing::warn!(%error, attempts, "Potential skill draft failed");
            (
                Record::Failed {
                    attempts,
                    retry_at: Utc::now().timestamp_millis() + analysis::retry_delay_ms(attempts),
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

fn estimate(evidence: &Evidence, skill_tokens: u64) -> Value {
    let scaled = |value: u64| value * PROJECTION_DAYS / WINDOW_DAYS;
    let sessions = scaled(evidence.trace_count as u64);
    let avoided = scaled(evidence.input_tokens);
    let loading = skill_tokens * sessions;
    json!({
        "kind": "estimated",
        "window_days": WINDOW_DAYS,
        "projection_days": PROJECTION_DAYS,
        "sessions_per_30_days": sessions,
        "avoided_tokens_per_30_days": avoided,
        "skill_tokens": skill_tokens,
        "loading_tokens_per_30_days": loading,
        "tokens_per_30_days": i128::from(avoided) - i128::from(loading),
        "assumptions": ASSUMPTIONS,
    })
}

fn view(
    date: NaiveDate,
    today: NaiveDate,
    configured: bool,
    record: Option<Record>,
    supporting: &BTreeSet<String>,
) -> Result<Value, Error> {
    let (start, end) = window(date);
    let status = match (&record, configured) {
        (Some(Record::Ready { .. }), _) => "ready",
        _ if date < today => "ready",
        (_, false) => "unconfigured",
        (None, _) => "pending",
        (Some(Record::Running { .. }), _) => "running",
        (Some(Record::Failed { .. }), _) => "failed",
    };
    let mut body = json!({
        "date": date, "status": status, "window": {"start": start, "end": end},
        "eligible_trace_count": 0, "cluster_count": 0, "reason": null, "skill": null,
    });
    let Some(Record::Ready { draft }) = record else {
        if date < today {
            body["reason"] = json!(Reason::NotDrafted);
        }
        return Ok(body);
    };
    body["eligible_trace_count"] = json!(draft.eligible_trace_count);
    body["cluster_count"] = json!(draft.cluster_count);
    body["reason"] = json!(draft.reason);
    let Some(skill) = draft.skill else {
        return Ok(body);
    };
    let stored = skill.evidence.examples.len();
    let examples: Vec<&Example> = skill
        .evidence
        .examples
        .iter()
        .filter(|example| supporting.contains(&example.trace_ref))
        .collect();
    if examples.len() < stored.min(MIN_CLUSTER) {
        body["reason"] = json!(Reason::EvidenceRemoved);
        return Ok(body);
    }
    body["skill"] = json!({
        "title": skill.title,
        "text": skill.text,
        "evidence": {
            "kind": "observed",
            "trace_count": skill.evidence.trace_count,
            "user_count": skill.evidence.user_count,
            "team_count": skill.evidence.team_count,
            "input_tokens": skill.evidence.input_tokens,
            "examples": examples.iter().take(EVIDENCE_EXAMPLES).collect::<Vec<_>>(),
        },
        "token_estimate": estimate(&skill.evidence, skill.token_estimate.skill_tokens),
    });
    Ok(body)
}

async fn supporting(
    state: &State,
    entity: &Entity,
    since_ms: i64,
    record: Option<&Record>,
) -> Result<BTreeSet<String>, Error> {
    #[derive(Deserialize)]
    struct Row {
        reference: String,
    }
    let Some(Record::Ready {
        draft: Draft {
            skill: Some(skill), ..
        },
    }) = record
    else {
        return Ok(BTreeSet::new());
    };
    let references = skill
        .evidence
        .examples
        .iter()
        .map(|example| example.trace_ref.clone())
        .collect();
    let params = [
        ("references".into(), Parameter::Strings(references)),
        ("user".into(), Parameter::Text(entity.user.clone())),
        ("team".into(), Parameter::Text(entity.team.clone())),
        ("since".into(), Parameter::Integer(since_ms)),
    ]
    .into();
    let rows: Vec<Row> = analysis::rows(state, include_str!("supporting.sql"), &params).await?;
    Ok(rows.into_iter().map(|row| row.reference).collect())
}

fn available(models: &Models, config: &Config) -> bool {
    let chat = models.analysis().models();
    chat.contains(&config.efficient_model)
        && chat.contains(&config.smart_model)
        && models.embedding_models().contains(&config.embedding_model)
}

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
    let supporting = supporting(&state, &entity, setting.company_since_ms, record.as_ref()).await?;
    let now = Utc::now();
    if configured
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
    view(date, now.date_naive(), configured, record, &supporting)
}

struct Gateway<'a>(&'a Models);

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
            .map_err(|_| DiscoveryError::Provider("language"))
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

    const TYPED: &str = "Always run the checks\n  before shipping anything. Then fix item 4.";

    #[rstest]
    #[case::verbatim("Always run the checks before shipping anything.", true)]
    #[case::reflowed("Always run the   checks\nbefore shipping anything.", true)]
    #[case::paraphrased("Run every check before you ship anything at all.", false)]
    #[case::too_short("Always run the checks", false)]
    #[case::empty("", false)]
    fn only_passages_the_person_typed_count_as_evidence(#[case] quote: &str, #[case] kept: bool) {
        assert_eq!(observed(TYPED, quote).is_some(), kept);
    }

    #[rstest]
    #[case::complete(
        "---\nname: release-checklist\ndescription: Use before shipping.\n---\nRun the checks.",
        Some("Release checklist")
    )]
    #[case::quoted_name(
        "---\nname: \"code_review\"\ndescription: Use on reviews.\n---\nAsk twice.",
        Some("Code review")
    )]
    #[case::no_description("---\nname: release-checklist\n---\nRun the checks.", None)]
    #[case::no_name("---\ndescription: Use before shipping.\n---\nRun the checks.", None)]
    #[case::no_steps(
        "---\nname: release-checklist\ndescription: Use before shipping.\n---\n",
        None
    )]
    #[case::no_front_matter("Run the checks.", None)]
    fn a_skill_needs_named_front_matter_and_instructions(
        #[case] reply: &str,
        #[case] title: Option<&str>,
    ) {
        assert_eq!(skill_text(reply).map(|(title, _)| title).as_deref(), title);
    }

    fn running(owner: &str, until: i64, attempts: u32) -> Option<Record> {
        Some(Record::Running {
            owner: owner.into(),
            until,
            attempts,
        })
    }

    fn failed(attempts: u32, retry_at: i64) -> Option<Record> {
        Some(Record::Failed { attempts, retry_at })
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

    fn group(axis: usize, size: usize, spread: f32) -> Vec<Vec<f32>> {
        (0..size)
            .map(|index| {
                let mut vector = vec![0.0; 6];
                vector[axis] = 1.0;
                vector[(axis + 1 + index % 5) % 6] += spread;
                vector
            })
            .collect()
    }

    #[rstest]
    #[case::larger_tight_group(group(0, 6, 0.1), group(3, 9, 0.1), Some(9))]
    #[case::scattered_group_loses(group(0, 6, 0.1), group(3, 9, 2.0), Some(6))]
    #[case::too_small(group(0, 4, 0.1), group(3, 4, 0.1), None)]
    fn the_selected_cluster_is_large_and_cohesive(
        #[case] first: Vec<Vec<f32>>,
        #[case] second: Vec<Vec<f32>>,
        #[case] size: Option<usize>,
    ) {
        let labels: Vec<Option<usize>> = std::iter::repeat_n(Some(0), first.len())
            .chain(std::iter::repeat_n(Some(1), second.len()))
            .chain([None])
            .collect();
        let vectors = [first, second, vec![vec![1.0; 6]]].concat();

        let chosen = selected(&labels, &vectors);

        assert_eq!(chosen.map(|members| members.len()), size);
    }
}
