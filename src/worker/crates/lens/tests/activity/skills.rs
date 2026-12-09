use super::company::{insert, read, span};
use super::support::{ADMIN, Database, Server, database, delegated};
use lens_contract::auth::{Identity, Role};
use litellm_lens::{
    company,
    company::skills::{Attempt, DiscoveryError, Embeddings, Entity, Language, draft},
};
use litellm_storage_clickhouse::state::Change;
use rstest::rstest;
use serde_json::{Value, json};
use std::{
    sync::atomic::{AtomicBool, AtomicU32, Ordering},
    time::Duration,
};

const SKILL: &str = "---\nname: \"release-checklist\"\ndescription: \"Use before shipping a change.\"\n---\n\n1. Run the checks.\n2. Ask for a second reviewer.\n";
const RELEASE: &str = "Always run the full checks and ask for a second reviewer before shipping.";
const STYLE: &str = "Always write summaries as three short sentences in plain words.";

fn items(prompt: &str) -> Vec<String> {
    let items = prompt.split_once("Items:\n").unwrap().1;
    items
        .lines()
        .map(|line| serde_json::from_str(line.split_once(". ").unwrap().1).unwrap())
        .collect()
}

fn extracted(prompt: &str) -> String {
    let instructions: Vec<String> = items(prompt)
        .iter()
        .map(|text| {
            text.split_once(" Then ")
                .map(|(instruction, _)| instruction.to_owned())
                .unwrap_or_default()
        })
        .collect();
    json!({ "instructions": instructions }).to_string()
}

#[derive(Default)]
struct Models {
    items: std::sync::Mutex<Vec<String>>,
    judged: AtomicU32,
    decline: bool,
    decision_throttled: AtomicBool,
    fail_once: AtomicBool,
    efficient: AtomicU32,
    smart: AtomicU32,
    embedded: AtomicU32,
}

impl lens_signals::Decisions for Models {
    async fn complete(
        &self,
        request: &lens_signals::DecisionRequest,
    ) -> Result<Value, lens_signals::DecisionsError> {
        assert_eq!(request.model, "decision");
        assert!(request.questions.contains_key("reusable"));
        assert!(!request.state.steps.is_empty());
        self.judged.fetch_add(1, Ordering::SeqCst);
        if self.decision_throttled.swap(false, Ordering::SeqCst) {
            return Err(lens_signals::DecisionsError::Provider {
                status: 429,
                retry_after_seconds: Some(900),
            });
        }
        Ok(json!({"answers":{"reusable":{"noul": if self.decline { 0.1 } else { 0.98 }}}}))
    }
}

