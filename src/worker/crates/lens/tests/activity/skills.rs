use super::company::{insert, read, span};
use super::support::{ADMIN, Database, Server, database, delegated};
use lens_contract::auth::{Identity, Role};
use litellm_lens::{
    SourceReader, company,
    company::skills::{Attempt, DiscoveryError, Embeddings, Entity, Language, draft},
};
use litellm_storage_clickhouse::state::Change;
use rstest::rstest;
use serde_json::{Value, json};
use std::{
    sync::atomic::{AtomicU32, Ordering},
    time::Duration,
};

const SKILL: &str = "---\nname: release-checklist\ndescription: Use before shipping a change.\n---\n1. Run the checks.\n2. Ask for a second reviewer.\n";
const RELEASE: &str = "Always run the full checks and ask for a second reviewer before shipping.";
const STYLE: &str = "Always write summaries as three short sentences in plain words.";

#[derive(Default)]
struct Models {
    failures: AtomicU32,
    efficient: AtomicU32,
    smart: AtomicU32,
    embedded: AtomicU32,
}

impl Language for Models {
    async fn complete(&self, model: &str, prompt: String) -> Result<String, DiscoveryError> {
        tokio::time::sleep(Duration::from_millis(200)).await;
        if self
            .failures
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                left.checked_sub(1)
            })
            .is_ok()
        {
            return Err(DiscoveryError::Provider("language"));
        }
        if model == "smart" {
            self.smart.fetch_add(1, Ordering::SeqCst);
            return Ok(SKILL.into());
        }
        self.efficient.fetch_add(1, Ordering::SeqCst);
        let items = prompt.split_once("Items:\n").unwrap().1;
        let instructions: Vec<String> = items
            .lines()
            .map(|line| {
                let text: String = serde_json::from_str(line.split_once(". ").unwrap().1).unwrap();
                text.split_once(" Then ")
                    .map(|(instruction, _)| instruction.to_owned())
                    .unwrap_or_default()
            })
            .collect();
        Ok(json!({ "instructions": instructions }).to_string())
    }
}

impl Embeddings for Models {
    async fn embed(&self, _: &str, texts: &[String]) -> Result<Vec<Vec<f32>>, DiscoveryError> {
        self.embedded
            .fetch_add(texts.len() as u32, Ordering::SeqCst);
        Ok(texts
            .iter()
            .enumerate()
            .map(|(index, text)| {
                let mut vector = vec![0.02 * (index % 7) as f32; 8];
                vector[if text.contains("checks") { 0 } else { 4 }] = 1.0;
                vector
            })
            .collect())
    }
}

fn trace(number: usize) -> String {
    format!("{number:032x}")
}

async fn workspace(database: &Database, models: Value) -> Server {
    company::initialize(&database.sessions, &SourceReader(database.state.clone()))
        .await
        .unwrap();
    let server = database.serve(false).await;
    let (_, experience) = read(&server, ADMIN, "/lens/workspace/experience").await;
    let enabled = server
        .client
        .put(server.url.join("/lens/workspace/experience").unwrap())
        .bearer_auth(ADMIN)
        .json(&json!({"mode":"company","revision":experience["revision"],"backfill":true}))
        .send()
        .await
        .unwrap();
    assert_eq!(enabled.status(), 204);
    let mut config = json!({"categories": [], "signals": []});
    config
        .as_object_mut()
        .unwrap()
        .extend(models.as_object().unwrap().clone());
    let previous = database.sessions.read("company/config").await.unwrap();
    database
        .sessions
        .commit(vec![Change {
            previous,
            value: config,
        }])
        .await
        .unwrap();
    server
}

fn configured() -> Value {
    json!({"model":"decision","embedding_model":"embedding","efficient_model":"efficient","smart_model":"smart"})
}

/// Twelve sessions repeat the release instruction across two people in engineering, and twelve
/// repeat the style instruction from one person in design.
async fn sessions(database: &Database, day: chrono::NaiveDate) {
    let rows: Vec<Value> = (0..24)
        .flat_map(|number| {
            let (team, user, instruction) = match number {
                0..6 => ("engineering", "owner", RELEASE),
                6..12 => ("engineering", "colleague", RELEASE),
                _ => ("design", "designer", STYLE),
            };
            let at = |second: u8| format!("{day} 12:{number:02}:{second:02}");
            let input = json!({"messages":[
                {"role":"system","content":"synthetic system prompt"},
                {"role":"user","content":format!("{instruction} Then finish chore number {number}.")},
            ]});
            [
                span(&trace(number), user, &at(0), 0, json!({"TeamId": team})),
                span(
                    &trace(number),
                    user,
                    &at(1),
                    1,
                    json!({"TeamId": team, "Input": input.to_string(),
                           "SpanAttributes": {"gen_ai.operation.name": "chat"}}),
                ),
            ]
        })
        .collect();
    insert(database, "otel_traces", &rows).await;
}

