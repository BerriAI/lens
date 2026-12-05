use super::support::{ADMIN, Database, Server, database, delegated};
use lens_contract::auth::{Identity, Role};
use litellm_lens::{SourceReader, company, gateway::Models};
use litellm_storage_clickhouse::{Parameter, execute_read, execute_statement};
use rstest::rstest;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, time::Duration};

const OWNED: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const UNBILLED: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PAGED_RESPONSE: &str = "response-with-large-tool-result";

fn reference(trace: &str) -> String {
    Sha256::digest(format!("engineering\0key\0{trace}"))
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect()
}

fn span(trace: &str, user: &str, at: &str, id: u8, extra: Value) -> Value {
    let mut row = json!({
        "Timestamp": at, "TraceId": trace, "SpanId": format!("{id:016x}"),
        "ParentSpanId": if id == 0 { String::new() } else { format!("{:016x}", 0) },
        "SpanName": "fixture", "ServiceName": "fixture", "TeamId": "engineering", "ApiKeyHash": "key",
        "UserId": user, "Duration": 1_000_000_000_u64, "EngineReceivedMs": 1,
    });
    row.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    row
}

async fn insert(database: &Database, table: &str, rows: &[Value]) {
    let storage = &database.state.storage;
    let body: Vec<String> = rows.iter().map(Value::to_string).collect();
    execute_statement(
        &storage.client,
        storage.config.storage().writer(),
        &format!(
            "INSERT INTO `{}`.{table} FORMAT JSONEachRow\n{}",
            storage.config.storage().database(),
            body.join("\n")
        ),
        Duration::from_secs(30),
    )
    .await
    .unwrap();
}

async fn analyzed(database: &Database) -> Vec<Value> {
    let storage = &database.state.storage;
    let raw = execute_read(
        &storage.client,
        storage.config.storage().reader(),
        "SELECT TraceRef, Category, InputHints FROM lens_company_work FINAL ORDER BY TraceRef \
         SETTINGS output_format_json_quote_64bit_integers=0",
        &BTreeMap::<String, Parameter>::new(),
    )
    .await
    .unwrap();
    serde_json::from_str::<Value>(&raw).unwrap()["data"]
        .as_array()
        .unwrap()
        .clone()
}

