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
    let gateway = litellm_lens::gateway::Models::new(Vec::new(), Vec::new(), None, None).unwrap();
    workspace_with(database, models, gateway).await
}

async fn workspace_with(
    database: &Database,
    models: Value,
    gateway: litellm_lens::gateway::Models,
) -> Server {
    company::initialize(&database.sessions, &SourceReader(database.state.clone()))
        .await
        .unwrap();
    let server = database.serve_gateway(false, Vec::new(), gateway).await;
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
    let skill_tokens = (SKILL.trim().chars().count() as u64).div_ceil(4);
    assert_eq!(estimate["skill_tokens"], skill_tokens);
    assert_eq!(estimate["sessions_per_30_days"], 12 * 30 / 7);
    assert_eq!(estimate["avoided_tokens_per_30_days"], tokens * 30 / 7);
    assert_eq!(estimate["loading_tokens_per_30_days"], skill_tokens * 51);
    assert_eq!(
        estimate["tokens_per_30_days"],
        (tokens * 30 / 7) as i64 - (skill_tokens * 51) as i64
    );
    assert_eq!(estimate["assumptions"].as_array().unwrap().len(), 5);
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

async fn gateway() -> (wiremock::MockServer, litellm_lens::gateway::Models) {
    use wiremock::{
        Mock, MockServer, Request, ResponseTemplate,
        matchers::{method, path},
    };
    let server = MockServer::start().await;
    let chat = |name: &str| json!({"model_group":name,"mode":"chat","input_cost_per_token":0.000001,"output_cost_per_token":0.000002,"max_input_tokens":128000.0,"max_output_tokens":128000.0});
    Mock::given(method("GET"))
        .and(path("/gateway/model_group/info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[
            chat("efficient"), chat("smart"), {"model_group":"embedding","mode":"embedding"}
        ]})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/gateway/v1/chat/completions"))
        .respond_with(|request: &Request| {
            let body: Value = request.body_json().unwrap();
            let prompt = body.to_string();
            let content = if body["model"] == "smart" {
                SKILL.to_owned()
            } else {
                let prompt: String = body["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|message| message["content"].as_str())
                    .find(|content| content.contains("Items:\n"))
                    .unwrap_or(&prompt)
                    .to_owned();
                extracted(&prompt)
            };
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(100))
                .set_body_json(json!({"id":"completion","object":"chat.completion","created":1,"model":body["model"],
                    "choices":[{"index":0,"message":{"role":"assistant","content":content},"finish_reason":"stop"}],
                    "usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}))
        })
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/gateway/v1/embeddings"))
        .respond_with(|request: &Request| {
            let body: Value = request.body_json().unwrap();
            let data: Vec<Value> = body["input"]
                .as_array()
                .unwrap()
                .iter()
                .enumerate()
                .map(|(index, text)| {
                    let mut vector = vec![0.02 * (index % 7) as f32; 8];
                    vector[if text.as_str().unwrap().contains("checks") {
                        0
                    } else {
                        4
                    }] = 1.0;
                    json!({"object":"embedding","index":index,"embedding":vector})
                })
                .collect();
            ResponseTemplate::new(200)
                .set_body_json(json!({"object":"list","data":data,"model":"embedding"}))
        })
        .mount(&server)
        .await;
    let key = ["gateway", "test", "credential"].join("-");
    let models = litellm_lens::gateway::Models::new(
        Vec::new(),
        Vec::new(),
        None,
        Some(
            litellm_lens::gateway::GatewayConfig::new(&format!("{}/gateway/v1", server.uri()), key)
                .unwrap(),
        ),
    )
    .unwrap();
    lens_server::models::ModelCatalog::refresh(&models).await;
    (server, models)
}

/// Fourteen sessions from one person in engineering repeat the release instruction and ten
/// repeat the style instruction.
async fn one_person(database: &Database, day: chrono::NaiveDate) {
    let rows: Vec<Value> = (0..24)
        .flat_map(|number| {
            let instruction = if number < 14 { RELEASE } else { STYLE };
            let at = |second: u8| format!("{day} 12:{number:02}:{second:02}");
            let input = json!({"messages":[{"role":"user","content":format!("{instruction} Then finish chore number {number}.")}]});
            [
                span(&trace(number), "owner", &at(0), 0, json!({"TeamId": "engineering"})),
                span(
                    &trace(number),
                    "owner",
                    &at(1),
                    1,
                    json!({"TeamId": "engineering", "Input": input.to_string(),
                           "SpanAttributes": {"gen_ai.operation.name": "chat"}}),
                ),
            ]
        })
        .collect();
    insert(database, "otel_traces", &rows).await;
}

async fn settled(server: &Server, credential: &str, path: &str) -> Value {
    let poll = async {
        loop {
            let (_, body) = read(server, credential, path).await;
            if body["status"] == "ready" || body["status"] == "failed" {
                return body;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(60), poll)
        .await
        .unwrap()
}

async fn authored(gateway: &wiremock::MockServer) -> usize {
    gateway
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|request| {
            request.url.path().ends_with("/chat/completions")
                && request.body_json::<Value>().unwrap()["model"] == "smart"
        })
        .count()
}

#[rstest]
#[case::team(ADMIN.to_owned(), "/lens/company/skills?scope=team:engineering")]
#[case::person_as_admin(ADMIN.to_owned(), "/lens/company/skills?scope=user:owner")]
#[case::person_as_themselves(member("owner"), "/lens/company/skills?scope=self")]
#[tokio::test]
async fn opening_a_narrow_scope_drafts_it_once_however_many_people_open_it(
    #[future(awt)] database: Database,
    #[case] credential: String,
    #[case] path: &str,
) {
    let (gateway, models) = gateway().await;
    let server = workspace_with(&database, configured(), models).await;
    one_person(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;

    let opened = tokio::join!(
        read(&server, &credential, path),
        read(&server, &credential, path),
        read(&server, &credential, path),
        read(&server, &credential, path),
    );
    let body = settled(&server, &credential, path).await;

    assert_eq!(opened.0.0, 200);
    assert_eq!(opened.0.1["status"], "pending");
    assert_eq!(body["status"], "ready");
    assert_eq!(body["eligible_trace_count"], 24);
    assert_eq!(body["skill"]["evidence"]["trace_count"], 14);
    assert_eq!(body["skill"]["title"], "Release checklist");
    let (_, again) = read(&server, &credential, path).await;
    assert_eq!(again, body);
    assert_eq!(authored(&gateway).await, 1);
    let (_, workspace) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(workspace["status"], "pending");
}

#[rstest]
#[tokio::test]
async fn a_past_day_without_a_draft_is_final_and_starts_nothing(#[future(awt)] database: Database) {
    let (gateway, models) = gateway().await;
    let server = workspace_with(&database, configured(), models).await;
    let yesterday = chrono::Utc::now().date_naive().pred_opt().unwrap();
    one_person(&database, yesterday.pred_opt().unwrap()).await;

    let path = format!("/lens/company/skills?scope=user:owner&date={yesterday}");
    let (status, body) = read(&server, ADMIN, &path).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let (_, later) = read(&server, ADMIN, &path).await;

    assert_eq!(status, 200);
    assert_eq!(body["status"], "ready");
    assert_eq!(body["reason"], "not_drafted");
    assert_eq!(body["skill"], Value::Null);
    assert_eq!(later, body);
    let posts = gateway.received_requests().await.unwrap();
    assert!(
        !posts
            .iter()
            .any(|request| request.method.as_str() == "POST")
    );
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
#[case::one_of_many_deleted(1, 4, Value::Null)]
#[case::most_deleted(9, 0, json!("evidence_removed"))]
#[tokio::test]
async fn excerpts_of_deleted_traces_are_never_returned(
    #[future(awt)] database: Database,
    #[case] deleted: usize,
    #[case] least_examples: usize,
    #[case] reason: Value,
) {
    let server = workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    let models = Models::default();
    attempt(&database, &models, &Entity::default(), "worker").await;
    let (_, before) = read(&server, ADMIN, "/lens/company/skills").await;
    let shown: Vec<String> = before["skill"]["evidence"]["examples"]
        .as_array()
        .unwrap()
        .iter()
        .map(|example| example["trace_id"].as_str().unwrap().to_owned())
        .collect();
    let team = if shown[0] < trace(12) { 0 } else { 12 };
    let gone: Vec<String> = (team..team + 12)
        .map(trace)
        .filter(|id| *id != shown[1])
        .take(deleted - 1)
        .chain([shown[0].clone()])
        .collect();

    remove(&database, &format!("TraceId IN ('{}')", gone.join("','"))).await;
    let (_, after) = read(&server, ADMIN, "/lens/company/skills").await;

    assert_eq!(after["reason"], reason);
    assert_eq!(after["status"], "ready");
    assert_eq!(after["eligible_trace_count"], 24);
    let examples = after["skill"]["evidence"]["examples"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert!(examples.len() >= least_examples);
    assert_eq!(after["skill"].is_null(), least_examples == 0);
    assert!(!after.to_string().contains(&shown[0]));
}

async fn switch(server: &Server, mode: &str) -> u16 {
    let (_, experience) = read(server, ADMIN, "/lens/workspace/experience").await;
    server
        .client
        .put(server.url.join("/lens/workspace/experience").unwrap())
        .bearer_auth(ADMIN)
        .json(&json!({"mode":mode,"revision":experience["revision"],"backfill":false}))
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

#[rstest]
#[tokio::test]
async fn excerpts_outside_the_company_window_are_withheld(#[future(awt)] database: Database) {
    let server = workspace(&database, configured()).await;
    sessions(
        &database,
        chrono::Utc::now().date_naive().pred_opt().unwrap(),
    )
    .await;
    attempt(&database, &Models::default(), &Entity::default(), "worker").await;
    let (_, before) = read(&server, ADMIN, "/lens/company/skills").await;
    assert_eq!(
        before["skill"]["evidence"]["examples"]
            .as_array()
            .unwrap()
            .len(),
        5
    );

    let left = switch(&server, "developer").await;
    let moved = switch(&server, "company").await;
    let (_, after) = read(&server, ADMIN, "/lens/company/skills").await;

    assert_eq!((left, moved), (204, 204));
    assert_eq!(after["skill"], Value::Null);
    assert_eq!(after["reason"], "evidence_removed");
}