async fn attempt(database: &Database, models: &Models, entity: &Entity, owner: &str) -> Attempt {
    draft(
        &database.state,
        &database.sessions,
        models,
        models,
        entity,
        chrono::Utc::now().date_naive(),
        owner,
    )
    .await
    .unwrap()
}

fn member(user: &str) -> String {
    delegated(Identity {
        user_id: Some(user.into()),
        user_role: Role::InternalUser,
        team_id: Some("engineering".into()),
        ..Default::default()
    })
}

#[rstest]
#[tokio::test]
async fn a_workspace_gets_one_daily_draft_with_observed_evidence_apart_from_the_estimate(
    #[future(awt)] database: Database,
) {
    let server = workspace(&database, configured()).await;
    let today = chrono::Utc::now().date_naive();
    sessions(&database, today.pred_opt().unwrap()).await;
    let models = Models::default();

    assert_eq!(
        attempt(&database, &models, &Entity::default(), "first").await,
        Attempt::Ready
    );
    assert_eq!(
        attempt(&database, &models, &Entity::default(), "second").await,
        Attempt::Ready
    );
    assert_eq!(models.smart.load(Ordering::SeqCst), 1);

    let (status, body) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(status, 200);
    assert_eq!(body["status"], "ready");
    assert_eq!(body["date"], today.to_string());
    assert_eq!(body["eligible_trace_count"], 24);
    assert_eq!(body["cluster_count"], 2);
    assert_eq!(body["reason"], Value::Null);
    let skill = &body["skill"];
    assert_eq!(skill["title"], "Release checklist");
    assert_eq!(skill["text"], SKILL.trim());
    let evidence = &skill["evidence"];
    assert_eq!(evidence["kind"], "observed");
    assert_eq!(evidence["trace_count"], 12);
    let tokens = (evidence["trace_count"].as_u64().unwrap())
        * (evidence["examples"][0]["instruction"]
            .as_str()
            .unwrap()
            .chars()
            .count() as u64)
            .div_ceil(4);
    assert_eq!(evidence["input_tokens"], tokens);
    let example = &evidence["examples"][0];
    let quoted = example["instruction"].as_str().unwrap();
    assert!([RELEASE, STYLE].contains(&quoted));
    let (team, users, teams) = if quoted == RELEASE {
        ("engineering", 2, 1)
    } else {
        ("design", 1, 1)
    };
    assert_eq!(evidence["user_count"], users);
    assert_eq!(evidence["team_count"], teams);
    let id = example["trace_id"].as_str().unwrap();
    let digest = <sha2::Sha256 as sha2::Digest>::digest(format!("{team}\0key\0{id}"));
    let expected: String = digest.iter().map(|byte| format!("{byte:02X}")).collect();
    assert_eq!(example["trace_ref"], expected);
    assert_eq!(
        example["input_tokens"],
        (quoted.chars().count() as u64).div_ceil(4)
    );
    let estimate = &skill["token_estimate"];
    assert_eq!(estimate["kind"], "estimated");
    assert_eq!(estimate["tokens_per_30_days"], tokens * 30 / 7);
    assert_eq!(
        estimate["skill_tokens"],
        (SKILL.trim().chars().count() as u64).div_ceil(4)
    );
}

#[rstest]
#[tokio::test]
async fn a_failed_draft_waits_then_retries_into_the_same_day(#[future(awt)] database: Database) {
    let server = workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    let models = Models {
        failures: AtomicU32::new(1),
        ..Models::default()
    };

    assert_eq!(
        attempt(&database, &models, &Entity::default(), "worker").await,
        Attempt::Failed
    );
    let (_, failed) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(failed["status"], "failed");
    assert_eq!(failed["skill"], Value::Null);
    assert_eq!(
        attempt(&database, &models, &Entity::default(), "worker").await,
        Attempt::Waiting
    );

    let keys = database
        .sessions
        .keys("company/skills/", "", 10)
        .await
        .unwrap();
    assert_eq!(keys.len(), 1);
    let previous = database.sessions.read(&keys[0]).await.unwrap();
    assert_eq!(previous.value["attempts"], 1);
    let mut due = previous.value.clone();
    due["retry_at"] = json!(0);
    database
        .sessions
        .commit(vec![Change {
            previous,
            value: due,
        }])
        .await
        .unwrap();

    assert_eq!(
        attempt(&database, &models, &Entity::default(), "worker").await,
        Attempt::Ready
    );
    let (_, ready) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(ready["status"], "ready");
    assert_eq!(ready["skill"]["evidence"]["trace_count"], 12);
}