impl Language for Models {
    async fn complete(&self, model: &str, prompt: String) -> Result<String, DiscoveryError> {
        tokio::time::sleep(Duration::from_millis(200)).await;
        if self.fail_once.swap(false, Ordering::SeqCst) {
            return Err(DiscoveryError::Provider("language"));
        }
        if model == "smart" {
            self.smart.fetch_add(1, Ordering::SeqCst);
            let skill = if prompt.contains(RELEASE) {
                json!({"name":"release-checklist","description":"Use before shipping a change.","instructions":"1. Run the checks.\n2. Ask for a second reviewer."})
            } else if prompt.contains("One person.") {
                json!({"name":"write-summaries","description":"When writing a summary.","instructions":"Use three plain sentences."})
            } else {
                Value::Null
            };
            return Ok(json!({"skill":skill}).to_string());
        }
        self.efficient.fetch_add(1, Ordering::SeqCst);
        self.items.lock().unwrap().extend(items(&prompt));
        Ok(extracted(&prompt))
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
    company::initialize(&database.sessions).await.unwrap();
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

async fn sessions(database: &Database, day: chrono::NaiveDate) {
    let rows: Vec<Value> = (0..24)
        .flat_map(|number| {
            let (team, user, instruction) = match number {
                0..6 => ("engineering", "owner", RELEASE),
                6..12 => ("operations", "colleague", RELEASE),
                _ => ("design", "designer", STYLE),
            };
            let at = |second: u8| format!("{day} 12:{number:02}:{second:02}");
            let text = format!("{instruction} Then finish chore number {number}.");
            let input = match number % 3 {
                0 => json!({"input":[{"role":"user","content":[{"type":"input_text","text":text}]}]}),
                1 => json!([{"role":"user","content":[{"type":"text","text":text},{"type":"tool_result","content":"ignore"}]}]),
                _ => json!({"messages":[{"role":"system","content":"ignore"},{"role":"user","content":text}]}),
            };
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
    assert_eq!(quoted, RELEASE);
    assert_eq!(evidence["user_count"], 2);
    assert_eq!(evidence["team_count"], 2);
    let id = example["trace_id"].as_str().unwrap();
    let team = if usize::from_str_radix(id, 16).unwrap() < 6 {
        "engineering"
    } else {
        "operations"
    };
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
    let load = SKILL.trim().chars().count().div_ceil(4) as i64;
    assert_eq!(
        estimate["net_tokens_per_30_days"],
        ((tokens as i64) - load * 12) * 30 / 7
    );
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
        fail_once: AtomicBool::new(true),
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
async fn decision_throttling_delays_the_draft_without_exhausting_its_attempts(
    #[future(awt)] database: Database,
) {
    let server = workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    let models = Models {
        decision_throttled: AtomicBool::new(true),
        ..Default::default()
    };
    let entity = Entity::default();
    let before = chrono::Utc::now().timestamp_millis();
    assert_eq!(
        attempt(&database, &models, &entity, "worker").await,
        Attempt::Failed
    );
    assert_eq!(
        attempt(&database, &models, &entity, "worker").await,
        Attempt::Waiting
    );
    let (_, delayed) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(delayed["retrying"], true);
    assert_eq!(delayed["reason"], "rate_limited");
    let keys = database
        .sessions
        .keys("company/skills/", "", 10)
        .await
        .unwrap();
    let previous = database.sessions.read(&keys[0]).await.unwrap();
    assert_eq!(previous.value["attempts"], 0);
    assert!(previous.value["retry_at"].as_i64().unwrap() >= before + 900_000);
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
        attempt(&database, &models, &entity, "worker").await,
        Attempt::Ready
    );
    assert_eq!(models.smart.load(Ordering::SeqCst), 1);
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
    assert_eq!(own["reason"], Value::Null);
    assert_eq!(own["skill"]["title"], "Release checklist");
    assert_eq!(own["skill"]["evidence"]["user_count"], 1);
    assert_eq!(own["skill"]["evidence"]["trace_count"], 6);
    let (_, other) = read(&server, &member("colleague"), "/lens/company/skills").await;
    assert_eq!(other["status"], "pending");
    assert_eq!(other["eligible_trace_count"], 0);
    let (_, everyone) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(everyone["status"], "pending");
}

#[rstest]
#[tokio::test]
async fn personal_instructions_do_not_become_team_skills(#[future(awt)] database: Database) {
    let server = workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    let models = Models::default();
    let team = Entity {
        team: "design".into(),
        ..Entity::default()
    };
    let person = Entity {
        user: "designer".into(),
        ..Entity::default()
    };
    assert_eq!(
        attempt(&database, &models, &team, "worker").await,
        Attempt::Ready
    );
    let (_, team) = read(&server, ADMIN, "/lens/company/skills?scope=team:design").await;
    assert_eq!(team["cluster_count"], 1);
    assert_eq!(team["reason"], "no_audience_match");
    assert_eq!(team["skill"], Value::Null);
    assert_eq!(models.smart.load(Ordering::SeqCst), 0);
    assert_eq!(
        attempt(&database, &models, &person, "worker").await,
        Attempt::Ready
    );
    let (_, personal) = read(
        &server,
        &member("designer"),
        "/lens/company/skills?scope=self",
    )
    .await;
    assert_eq!(personal["skill"]["title"], "Write summaries");
    assert_eq!(personal["skill"]["evidence"]["user_count"], 1);
    assert_eq!(personal["skill"]["evidence"]["trace_count"], 12);
}

#[rstest]
#[tokio::test]
async fn the_decision_model_can_reject_a_shared_topic(#[future(awt)] database: Database) {
    let server = workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    let models = Models {
        decline: true,
        ..Default::default()
    };
    assert_eq!(
        attempt(&database, &models, &Entity::default(), "worker").await,
        Attempt::Ready
    );
    let (_, report) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(report["reason"], "no_audience_match");
    assert_eq!(report["skill"], Value::Null);
    assert_eq!(models.judged.load(Ordering::SeqCst), 1);
    assert_eq!(models.smart.load(Ordering::SeqCst), 0);
}

#[rstest]
#[tokio::test]
async fn admins_can_find_skill_audiences_in_the_selected_week(#[future(awt)] database: Database) {
    let server = workspace(&database, configured()).await;
    let today = chrono::Utc::now().date_naive();
    sessions(&database, today.pred_opt().unwrap()).await;
    let path = format!("/lens/admin/company/skills/audiences?date={today}&search=EnGin");
    let (status, options) = read(&server, ADMIN, &path).await;
    assert_eq!(status, 200);
    assert_eq!(
        options,
        json!([
            {"value":"team:engineering","label":"engineering","caption":""},
            {"value":"user:owner","label":"owner","caption":"engineering"}
        ])
    );
    assert_eq!(read(&server, &member("owner"), &path).await.0, 403);
    let earlier = today.pred_opt().unwrap();
    let (_, options) = read(
        &server,
        ADMIN,
        &format!("/lens/admin/company/skills/audiences?date={earlier}"),
    )
    .await;
    assert_eq!(options, json!([]));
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
async fn paused_skill_discovery_leaves_existing_results_readable(
    #[future(awt)] database: Database,
) {
    let server = workspace(&database, configured()).await;
    let models = Models::default();
    let workspace = Entity::default();
    let today = chrono::Utc::now().date_naive();
    sessions(&database, today.pred_opt().unwrap()).await;
    assert_eq!(
        attempt(&database, &models, &workspace, "worker").await,
        Attempt::Ready
    );
    let (_, before) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(before["status"], "ready");
    assert!(before["skill"].is_object());

    let previous = database.sessions.read("company/config").await.unwrap();
    let mut value = previous.value.clone();
    value["background_analysis"] = json!(false);
    database
        .sessions
        .commit(vec![Change { previous, value }])
        .await
        .unwrap();
    let team = Entity {
        team: "engineering".into(),
        ..Entity::default()
    };
    let paused_models = Models::default();

    assert_eq!(
        attempt(&database, &paused_models, &team, "worker").await,
        Attempt::Unconfigured
    );
    assert_eq!(paused_models.efficient.load(Ordering::SeqCst), 0);
    let (_, paused) = read(
        &server,
        ADMIN,
        "/lens/company/skills?scope=team:engineering",
    )
    .await;
    assert_eq!(paused["status"], "paused");
    let (_, after) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(after, before);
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

const HIDDEN: &str = "UNTYPED";

fn recorded(shape: &str, typed: &str) -> Value {
    let tool = json!({"type":"tool_result","tool_use_id":"call","content":[{"type":"text","text":HIDDEN}]});
    match shape {
        "chat" => json!({"messages":[
            {"role":"system","content":HIDDEN},
            {"role":"user","content":typed},
            {"role":"assistant","content":HIDDEN},
            {"role":"tool","tool_call_id":"call","content":HIDDEN},
        ]}),
        "responses_items" => json!({"instructions":HIDDEN,"input":[
            {"role":"developer","content":[{"type":"input_text","text":HIDDEN}]},
            {"type":"message","role":"user","content":[{"type":"input_text","text":typed}]},
            {"type":"message","role":"assistant","content":[{"type":"output_text","text":HIDDEN}]},
            {"type":"function_call","call_id":"call","name":"shell","arguments":HIDDEN},
            {"type":"function_call_output","call_id":"call","output":HIDDEN},
        ]}),
        "responses_text" => json!({"instructions":HIDDEN,"input":typed}),
        "anthropic_blocks" => json!({"system":[{"type":"text","text":HIDDEN}],"messages":[
            {"role":"user","content":[{"type":"text","text":typed}]},
            {"role":"assistant","content":[{"type":"text","text":HIDDEN},{"type":"tool_use","id":"call","name":"shell","input":{"command":HIDDEN}}]},
            {"role":"user","content":[tool]},
        ]}),
        _ => json!([{"role":"user","content":typed}]),
    }
}

#[rstest]
#[case::chat("chat")]
#[case::responses_items("responses_items")]
#[case::responses_text("responses_text")]
#[case::anthropic_blocks("anthropic_blocks")]
#[case::normalized_prompt("normalized_prompt")]
#[tokio::test]
async fn only_what_people_typed_reaches_the_models(
    #[future(awt)] database: Database,
    #[case] shape: &str,
) {
    workspace(&database, configured()).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let typed = |number: usize| format!("{RELEASE} Then finish chore number {number}.");
    let rows: Vec<Value> = (0..24)
        .flat_map(|number| {
            let at = |second: u8| format!("{day} 12:{number:02}:{second:02}");
            let input = recorded(shape, &typed(number)).to_string();
            [
                span(&trace(number), "owner", &at(0), 0, json!({})),
                span(
                    &trace(number),
                    "owner",
                    &at(1),
                    1,
                    json!({"Input": input, "SpanAttributes": {"gen_ai.operation.name": "chat"}}),
                ),
            ]
        })
        .collect();
    insert(&database, "otel_traces", &rows).await;
    let models = Models::default();

    let outcome = attempt(&database, &models, &Entity::default(), "worker").await;

    assert_eq!(outcome, Attempt::Ready);
    let mut seen = models.items.lock().unwrap().clone();
    seen.sort();
    let mut expected: Vec<String> = (0..24).map(typed).collect();
    expected.sort();
    assert_eq!(seen, expected);
}

async fn remove(database: &Database, predicate: &str) {
    let storage = &database.state.storage;
    for table in ["otel_traces", "agent_traces_by_key"] {
        litellm_storage_clickhouse::execute_statement(
            &storage.client,
            storage.config.storage().writer(),
            &format!(
                "ALTER TABLE `{}`.{table} DELETE WHERE {predicate} SETTINGS mutations_sync=2",
                storage.config.storage().database()
            ),
            Duration::from_secs(30),
        )
        .await
        .unwrap();
    }
}

#[rstest]
#[tokio::test]
async fn removing_a_contributing_trace_withholds_its_draft(#[future(awt)] database: Database) {
    let server = workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    attempt(&database, &Models::default(), &Entity::default(), "worker").await;
    let (_, before) = read(&server, ADMIN, "/lens/company/skills").await;
    let id = before["skill"]["evidence"]["examples"][0]["trace_id"]
        .as_str()
        .unwrap();
    remove(&database, &format!("TraceId='{id}'")).await;
    let (_, after) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(after["reason"], "evidence_removed");
    assert_eq!(after["skill"], Value::Null);
}