async fn read(server: &Server, credential: &str, path: &str) -> (u16, Value) {
    let response = server
        .client
        .get(server.url.join(path).unwrap())
        .bearer_auth(credential)
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

#[rstest]
#[tokio::test]
async fn company_analysis_feeds_scoped_usage_matches_and_flags(#[future(awt)] database: Database) {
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

    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let at = |second: u8| format!("{day} 12:00:{second:02}");
    let llm = |response: &str, input: Value| json!({"SpanAttributes":{"gen_ai.operation.name":"chat","gen_ai.response.id":response},"Input":input.to_string()});
    let failed_tool = json!({"SpanAttributes":{"gen_ai.operation.name":"execute_tool"},"StatusCode":"STATUS_CODE_ERROR"});
    let large_result = "x".repeat(6000);
    insert(
        &database,
        "otel_traces",
        &[
            span(OWNED, "owner", &at(0), 0, json!({})),
            span(
                OWNED,
                "owner",
                &at(1),
                1,
                llm(
                    "first-response",
                    json!({"messages":[{"role":"user","content":"hi"}]}),
                ),
            ),
            span(OWNED, "owner", &at(2), 2, failed_tool.clone()),
            span(OWNED, "owner", &at(3), 3, failed_tool),
            span(
                OWNED,
                "owner",
                &at(4),
                4,
                llm(
                    PAGED_RESPONSE,
                    json!({"messages":[{"role":"tool","content":large_result}]}),
                ),
            ),
            span(UNBILLED, "colleague", &at(0), 0, json!({})),
            span(
                UNBILLED,
                "colleague",
                &at(1),
                1,
                llm("unbilled-response", json!({"messages":[]})),
            ),
        ],
    )
    .await;
    let spend = |request: &str, user: &str, trace: &str, amount: f64, status: &str| {
        json!({"request_id":request,"response_id":request,"team_id":"engineering","api_key":"key","user":user,
               "trace_id":trace,"start_time":at(1),"end_time":at(2),"spend":amount,
               "model":if trace==OWNED || request==PAGED_RESPONSE {"example-ultra-fast"} else {"example-small"},"status":status})
    };
    insert(
        &database,
        "spend_logs",
        &[
            spend("first-response", "owner", OWNED, 0.5, "failure"),
            spend(PAGED_RESPONSE, "owner", "", 0.25, "success"),
            spend("gateway-only", "colleague", "", 1.0, "success"),
        ],
    )
    .await;

    let worker = tokio::spawn(
        company::CompanyWorker {
            state: database.state.clone(),
            store: database.sessions.clone(),
            models: Models::new(Vec::new(), Vec::new(), None, None).unwrap(),
        }
        .serve(),
    );
    let mut work = Vec::new();
    for _ in 0..100 {
        work = analyzed(&database).await;
        if work.len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    worker.abort();
    let owned = reference(OWNED);
    let unbilled = reference(UNBILLED);
    assert_eq!(
        work,
        vec![
            json!({"TraceRef":unbilled,"Category":"","InputHints":{}}),
            json!({"TraceRef":owned,"Category":"","InputHints":{PAGED_RESPONSE:[0,476]}}),
        ]
    );

    let range = format!("start={day}&end={day}");
    let (_, usage) = read(&server, ADMIN, &format!("/lens/company/dashboard?{range}")).await;
    assert_eq!(usage["totals"]["sessions"], 3);
    assert_eq!(usage["totals"]["spend"], 1.75);
    assert_eq!(usage["groups"]["work"]["Awaiting analysis"]["sessions"], 2);
    assert_eq!(usage["groups"]["work"]["Awaiting analysis"]["spend"], 0.75);
    assert_eq!(usage["groups"]["work"]["Gateway only"]["sessions"], 1);
    assert_eq!(
        usage["work_top_models"],
        json!({"Awaiting analysis":"example-ultra-fast","Gateway only":"example-small"})
    );
    assert_eq!(usage["signals"], json!({"tool-errors":1}));
    assert_eq!(
        usage["opportunities"],
        json!({"failures":{"dollars":0.5,"traces":1,"users":1,"teams":{"engineering":0.5}}})
    );
    assert_eq!(usage["savings"], 0.5);
    assert_eq!(usage["metadata_savings"], 0.5);
    assert_eq!(usage["top_sessions"][0]["id"], OWNED);
    assert_eq!(usage["top_sessions"][0]["metrics"]["spend"], 0.75);
    assert_eq!(
        usage["user_teams"],
        json!({"colleague":["engineering"],"owner":["engineering"]})
    );

    let colleague = delegated(Identity {
        user_id: Some("colleague".into()),
        user_role: Role::InternalUser,
        team_id: Some("engineering".into()),
        ..Default::default()
    });
    let matches = format!("/lens/company/matches?{range}&match=signal:tool-errors");
    assert_eq!(
        read(&server, ADMIN, &matches).await,
        (
            200,
            json!({"data":[{"trace_id":OWNED,"trace_ref":owned}],"next_cursor":null})
        )
    );
    assert_eq!(
        read(&server, &colleague, &matches).await,
        (200, json!({"data":[],"next_cursor":null}))
    );
    let flags = format!("/lens/company/flags?{range}&refs={owned},{unbilled}");
    assert_eq!(
        read(&server, ADMIN, &flags).await,
        (
            200,
            json!({owned.clone():{"tool-errors":1.0},unbilled.clone():{}})
        )
    );
    assert_eq!(
        read(&server, &colleague, &flags).await,
        (200, json!({unbilled:{}}))
    );
}

#[rstest]
#[tokio::test]
async fn company_top_model_uses_attributed_calls_in_the_selected_range(
    #[future(awt)] database: Database,
) {
    let server = database.serve(false).await;
    let recent = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let previous = recent.pred_opt().unwrap();
    let row = |id: &str, day: chrono::NaiveDate, model: &str, spend: f64| {
        json!({"request_id":id,"user":"owner","model_group":"example",
               "start_time":format!("{day} 12:00:00"),"model":model,"spend":spend})
    };
    insert(
        &database,
        "spend_logs",
        &[
            row("a", recent, "example-ultra-fast", 0.01),
            row("b", recent, "example-ultra-fast", 0.01),
            row("c", recent, "example-standard", 1.0),
            row("d", recent, "", 1.0),
            row("e", recent, "", 1.0),
            row("f", recent, "", 1.0),
            row("g", previous, "example-standard", 1.0),
        ],
    )
    .await;

    let dashboard = |day| format!("/lens/company/dashboard?start={day}&end={day}");
    let (status, usage) = read(&server, ADMIN, &dashboard(recent)).await;
    assert_eq!(status, 200);
    assert_eq!(
        usage["work_top_models"],
        json!({"Gateway only":"example-ultra-fast"})
    );
    let (status, usage) = read(&server, ADMIN, &dashboard(previous)).await;
    assert_eq!(status, 200);
    assert_eq!(
        usage["work_top_models"],
        json!({"Gateway only":"example-standard"})
    );
}

#[rstest]
#[case::reasoning_effort("xhigh", "priority", "example-sol · medium · flex")]
#[case::service_tier("high", "default", "example-sol · medium · flex")]
#[case::same_config("high", "priority", "example-astra · high · priority")]
#[tokio::test]
async fn company_ranks_each_recorded_model_configuration_separately(
    #[future(awt)] database: Database,
    #[case] effort: &str,
    #[case] tier: &str,
    #[case] winner: &str,
) {
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let at = format!("{day} 12:00:00");
    let llm = |id: u8, model: &str, effort: &str, served: &str| {
        span(
            OWNED,
            "owner",
            &at,
            id,
            json!({"SpanAttributes":{
                "gen_ai.operation.name":"chat",
                "gen_ai.request.model":model,
                "gen_ai.response.id":format!("response-{id}"),
                "gen_ai.openai.request.service_tier":"auto",
                "gen_ai.openai.response.service_tier":served,
                "llm.invocation_parameters":if id < 5 { json!({"reasoning":{"effort":effort}}).to_string() } else { String::new() },
                "effort":if id >= 5 { effort } else { "" }
            }}),
        )
    };
    insert(
        &database,
        "otel_traces",
        &[
            span(OWNED, "owner", &at, 0, json!({})),
            llm(1, "example-astra", "high", "priority"),
            llm(2, "example-astra", "high", "priority"),
            llm(3, "example-astra", effort, tier),
            llm(4, "example-astra", effort, tier),
            llm(5, "example-sol", "medium", "flex"),
            llm(6, "example-sol", "medium", "flex"),
            llm(7, "example-sol", "medium", "flex"),
        ],
    )
    .await;
    let dashboard = format!("/lens/company/dashboard?start={day}&end={day}");
    let (status, usage) = read(&server, ADMIN, &dashboard).await;
    assert_eq!(status, 200);
    assert_eq!(
        usage["work_top_models"],
        json!({"Awaiting analysis":winner})
    );

    let spend = |id: u8, model: &str| {
        json!({"request_id":format!("request-{id}"),"response_id":format!("response-{id}"),
               "team_id":"engineering","api_key":"key","user":"owner","start_time":at,
               "model":model,"metadata":json!({"usage_object":{"service_tier":"standard"}}).to_string()})
    };
    insert(
        &database,
        "spend_logs",
        &[
            spend(1, "example-astra"),
            spend(2, "example-astra"),
            spend(3, "example-astra"),
            spend(4, "example-astra"),
            spend(5, "example-sol"),
            spend(6, "example-sol"),
            spend(7, "example-sol"),
            spend(8, "example-gateway"),
        ],
    )
    .await;
    let (status, usage) = read(&server, ADMIN, &dashboard).await;
    assert_eq!(status, 200);
    assert_eq!(
        usage["work_top_models"],
        json!({"Awaiting analysis":winner,"Gateway only":"example-gateway · standard"})
    );
}

#[rstest]
#[case::unknown_filter("/lens/company/matches?match=team:engineering", 400)]
#[case::missing_filter("/lens/company/matches", 400)]
#[case::malformed_reference("/lens/company/flags?refs=not-a-reference", 400)]
#[case::future_range(
    "/lens/company/matches?match=work:Other&start=2999-01-01&end=2999-01-02",
    400
)]
#[tokio::test]
async fn company_reads_reject_invalid_requests(
    #[future(awt)] database: Database,
    #[case] path: &str,
    #[case] expected: u16,
) {
    let server = database.serve(false).await;
    assert_eq!(read(&server, ADMIN, path).await.0, expected);
}