#[rstest]
#[tokio::test]
async fn a_day_without_sessions_is_ready_and_empty_without_calling_a_model(
    #[future(awt)] database: Database,
) {
    let server = workspace(&database, configured()).await;
    let models = Models::default();

    assert_eq!(
        attempt(&database, &models, &Entity::default(), "worker").await,
        Attempt::Ready
    );

    let (_, body) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(body["status"], "ready");
    assert_eq!(body["eligible_trace_count"], 0);
    assert_eq!(body["cluster_count"], 0);
    assert_eq!(body["reason"], "too_few_sessions");
    assert_eq!(body["skill"], Value::Null);
    assert_eq!(models.efficient.load(Ordering::SeqCst), 0);
    assert_eq!(models.embedded.load(Ordering::SeqCst), 0);
    assert_eq!(models.smart.load(Ordering::SeqCst), 0);
}

#[rstest]
#[tokio::test]
async fn concurrent_workers_draft_a_day_once(#[future(awt)] database: Database) {
    workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    let models = Models::default();
    let entity = Entity::default();

    let mut outcomes = tokio::join!(
        attempt(&database, &models, &entity, "first"),
        attempt(&database, &models, &entity, "second"),
    );
    if outcomes.0 == Attempt::Busy {
        outcomes = (outcomes.1, outcomes.0);
    }

    assert_eq!(outcomes, (Attempt::Ready, Attempt::Busy));
    assert_eq!(models.smart.load(Ordering::SeqCst), 1);
    assert_eq!(models.embedded.load(Ordering::SeqCst), 24);
}

#[rstest]
#[tokio::test]
async fn a_narrow_entity_clusters_only_its_own_sessions(#[future(awt)] database: Database) {
    let server = workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    let models = Models::default();
    let owner = Entity {
        user: "owner".into(),
        team: String::new(),
    };

    assert_eq!(
        attempt(&database, &models, &owner, "worker").await,
        Attempt::Ready
    );

    let (status, own) = read(&server, &member("owner"), "/lens/company/skills?scope=self").await;
    assert_eq!(status, 200);
    assert_eq!(own["status"], "ready");
    assert_eq!(own["eligible_trace_count"], 6);
    assert_eq!(own["reason"], "too_few_sessions");
    assert_eq!(models.efficient.load(Ordering::SeqCst), 0);
    let (_, other) = read(&server, &member("colleague"), "/lens/company/skills").await;
    assert_eq!(other["status"], "pending");
    assert_eq!(other["eligible_trace_count"], 0);
    let (_, everyone) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(everyone["status"], "pending");
}

#[rstest]
#[case::workspace("all")]
#[case::team("team:engineering")]
#[case::another_person("user:colleague")]
#[tokio::test]
async fn members_cannot_read_drafts_beyond_themselves(
    #[future(awt)] database: Database,
    #[case] scope: &str,
) {
    let server = workspace(&database, configured()).await;

    let path = format!("/lens/company/skills?scope={scope}");
    let (status, _) = read(&server, &member("owner"), &path).await;

    assert_eq!(status, 403);
}

#[rstest]
#[case::missing_models(json!({"model":"decision","embedding_model":"embedding","efficient_model":"efficient"}), Attempt::Unconfigured, "unconfigured")]
#[case::complete(configured(), Attempt::Ready, "ready")]
#[tokio::test]
async fn drafting_waits_for_all_four_models(
    #[future(awt)] database: Database,
    #[case] models: Value,
    #[case] expected: Attempt,
    #[case] status: &str,
) {
    let server = workspace(&database, models).await;

    let outcome = attempt(&database, &Models::default(), &Entity::default(), "worker").await;

    assert_eq!(outcome, expected);
    let (_, body) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(body["status"], status);
}

#[rstest]
#[tokio::test]
async fn a_future_date_is_rejected(#[future(awt)] database: Database) {
    let server = workspace(&database, configured()).await;
    let tomorrow = chrono::Utc::now().date_naive().succ_opt().unwrap();

    let path = format!("/lens/company/skills?date={tomorrow}");
    let (status, _) = read(&server, ADMIN, &path).await;

    assert_eq!(status, 400);
}
