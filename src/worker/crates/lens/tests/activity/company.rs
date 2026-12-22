use super::support::{ADMIN, Database, Server, database, delegated};
use lens_contract::auth::{Identity, Role};
use litellm_lens::{company, gateway::Models};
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

pub(super) fn span(trace: &str, user: &str, at: &str, id: u8, extra: Value) -> Value {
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

pub(super) async fn insert(database: &Database, table: &str, rows: &[Value]) {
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

pub(super) async fn read(server: &Server, credential: &str, path: &str) -> (u16, Value) {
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
async fn populated_gateway_opens_first_use_before_an_experience_is_chosen(
    #[future(awt)] database: Database,
) {
    let at = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string();
    insert(
        &database,
        "otel_traces",
        &[span(OWNED, "owner", &at, 0, json!({}))],
    )
    .await;
    insert(
        &database,
        "spend_logs",
        &[json!({
            "request_id":"example", "response_id":"example", "start_time":at, "end_time":at
        })],
    )
    .await;
    company::initialize(&database.sessions).await.unwrap();
    let server = database.serve(false).await;
    let (status, experience) = read(&server, ADMIN, "/lens/workspace/experience").await;
    assert_eq!(status, 200);
    assert_eq!(experience["mode"], "unconfigured");
}

#[rstest]
#[case::developer("developer", 0)]
#[case::both("both", 1234)]
#[tokio::test]
async fn startup_migrates_legacy_modes_to_executive_analysis(
    #[future(awt)] database: Database,
    #[case] mode: &str,
    #[case] company_since_ms: i64,
) {
    use litellm_storage_clickhouse::state::Change;
    use litellm_storage_clickhouse::workspace::POLICY;

    database
        .sessions
        .commit(vec![Change {
            previous: database.sessions.read(POLICY).await.unwrap(),
            value: json!({"mode":mode,"company_since_ms":company_since_ms}),
        }])
        .await
        .unwrap();
    company::initialize(&database.sessions).await.unwrap();
    let migrated = company::policy(&database.sessions).await.unwrap();
    assert!(!company::developer(&database.sessions).await);
    assert!(migrated.mode.company());
    if mode == "both" {
        assert_eq!(migrated.company_since_ms, company_since_ms);
    } else {
        assert!(migrated.company_since_ms > 0);
    }
    company::initialize(&database.sessions).await.unwrap();
    assert_eq!(
        company::policy(&database.sessions)
            .await
            .unwrap()
            .company_since_ms,
        migrated.company_since_ms
    );
}

#[rstest]
#[tokio::test]
async fn company_analysis_feeds_scoped_usage_matches_and_flags(#[future(awt)] database: Database) {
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

    let (_, initial) = read(&server, ADMIN, "/lens/company/config").await;
    assert_eq!(initial["config"]["signals"], json!([]));
    let mut config = initial["config"].clone();
    config["signals"] = json!([{"id":"tool-errors","name":"Repeated step errors","kind":"metadata","field":"tool_errors","minimum":2}]);
    let saved = server
        .client
        .put(server.url.join("/lens/company/config").unwrap())
        .bearer_auth(ADMIN)
        .json(&json!({"revision":initial["revision"],"config":config}))
        .send()
        .await
        .unwrap();
    assert!(saved.status().is_success());
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let at = |second: u8| format!("{day} 12:00:{second:02}");
    let llm = |response: &str, input: Value| json!({"SpanAttributes":{"gen_ai.operation.name":"chat","gen_ai.response.id":response},"Input":input.to_string()});
    let failed_tool = json!({"SpanAttributes":{"gen_ai.operation.name":"execute_tool"},"StatusCode":"STATUS_CODE_ERROR"});
    let large_result = "x".repeat(6000);
    insert(
        &database,
        "otel_traces",
        &[
            span(
                "10000000000000000000000000000001",
                "owner",
                &at(0),
                0,
                json!({"SpanName":"litellm_request","Input":"gateway envelope"}),
            ),
            span(
                "10000000000000000000000000000002",
                "owner",
                &at(0),
                1,
                json!({"SpanName":"Failed Proxy Server Request"}),
            ),
            span(
                "10000000000000000000000000000003",
                "owner",
                &at(0),
                0,
                json!({"SpanName":"POST /example"}),
            ),
            span(
                "10000000000000000000000000000004",
                "owner", &at(0), 0,
                json!({"ScopeName":"litellm", "SpanAttributes":{"gen_ai.operation.name":"chat","metadata.user_agent":"lens-signals"}}),
            ),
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
    let mut lens_spend = spend(
        "analysis",
        "owner",
        "10000000000000000000000000000004",
        2.0,
        "success",
    );
    lens_spend["metadata"] = json!(json!({"litellm_lens_internal": true}).to_string());
    insert(
        &database,
        "spend_logs",
        &[
            lens_spend,
            spend("first-response", "owner", OWNED, 0.5, "failure"),
            spend(PAGED_RESPONSE, "owner", "", 0.25, "success"),
            spend("gateway-only", "colleague", "", 1.0, "success"),
        ],
    )
    .await;

    let worker = tokio::spawn(
        company::CompanyWorker {
            wake: Default::default(),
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
    let overview = format!("/lens/company/dashboard?{range}&work_models=false");
    let (status, lighter) = read(&server, ADMIN, &overview).await;
    assert_eq!(status, 200);
    let mut expected = usage.clone();
    expected["work_top_models"] = json!({});
    assert_eq!(lighter, expected);
    let work_models = format!("/lens/company/work-models?{range}");
    assert_eq!(
        read(&server, ADMIN, &work_models).await,
        (200, usage["work_top_models"].clone())
    );
    let breakdown = format!("/lens/company/breakdown?{range}");
    let own_models = json!({"rows":[{
        "kind":"model","name":"example-small","traces":0,"responses":1,"priced":1,"spend":1,"tokens":0
    }]});
    assert_eq!(
        read(&server, &colleague, &breakdown).await,
        (200, own_models)
    );
    assert_eq!(
        read(&server, &colleague, &format!("{breakdown}&scope=all"))
            .await
            .0,
        403
    );
    let insight =
        format!("/lens/company/matches?{range}&match=opportunity:failures&summaries=true");
    let (status, evidence) = read(&server, ADMIN, &format!("{insight}&scope=user:owner")).await;
    assert_eq!(status, 200);
    assert_eq!(
        evidence["data"],
        json!([{"trace_id":OWNED,"trace_ref":owned}])
    );
    assert_eq!(evidence["summaries"][0]["trace_ref"], owned);
    assert_eq!(evidence["next_cursor"], Value::Null);
    assert_eq!(
        read(&server, &colleague, &insight).await,
        (200, json!({"data":[],"summaries":[],"next_cursor":null}))
    );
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
    let summary_path = format!("{matches}&summaries=true");
    let (status, page) = read(&server, ADMIN, &summary_path).await;
    assert_eq!(status, 200);
    let summary = &page["summaries"][0];
    assert_eq!(summary["trace_ref"], owned);
    assert_eq!(summary["name"], "fixture");
    let detail = database
        .state
        .storage
        .read(
            serde_json::from_value(json!({
                "operation":"trace","scope":{"all_teams":1,"user_id":"","team_ids":[]},
                "trace_id":OWNED,"trace_ref":owned
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(detail["summary"]["trace_ref"], owned);
    assert_eq!(summary, &detail["summary"]);
    let (status, own_page) = read(&server, &colleague, &summary_path).await;
    assert_eq!(status, 200);
    assert_eq!(own_page["summaries"], json!([]));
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
async fn work_excludes_later_lens_calls_after_a_scoped_reader_is_provisioned(
    #[future(awt)] database: Database,
) {
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let started = format!("{day} 12:00:00");
    let later = format!("{day} 12:10:00");
    let model = json!({"ObservationType":"llm","InputTokens":12,"OutputTokens":4});
    insert(
        &database,
        "otel_traces",
        &[span(OWNED, "owner", &started, 0, model)],
    )
    .await;
    let path = format!("/lens/company/dashboard?start={day}&end={day}&scope=user:owner");
    let (status, before) = read(&server, ADMIN, &path).await;
    assert_eq!(status, 200);
    assert_eq!(before["totals"]["sessions"], 1);
    assert_eq!(before["totals"]["calls"], 1);
    let internal = json!({"ObservationType":"llm","InputTokens":80,"SpanAttributes":{"metadata.user_agent":"lens-signals"}});
    insert(
        &database,
        "otel_traces",
        &[
            span(OWNED, "owner", &later, 1, internal.clone()),
            span(UNBILLED, "owner", &later, 0, internal),
        ],
    )
    .await;
    let storage = &database.state.storage;
    let config = storage.config.storage();
    let readers = litellm_traces_clickhouse::QueryReaders::new(
        config.writer().clone(),
        config.database().into(),
    );
    let reader = readers
        .connection(&storage.client, &litellm_traces::QueryScope::All, "fixture")
        .await
        .unwrap();
    let raw = litellm_traces_clickhouse::query_sql(
        &storage.client,
        &reader,
        "SELECT count() AS n FROM otel_traces",
    )
    .await
    .unwrap();
    let result: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(result["data"][0]["n"].to_string().trim_matches('"'), "1");
    let (status, after) = read(&server, ADMIN, &path).await;
    assert_eq!(status, 200);
    assert_eq!(after["totals"], before["totals"]);
    assert_eq!(after["groups"]["work"], before["groups"]["work"]);
}

#[rstest]
#[tokio::test]
async fn drilldowns_filter_before_paging_and_sort_by_the_requested_time(
    #[future(awt)] database: Database,
) {
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let mut spans = Vec::new();
    let mut bills = Vec::new();
    for i in 0..55 {
        let id = format!("{i:032x}");
        let minute = match i {
            0 => 1,
            1 => 2,
            _ => 3,
        };
        let at = format!("{day} 12:{minute:02}:00");
        spans.push(span(
            &id,
            "owner",
            &at,
            0,
            json!({
                "AgentName":if i==2 {"other"} else {"support"},
                "SpanAttributes":if i==0 {json!({"session.id":"chat"})} else {json!({})},
                "ObservationType":if i<3 {"llm"} else {"chain"},
                "Duration":if i==0 {240_000_000_000_u64} else {1_000_000_000},
                "Model":"example-model",
            }),
        ));
        bills.push(json!({
            "request_id":id,"response_id":id,"trace_id":id,"team_id":"engineering","api_key":"key",
            "user":"owner","start_time":at,"end_time":at,"model":"example-model","spend":0.5,"status":"failure"
        }));
    }
    insert(&database, "otel_traces", &spans).await;
    insert(&database, "spend_logs", &bills).await;
    for selection in [
        "model:example-model",
        "work:Awaiting%20analysis",
        "opportunity:failures",
    ] {
        let path = format!(
            "/lens/company/matches?start={day}&end={day}&scope=user:owner&match={selection}&agent=support"
        );
        for (sort, expected) in [("start", [1, 0]), ("last_activity", [0, 1])] {
            let (status, page) = read(
                &server,
                ADMIN,
                &format!("{path}&include_internal=false&sort={sort}"),
            )
            .await;
            assert_eq!(status, 200, "{selection}: {page}");
            assert_eq!(
                page["data"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| row["trace_id"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                expected.map(|i| format!("{i:032x}")),
                "{selection}/{sort}"
            );
            assert!(page["next_cursor"].is_null());
        }
        let (status, chats) = read(
            &server,
            ADMIN,
            &format!("{path}&chats_only=true&include_internal=true"),
        )
        .await;
        assert_eq!(status, 200, "{selection}: {chats}");
        assert_eq!(chats["data"].as_array().unwrap().len(), 1);
        assert_eq!(chats["data"][0]["trace_id"], format!("{:032x}", 0));
        assert!(chats["next_cursor"].is_null());
        let (_, page) = read(&server, ADMIN, &format!("{path}&include_internal=true")).await;
        assert_eq!(page["next_cursor"], "50", "{selection}: {page}");
    }
}

#[rstest]
#[tokio::test]
async fn model_drilldown_uses_corrected_billing_then_falls_back_to_unbilled_traces(
    #[future(awt)] database: Database,
) {
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let at = format!("{day} 12:00:00");
    let linked = "cccccccccccccccccccccccccccccccc";
    let captured = |id, model, response| {
        span(
            id,
            "owner",
            &at,
            1,
            json!({
                "SpanAttributes":{"gen_ai.operation.name":"chat","gen_ai.request.model":model,"gen_ai.response.id":response}
            }),
        )
    };
    insert(
        &database,
        "otel_traces",
        &[
            captured(OWNED, "wanted", "corrected-response"),
            captured(UNBILLED, "wanted", "no-bill"),
            captured(linked, "different", "linked-response"),
        ],
    )
    .await;
    let bill = |request, response, trace_id, model, second| {
        json!({
            "request_id":request, "response_id":response, "trace_id":trace_id, "team_id":"engineering",
            "api_key":"key","user":"owner","start_time":at,"end_time":format!("{day} 12:00:{second:02}"),"model":model
        })
    };
    insert(
        &database,
        "spend_logs",
        &[
            bill("corrected", "corrected-response", OWNED, "wanted", 1),
            bill("corrected", "corrected-response", OWNED, "different", 2),
            bill("linked", "linked-response", "", "wanted", 1),
        ],
    )
    .await;
    let path =
        format!("/lens/company/matches?start={day}&end={day}&match=model:wanted&scope=user:owner");
    let (status, page) = read(&server, ADMIN, &path).await;
    assert_eq!(status, 200);
    let mut ids: Vec<_> = page["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["trace_id"].as_str().unwrap())
        .collect();
    ids.sort_unstable();
    assert_eq!(ids, [UNBILLED, linked]);
    assert_eq!(page["next_cursor"], Value::Null);
    let (_, dashboard) = read(
        &server,
        ADMIN,
        &format!("/lens/company/dashboard?start={day}&end={day}&scope=user:owner"),
    )
    .await;
    assert_eq!(
        dashboard["groups"]["models"]["wanted"]["traces"],
        json!(ids.len())
    );
    let (status, listed) = read(&server, ADMIN, &format!("{path}&summaries=true")).await;
    assert_eq!(status, 200);
    let references = |rows: &Value| -> Vec<Value> {
        rows.as_array()
            .unwrap()
            .iter()
            .map(|row| row["trace_ref"].clone())
            .collect()
    };
    assert_eq!(references(&listed["summaries"]), references(&page["data"]));
}

#[rstest]
#[tokio::test]
async fn a_work_drilldown_includes_an_older_trace_only_with_usage_in_the_period(
    #[future(awt)] database: Database,
) {
    company::initialize(&database.sessions).await.unwrap();
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let before = format!("{} 23:59:59", day.pred_opt().unwrap());
    let after = format!("{day} 00:05:00");
    let newer = "cccccccccccccccccccccccccccccccc";
    insert(
        &database,
        "otel_traces",
        &[
            span(OWNED, "owner", &before, 0, json!({})),
            span(OWNED, "owner", &after, 1, json!({})),
            span(UNBILLED, "owner", &before, 0, json!({})),
            span(UNBILLED, "owner", &after, 1, json!({})),
            span(newer, "owner", &after, 0, json!({})),
        ],
    )
    .await;
    insert(&database, "spend_logs", &[json!({"request_id":"one","response_id":"one","team_id":"engineering","api_key":"key","user":"owner","trace_id":OWNED,"start_time":after,"model":"example","spend":0.5})]).await;
    let path =
        format!("/lens/company/matches?start={day}&end={day}&match=work:Awaiting%20analysis");
    let (status, result) = read(&server, ADMIN, &path).await;
    assert_eq!(status, 200);
    assert_eq!(
        result["data"],
        json!([{"trace_id":newer,"trace_ref":reference(newer)}, {"trace_id":OWNED,"trace_ref":reference(OWNED)}])
    );
    assert_eq!(result["next_cursor"], Value::Null);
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
#[case::gateway_and_traces("", json!([
    {"value":"team:finance","label":"Finance Ops","caption":"Research Org"},
    {"value":"team:engineering","label":"Platform","caption":""},
    {"value":"user:analyst","label":"analyst@example.com","caption":"Finance Ops"},
    {"value":"user:owner","label":"owner@example.com","caption":"Platform"}
]))]
#[case::traces_only("&gateway=false", json!([
    {"value":"team:engineering","label":"Platform","caption":""},
    {"value":"user:owner","label":"owner@example.com","caption":"Platform"}
]))]
#[case::search_by_team_id("&search=FINAN", json!([
    {"value":"team:finance","label":"Finance Ops","caption":"Research Org"},
    {"value":"user:analyst","label":"analyst@example.com","caption":"Finance Ops"}
]))]
#[case::search_by_team_name("&search=platf", json!([
    {"value":"team:engineering","label":"Platform","caption":""},
    {"value":"user:owner","label":"owner@example.com","caption":"Platform"}
]))]
#[case::search_by_org_name("&search=research", json!([
    {"value":"team:finance","label":"Finance Ops","caption":"Research Org"}
]))]
#[case::search_by_email("&search=owner%40example", json!([
    {"value":"user:owner","label":"owner@example.com","caption":"Platform"}
]))]
#[tokio::test]
async fn admins_find_scopes_in_the_period_without_usage_totals(
    #[future(awt)] database: Database,
    #[case] filter: &str,
    #[case] expected: Value,
) {
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let earlier = day - chrono::Days::new(3);
    insert(
        &database,
        "otel_traces",
        &[
            span(
                OWNED,
                "owner",
                &format!("{day} 12:00:00"),
                0,
                json!({"UserEmail":"owner@example.com"}),
            ),
            span(UNBILLED, "owner", &format!("{day} 12:00:00"), 0, json!({})),
            span(
                UNBILLED,
                "colleague",
                &format!("{day} 12:00:01"),
                1,
                json!({}),
            ),
            span(
                "ffffffffffffffffffffffffffffffff",
                "former",
                &format!("{earlier} 12:00:00"),
                0,
                json!({"TeamId":"retired"}),
            ),
        ],
    )
    .await;
    insert(
        &database,
        "spend_logs",
        &[
            json!({"request_id":"renamed","response_id":"renamed","team_id":"finance","team_alias":"Finance","api_key":"key","user":"analyst","metadata":r#"{"user_api_key_org_alias":"Old Org"}"#,"start_time":format!("{day} 08:00:00"),"model":"example","spend":0.5}),
            json!({"request_id":"gateway","response_id":"gateway","team_id":"finance","team_alias":"Finance Ops","api_key":"key","user":"analyst","metadata":r#"{"user_api_key_user_email":"analyst@example.com","user_api_key_org_alias":"Research Org"}"#,"start_time":format!("{day} 09:00:00"),"model":"example","spend":0.5}),
            json!({"request_id":"unnamed","response_id":"unnamed","team_id":"finance","api_key":"key","user":"analyst","start_time":format!("{day} 10:00:00"),"model":"example","spend":0.5}),
            json!({"request_id":"platform","response_id":"platform","team_id":"engineering","team_alias":"Platform","api_key":"key","user":"","start_time":format!("{day} 09:00:00"),"model":"example","spend":0.5}),
            json!({"request_id":"internal","response_id":"internal","team_id":"lens","api_key":"key","user":"judge","start_time":format!("{day} 09:00:00"),"model":"example","spend":0.5,"request_tags":["litellm-lens-analysis"]}),
            json!({"request_id":"old","response_id":"old","team_id":"retired","api_key":"key","user":"former","start_time":format!("{earlier} 09:00:00"),"model":"example","spend":0.5}),
        ],
    )
    .await;
    let path = format!("/lens/admin/company/directory?start={day}&end={day}{filter}");

    let (status, options) = read(&server, ADMIN, &path).await;

    assert_eq!((status, options), (200, expected));
    let member = delegated(Identity {
        user_id: Some("owner".into()),
        user_role: Role::InternalUser,
        team_id: Some("engineering".into()),
        ..Default::default()
    });
    assert_eq!(read(&server, &member, &path).await.0, 403);
}

#[rstest]
#[tokio::test]
async fn dashboard_resolves_user_emails_team_names_and_org_names(
    #[future(awt)] database: Database,
) {
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    insert(
        &database,
        "otel_traces",
        &[span(
            OWNED,
            "owner",
            &format!("{day} 12:00:00"),
            0,
            json!({"UserEmail":"owner@example.com"}),
        )],
    )
    .await;
    insert(
        &database,
        "spend_logs",
        &[
            json!({"request_id":"renamed","response_id":"renamed","team_id":"finance","team_alias":"Finance","api_key":"key","user":"analyst","metadata":r#"{"user_api_key_org_alias":"Old Org"}"#,"start_time":format!("{day} 08:00:00"),"model":"example","spend":0.5}),
            json!({"request_id":"gateway","response_id":"gateway","team_id":"finance","team_alias":"Finance Ops","api_key":"key","user":"analyst","metadata":r#"{"user_api_key_user_email":"analyst@example.com","user_api_key_org_alias":"Research Org"}"#,"start_time":format!("{day} 09:00:00"),"model":"example","spend":0.5}),
            json!({"request_id":"platform","response_id":"platform","team_id":"engineering","team_alias":"Platform","api_key":"key","user":"","metadata":r#"{"user_api_key_org_alias":"Core Org"}"#,"start_time":format!("{day} 09:00:00"),"model":"example","spend":0.5}),
        ],
    )
    .await;

    let (status, usage) = read(
        &server,
        ADMIN,
        &format!("/lens/company/dashboard?start={day}&end={day}&work_models=false"),
    )
    .await;

    assert_eq!(status, 200);
    assert_eq!(
        usage["user_emails"],
        json!({"analyst":"analyst@example.com","owner":"owner@example.com"})
    );
    assert_eq!(
        usage["team_names"],
        json!({"engineering":"Platform","finance":"Finance Ops"})
    );
    assert_eq!(
        usage["team_orgs"],
        json!({"engineering":"Core Org","finance":"Research Org"})
    );
    assert_eq!(
        usage["user_orgs"],
        json!({"analyst":["Old Org","Research Org"],"owner":["Core Org"]})
    );
}

#[rstest]
#[tokio::test]
async fn a_directory_page_is_capped_per_kind(#[future(awt)] database: Database) {
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let rows: Vec<Value> = (0..150)
        .map(|n| json!({"request_id":format!("r{n}"),"response_id":format!("r{n}"),"team_id":format!("team-{n:03}"),"api_key":"key","user":format!("user-{n:03}"),"start_time":format!("{day} 09:00:00"),"model":"example","spend":0.1}))
        .collect();
    insert(&database, "spend_logs", &rows).await;

    let (_, options) = read(
        &server,
        ADMIN,
        &format!("/lens/admin/company/directory?start={day}&end={day}"),
    )
    .await;
    let (_, narrowed) = read(
        &server,
        ADMIN,
        &format!("/lens/admin/company/directory?start={day}&end={day}&search=user-149"),
    )
    .await;

    let count = |kind: &str| {
        options
            .as_array()
            .unwrap()
            .iter()
            .filter(|option| option["value"].as_str().unwrap().starts_with(kind))
            .count()
    };
    assert_eq!((count("team:"), count("user:")), (101, 101));
    assert_eq!(
        narrowed,
        json!([{"value":"user:user-149","label":"user-149","caption":"team-149"}])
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

async fn post(server: &Server, credential: &str, path: &str, body: Value) -> (u16, Value) {
    let response = server
        .client
        .post(server.url.join(path).unwrap())
        .bearer_auth(credential)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

#[rstest]
#[tokio::test]
async fn outcomes_roll_up_spend_by_session_source_and_status(#[future(awt)] database: Database) {
    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive().pred_opt().unwrap();
    let at = format!("{day} 12:00:00");
    let ticketed = "cccccccccccccccccccccccccccccccc";
    let idle = "dddddddddddddddddddddddddddddddd";
    let tool = |input: &str, output: &str| {
        json!({"SpanAttributes":{"gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"Bash"},
               "Input":input,"Output":output})
    };
    insert(
        &database,
        "otel_traces",
        &[
            span(OWNED, "owner", &at, 0, json!({})),
            span(
                OWNED,
                "owner",
                &at,
                1,
                tool(
                    r#"{"command":"gh pr create --fill"}"#,
                    "https://github.com/example/app/pull/7\n",
                ),
            ),
            span(
                OWNED,
                "owner",
                &at,
                2,
                tool(
                    r#"{"command":"gh pr list"}"#,
                    "https://github.com/example/app/pull/1",
                ),
            ),
            span(ticketed, "owner", &at, 0, json!({})),
            span(idle, "owner", &at, 0, json!({})),
        ],
    )
    .await;
    let spend = |id: &str, trace: &str, amount: f64| {
        json!({"request_id":id,"response_id":id,"team_id":"engineering","api_key":"key","user":"owner",
               "trace_id":trace,"start_time":at,"model":"example","spend":amount})
    };
    insert(
        &database,
        "spend_logs",
        &[
            spend("one", OWNED, 0.5),
            spend("two", ticketed, 0.25),
            spend("three", idle, 0.25),
        ],
    )
    .await;

    let member = delegated(Identity {
        user_id: Some("owner".into()),
        user_role: Role::InternalUser,
        team_id: Some("engineering".into()),
        ..Default::default()
    });
    let merged = json!({"outcomes":[{"source":"github","external_id":"example/app#7","status":"completed",
                                     "url":"https://github.com/example/app/pull/7"}]});
    assert_eq!(
        post(&server, &member, "/lens/outcomes", merged.clone())
            .await
            .0,
        403
    );
    assert_eq!(
        post(&server, ADMIN, "/lens/outcomes", json!({"outcomes":[]}))
            .await
            .0,
        400
    );
    assert_eq!(
        post(&server, ADMIN, "/lens/outcomes", merged).await,
        (200, json!({"outcomes":1,"links":0}))
    );
    let ticket = json!({"outcomes":[{"source":"jira","external_id":"PROJ-1","status":"open",
                                     "trace_refs":[reference(ticketed).to_lowercase()]}]});
    assert_eq!(
        post(&server, ADMIN, "/lens/outcomes", ticket).await,
        (200, json!({"outcomes":1,"links":1}))
    );

    let (status, rolled) = read(
        &server,
        ADMIN,
        &format!("/lens/company/outcomes?start={day}&end={day}"),
    )
    .await;
    assert_eq!(status, 200);
    let totals = &rolled["totals"];
    assert_eq!(totals["spend"], 1.0);
    assert_eq!(totals["sessions"], 3);
    assert_eq!(totals["outcome_sessions"], 2);
    assert_eq!(totals["outcome_spend"], 0.75);
    assert_eq!(totals["outcomes"], 2);
    assert_eq!(totals["completed"], 1);
    assert_eq!(
        rolled["sources"],
        json!([
            {"label":"github","spend":0.5,"sessions":1,"outcome_sessions":1,"outcome_spend":0.5,"outcomes":1,"completed":1},
            {"label":"jira","spend":0.25,"sessions":1,"outcome_sessions":1,"outcome_spend":0.25,"outcomes":1,"completed":0}
        ])
    );
    assert_eq!(rolled["users"][0]["label"], "owner");
    assert_eq!(rolled["users"][0]["outcomes"], 2);

    let (status, own) = read(
        &server,
        &member,
        &format!("/lens/company/outcomes?start={day}&end={day}"),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(own["totals"]["outcomes"], 2);
}

fn debugging() -> wiremock::ResponseTemplate {
    wiremock::ResponseTemplate::new(200).set_body_json(json!({"answers":{
        "work":{"type":"choice","choice":"Debugging","confidence":1.0},
        "routine":{"type":"noul","noul":0.2},"offline":{"type":"noul","noul":0.1},
        "difficulty":{"type":"score","score":3.2,"confidence":0.8,"probabilities":{"0":0.0,"1":0.0,"2":0.0,"3":0.8,"4":0.2}}
    }}))
}

async fn judge(
    respond: impl Fn(&wiremock::Request) -> wiremock::ResponseTemplate + Send + Sync + 'static,
) -> (wiremock::MockServer, Models) {
    use lens_decisions::{Deployment, Provider, Secret};
    use lens_server::models::ModelCatalog;
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};

    let provider = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(respond)
        .mount(&provider)
        .await;
    Mock::given(method("GET"))
        .and(wiremock::matchers::path("/model_group/info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[
            {"model_group":"vector","mode":"embedding"},
            {"model_group":"writer","mode":"chat","input_cost_per_token":0.0,"output_cost_per_token":0.0,"max_output_tokens":8192}
        ]})))
        .mount(&provider)
        .await;
    let models = Models::new(
        vec![],
        vec![Deployment {
            name: "judge".into(),
            model: "typesafe/jev-latest".into(),
            provider: Provider::Typesafe,
            max_input_tokens: None,
            api_base: Some(provider.uri().parse().unwrap()),
            api_key: Some(Secret::new("synthetic-test-key")),
        }],
        None,
        Some(
            litellm_lens::gateway::GatewayConfig::new(&provider.uri(), "synthetic-test-key".into())
                .unwrap(),
        ),
    )
    .unwrap();
    assert!(models.refresh().await.connected);
    (provider, models)
}

async fn judged_workspace(database: &Database) {
    use litellm_storage_clickhouse::state::Change;
    for (key, value) in [
        (
            company::POLICY,
            json!({"mode":"company","company_since_ms":0}),
        ),
        (
            "company/config",
            json!({"model":"judge","embedding_model":"vector","efficient_model":"writer","smart_model":"writer",
                   "categories":["Debugging"],"signals":[]}),
        ),
    ] {
        database
            .sessions
            .commit(vec![Change {
                previous: database.sessions.read(key).await.unwrap(),
                value,
            }])
            .await
            .unwrap();
    }
}

fn steps(request: &wiremock::Request) -> Vec<String> {
    let body: Value = serde_json::from_slice(&request.body).unwrap();
    body["state"]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|step| step["content"].as_str().unwrap().trim().to_owned())
        .collect()
}

#[rstest]
#[tokio::test]
async fn automatic_work_analysis_drains_history_and_new_sessions(
    #[future(awt)] database: Database,
) {
    use litellm_storage_clickhouse::state::Change;
    let (_provider, models) = judge(|_| debugging()).await;
    judged_workspace(&database).await;
    let cutoff = chrono::Utc::now() - chrono::Duration::minutes(3);
    let previous = database.sessions.read(company::POLICY).await.unwrap();
    database
        .sessions
        .commit(vec![Change {
            previous,
            value: json!({"mode":"company","company_since_ms":cutoff.timestamp_millis()}),
        }])
        .await
        .unwrap();
    let old = (cutoff - chrono::Duration::hours(2))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    let active = (cutoff + chrono::Duration::minutes(1))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    let history: Vec<_> = (1..=13)
        .map(|n| {
            span(
                &format!("{n:032x}"),
                "owner",
                &old,
                0,
                json!({"Input":"Debug a test"}),
            )
        })
        .collect();
    insert(&database, "otel_traces", &history).await;
    insert(
        &database,
        "otel_traces",
        &[span(
            OWNED,
            "owner",
            &active,
            0,
            json!({"Input":"Inspect the failing test"}),
        )],
    )
    .await;
    let server = database
        .serve_with_gateway(false, vec![], models.clone())
        .await;
    let service = company::CompanyWorker {
        wake: Default::default(),
        models,
        state: database.state.clone(),
        store: database.sessions.clone(),
    };
    let task = tokio::spawn(service.clone().serve());
    let wait_for = async |count| {
        tokio::time::timeout(Duration::from_secs(40), async {
            loop {
                let work = analyzed(&database).await;
                if work.len() == count {
                    break work;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap()
    };
    assert_eq!(wait_for(1).await[0]["TraceRef"], reference(OWNED));
    let (_, settings) = read(&server, ADMIN, "/lens/company/config").await;
    let mut config = settings["config"].clone();
    config["include_past_sessions"] = json!(true);
    let saved = server
        .client
        .put(server.url.join("/lens/company/config").unwrap())
        .bearer_auth(ADMIN)
        .json(&json!({"revision":settings["revision"],"config":config}))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), 204);
    service.wake.notify();
    assert_eq!(wait_for(14).await[0]["Category"], "Debugging");
    task.abort();
    let _ = task.await;
}

#[rstest]
#[tokio::test]
async fn company_background_analysis_can_be_paused_and_resumed(#[future(awt)] database: Database) {
    use std::sync::Arc;
    use tokio::sync::Notify;

    let called = Arc::new(Notify::new());
    let observed = called.clone();
    let (_provider, models) = judge(move |_| {
        observed.notify_one();
        debugging()
    })
    .await;
    judged_workspace(&database).await;
    let server = database
        .serve_with_gateway(false, vec![], models.clone())
        .await;
    let (_, initial) = read(&server, ADMIN, "/lens/company/config").await;
    assert_eq!(initial["config"]["background_analysis"], true);
    let save = |revision: Value, config: Value| {
        server
            .client
            .put(server.url.join("/lens/company/config").unwrap())
            .bearer_auth(ADMIN)
            .json(&json!({"revision":revision,"config":config,"return_config":true}))
            .send()
    };
    let mut off = initial["config"].clone();
    off["background_analysis"] = json!(false);
    let paused = save(initial["revision"].clone(), off.clone())
        .await
        .unwrap();
    assert_eq!(paused.status(), 200);
    assert_eq!(paused.json::<Value>().await.unwrap()["config"], off);

    let (_, stored) = read(&server, ADMIN, "/lens/company/config").await;
    assert_eq!(stored["config"]["background_analysis"], false);
    let mut legacy_config = initial["config"].clone();
    legacy_config
        .as_object_mut()
        .unwrap()
        .remove("background_analysis");
    let legacy = save(stored["revision"].clone(), legacy_config)
        .await
        .unwrap();
    assert_eq!(legacy.status(), 200);
    let paused: Value = legacy.json().await.unwrap();
    assert_eq!(paused["config"]["background_analysis"], false);

    let at = (chrono::Utc::now() - chrono::Duration::hours(1))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    insert(
        &database,
        "otel_traces",
        &[span(
            OWNED,
            "owner",
            &at,
            0,
            json!({"Input":"Find the bug"}),
        )],
    )
    .await;
    let worker = company::CompanyWorker {
        wake: Default::default(),
        models,
        state: database.state.clone(),
        store: database.sessions.clone(),
    };
    let task = tokio::spawn(worker.clone().serve());
    assert!(
        tokio::time::timeout(Duration::from_secs(2), called.notified())
            .await
            .is_err()
    );
    let resumed = save(paused["revision"].clone(), initial["config"].clone())
        .await
        .unwrap();
    assert_eq!(resumed.status(), 200);
    worker.wake.notify();
    tokio::time::timeout(Duration::from_secs(15), called.notified())
        .await
        .unwrap();
    task.abort();
}

#[rstest]
#[case::same_worker(true)]
#[case::another_worker(false)]
#[tokio::test]
async fn pausing_company_analysis_saves_in_flight_work_and_releases_the_lease(
    #[future(awt)] database: Database,
    #[case] wake_worker: bool,
) {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    let called = Arc::new(Notify::new());
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = called.clone();
    let count = requests.clone();
    let (_provider, models) = judge(move |_| {
        count.fetch_add(1, Ordering::SeqCst);
        observed.notify_one();
        debugging().set_delay(Duration::from_secs(3))
    })
    .await;
    judged_workspace(&database).await;
    let server = database
        .serve_with_gateway(false, vec![], models.clone())
        .await;
    let at = (chrono::Utc::now() - chrono::Duration::hours(1))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    insert(
        &database,
        "otel_traces",
        &[
            span(OWNED, "owner", &at, 0, json!({"Input":"Find the bug"})),
            span(
                UNBILLED,
                "owner",
                &at,
                0,
                json!({"Input":"Find another bug"}),
            ),
        ],
    )
    .await;
    let worker = company::CompanyWorker {
        wake: Default::default(),
        models,
        state: database.state.clone(),
        store: database.sessions.clone(),
    };
    let task = tokio::spawn(worker.clone().serve());
    tokio::time::timeout(Duration::from_secs(10), called.notified())
        .await
        .unwrap();
    let (_, initial) = read(&server, ADMIN, "/lens/company/config").await;
    let mut off = initial["config"].clone();
    off["background_analysis"] = json!(false);
    let saved = server
        .client
        .put(server.url.join("/lens/company/config").unwrap())
        .bearer_auth(ADMIN)
        .json(&json!({"revision":initial["revision"],"config":off}))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), 204);
    if wake_worker {
        worker.wake.notify();
    }
    tokio::time::timeout(Duration::from_secs(8), async {
        while !database
            .sessions
            .read("company/worker")
            .await
            .unwrap()
            .value
            .is_null()
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("worker releases the lease after draining its in-flight response");
    let work = analyzed(&database).await;
    assert_eq!(work.len(), 1);
    assert_eq!(work[0]["Category"], "Debugging");
    assert_eq!(requests.load(Ordering::SeqCst), 1);
    task.abort();
}

#[rstest]
#[tokio::test]
async fn a_session_is_judged_from_its_own_sampled_steps_read_in_one_pass(
    #[future(awt)] database: Database,
) {
    use std::sync::{Arc, Mutex};

    let seen = Arc::new(Mutex::new(Vec::new()));
    let observed = seen.clone();
    let (_provider, models) = judge(move |request: &wiremock::Request| {
        observed.lock().unwrap().push(steps(request));
        debugging()
    })
    .await;
    let hour = chrono::Utc::now() - chrono::Duration::hours(2);
    let at = |second: u8| {
        (hour + chrono::Duration::seconds(i64::from(second)))
            .format("%Y-%m-%d %H:%M:%S")
            .to_string()
    };
    let long = format!("{:032x}", 1);
    let short = format!("{:032x}", 2);
    let silent = format!("{:032x}", 3);
    let mut spans: Vec<_> = (0..30)
        .map(|n| {
            span(
                &long,
                "owner",
                &at(n),
                n,
                json!({"Input": format!("step-{n:02}")}),
            )
        })
        .collect();
    spans.push(span(
        &long,
        "owner",
        &at(6),
        6,
        json!({"Input":"step-06 corrected","EngineReceivedMs":2}),
    ));
    spans.push(span(
        &short,
        "owner",
        &at(3),
        0,
        json!({"Input":json!({"input":[{"role":"system","content":"environment"},{"role":"user","content":[{"type":"input_text","text":"other-00"}]}]}).to_string()}),
    ));
    spans.push(span(
        &short,
        "owner",
        &at(9),
        1,
        json!({"Output":json!([{"role":"assistant","parts":[{"type":"text","content":"other-01"}]}]).to_string()}),
    ));
    spans.extend([
        span(&short, "owner", &at(10), 2, json!({"ObservationType":"tool","Output":"tool evidence"})),
        span(&silent, "owner", &at(7), 3, json!({"Output":json!({"type":"function_call_output","output":"tool result"}).to_string()})),
        span(&silent, "owner", &at(4), 0, json!({"Input":" \t\n", "Output":"{}"})),
        span(&silent, "owner", &at(5), 1, json!({"Input":"[]", "Output":json!([
            {"role":"system","content":"System instructions"},
            {"role":"assistant","content":"","tool_calls":[{"function":{"name":"search","arguments":"{}"}}]},
            {"role":"user","content":[{"type":"image_url","image_url":{"url":"image"}}]}
        ]).to_string()})),
        span(&silent, "owner", &at(6), 2, json!({"ObservationType":"tool","Output":"tool result"})),
    ]);
    insert(&database, "otel_traces", &spans).await;
    judged_workspace(&database).await;

    let server = database.serve(false).await;
    let range = format!(
        "start={}&end={}",
        hour.date_naive(),
        chrono::Utc::now().date_naive()
    );
    let pending = format!("/lens/company/work-pending?{range}");
    let (status, before) = read(&server, ADMIN, &pending).await;
    assert_eq!((status, &before["sessions"]), (200, &json!(2)));
    let (_, dashboard) = read(&server, ADMIN, &format!("/lens/company/dashboard?{range}")).await;
    assert_eq!(dashboard["totals"]["sessions"], 3);

    let worker = company::CompanyWorker {
        wake: Default::default(),
        models,
        state: database.state.clone(),
        store: database.sessions.clone(),
    };
    let task = tokio::spawn(worker.serve());
    tokio::time::timeout(Duration::from_secs(20), async {
        while analyzed(&database).await.len() != 3 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    task.abort();
    let _ = task.await;

    let work = analyzed(&database).await;
    let category = |trace: &str| {
        work.iter()
            .find(|row| row["TraceRef"] == reference(trace))
            .map(|row| row["Category"].as_str().unwrap().to_owned())
    };
    assert_eq!(category(&long).as_deref(), Some("Debugging"));
    assert_eq!(category(&short).as_deref(), Some("Debugging"));
    assert_eq!(category(&silent).as_deref(), Some(""));
    let mut requests = seen.lock().unwrap().clone();
    requests.sort();
    let sampled: Vec<String> = (0..30)
        .filter(|n| n % 3 == 0 || *n == 29)
        .map(|n| {
            if n == 6 {
                "step-06 corrected".to_owned()
            } else {
                format!("step-{n:02}")
            }
        })
        .collect();
    assert_eq!(
        requests,
        [
            vec![
                "other-00".to_owned(),
                "other-01".to_owned(),
                "tool evidence".to_owned()
            ],
            sampled
        ]
    );
    let (_, finished) = read(&server, ADMIN, &pending).await;
    assert_eq!(finished["sessions"], 0);
    insert(
        &database,
        "otel_traces",
        &[span(
            &silent,
            "owner",
            &at(30),
            4,
            json!({"Output":json!({"role":"assistant","content":"late reply"}).to_string()}),
        )],
    )
    .await;
    let (_, resumed) = read(&server, ADMIN, &pending).await;
    assert_eq!(resumed["sessions"], 1);
    let (_, scoped) = read(
        &server,
        ADMIN,
        &format!("{pending}&scope=user:someone-else"),
    )
    .await;
    assert_eq!(scoped["sessions"], 0);
}

#[rstest]
#[tokio::test]
async fn advertised_quota_without_spare_headroom_holds_the_next_sessions(
    #[future(awt)] database: Database,
) {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    let (_provider, models) = judge(move |_: &wiremock::Request| {
        observed.fetch_add(1, Ordering::SeqCst);
        debugging()
            .insert_header("x-ratelimit-limit-requests", "100")
            .insert_header("x-ratelimit-remaining-requests", "50")
    })
    .await;
    let at = (chrono::Utc::now() - chrono::Duration::hours(2))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    let spans: Vec<_> = (1..=4)
        .map(|n| {
            span(
                &format!("{n:032x}"),
                "owner",
                &at,
                0,
                json!({"Input":"Inspect the failing tests"}),
            )
        })
        .collect();
    insert(&database, "otel_traces", &spans).await;
    judged_workspace(&database).await;

    let worker = tokio::spawn(
        company::CompanyWorker {
            wake: Default::default(),
            models,
            state: database.state.clone(),
            store: database.sessions.clone(),
        }
        .serve(),
    );
    tokio::time::timeout(Duration::from_secs(20), async {
        while analyzed(&database).await.is_empty() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    worker.abort();

    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(analyzed(&database).await.len(), 1);
}

#[rstest]
#[tokio::test]
async fn a_rate_limit_at_a_material_rate_halves_the_pace_after_the_pause(
    #[future(awt)] database: Database,
) {
    use std::sync::{Arc, Mutex};

    let calls = Arc::new(Mutex::new(Vec::new()));
    let observed = calls.clone();
    let (_provider, models) = judge(move |_: &wiremock::Request| {
        let mut times = observed.lock().unwrap();
        times.push(std::time::Instant::now());
        if times.len() == 41 {
            wiremock::ResponseTemplate::new(429).insert_header("retry-after", "1")
        } else {
            debugging()
        }
    })
    .await;
    let at = (chrono::Utc::now() - chrono::Duration::hours(2))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    let spans: Vec<_> = (1..=50)
        .map(|n| {
            span(
                &format!("{n:032x}"),
                "owner",
                &at,
                0,
                json!({"Input":"Inspect the failing tests"}),
            )
        })
        .collect();
    insert(&database, "otel_traces", &spans).await;
    judged_workspace(&database).await;

    let worker = tokio::spawn(
        company::CompanyWorker {
            wake: Default::default(),
            models,
            state: database.state.clone(),
            store: database.sessions.clone(),
        }
        .serve(),
    );
    let resumed = |times: &[std::time::Instant]| -> Vec<std::time::Instant> {
        match times.get(40) {
            Some(limited) => times
                .iter()
                .filter(|at| at.duration_since(*limited) >= Duration::from_millis(900))
                .copied()
                .collect(),
            None => Vec::new(),
        }
    };
    let key = format!("company/model-pause/{:x}", Sha256::digest(b"judge"));
    let pause = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let pause = database.sessions.read(&key).await.unwrap().value;
            if resumed(&calls.lock().unwrap()).len() >= 2 && pause["retry_at"].is_null() {
                break pause;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    worker.abort();

    let ceiling = pause["ceiling"]["per_minute"].as_f64().unwrap();
    assert!(
        (20.0..=24.0).contains(&ceiling),
        "half of the 41 to 48 requests sent in the minute before the limit, got {ceiling}"
    );
    let after = resumed(&calls.lock().unwrap());
    assert!(
        after[1].duration_since(after[0]) + Duration::from_millis(200)
            >= Duration::from_secs_f64(60.0 / ceiling)
    );
}

#[rstest]
#[tokio::test]
async fn a_second_rate_limit_at_a_low_rate_teaches_a_ceiling(#[future(awt)] database: Database) {
    use std::sync::{Arc, Mutex};

    let seen = Arc::new(Mutex::new((0, None::<std::time::Instant>, 0)));
    let observed = seen.clone();
    let (_provider, models) = judge(move |_: &wiremock::Request| {
        let mut seen = observed.lock().unwrap();
        let now = std::time::Instant::now();
        seen.0 += 1;
        let limited = match seen.1 {
            None => seen.0 == 2,
            Some(first) if now.duration_since(first) >= Duration::from_millis(900) => {
                seen.2 += 1;
                seen.2 == 2
            }
            Some(_) => false,
        };
        if limited {
            seen.1.get_or_insert(now);
            wiremock::ResponseTemplate::new(429).insert_header("retry-after", "1")
        } else {
            debugging()
        }
    })
    .await;
    let at = (chrono::Utc::now() - chrono::Duration::hours(2))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    let spans: Vec<_> = (1..=8)
        .map(|n| {
            span(
                &format!("{n:032x}"),
                "owner",
                &at,
                0,
                json!({"Input":"Inspect the failing tests"}),
            )
        })
        .collect();
    insert(&database, "otel_traces", &spans).await;
    judged_workspace(&database).await;

    let worker = tokio::spawn(
        company::CompanyWorker {
            wake: Default::default(),
            models,
            state: database.state.clone(),
            store: database.sessions.clone(),
        }
        .serve(),
    );
    let key = format!("company/model-pause/{:x}", Sha256::digest(b"judge"));
    let limited = |taught: bool| {
        let (database, key) = (&database, &key);
        async move {
            tokio::time::timeout(Duration::from_secs(20), async {
                loop {
                    let pause = database.sessions.read(key).await.unwrap().value;
                    if pause["limited_at"].is_string() && pause["ceiling"].is_null() != taught {
                        break pause;
                    }
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
            })
            .await
            .unwrap()
        }
    };
    limited(false).await;
    let pause = limited(true).await;
    worker.abort();

    assert_eq!(
        pause["ceiling"]["per_minute"], 6.0,
        "half of the few requests sent, held at one request every ten seconds"
    );
}

#[rstest]
#[tokio::test]
async fn provider_cooldown_survives_restart_and_preserves_finished_work(
    #[future(awt)] database: Database,
) {
    use litellm_storage_clickhouse::state::Change;
    use std::sync::{Arc, Mutex};
    use wiremock::{Request, ResponseTemplate};

    let calls = Arc::new(Mutex::new(Vec::new()));
    let observed = calls.clone();
    let (_provider, models) = judge(move |_: &Request| {
        let mut times = observed.lock().unwrap();
        times.push(std::time::Instant::now());
        if times.len() == 2 {
            ResponseTemplate::new(429).insert_header("llm_provider-retry-after", "2")
        } else {
            debugging()
        }
    })
    .await;
    let server = database
        .serve_with_gateway(false, Vec::new(), models.clone())
        .await;
    let recent = chrono::Utc::now() - chrono::Duration::minutes(5);
    let day = recent.date_naive();
    let at = recent.format("%Y-%m-%d %H:%M:%S").to_string();
    let traces: Vec<_> = (1..=5)
        .map(|n| {
            span(
                &format!("{n:032x}"),
                "owner",
                &at,
                0,
                json!({"Input":"Inspect the failing tests"}),
            )
        })
        .collect();
    insert(&database, "otel_traces", &traces).await;
    database
        .sessions
        .commit(vec![Change {
            previous: database.sessions.read(company::POLICY).await.unwrap(),
            value: json!({"mode":"company","company_since_ms":0}),
        }])
        .await
        .unwrap();
    let (_, initial) = read(&server, ADMIN, "/lens/company/config").await;
    let saved = server.client.put(server.url.join("/lens/company/config").unwrap())
        .bearer_auth(ADMIN)
        .json(&json!({"return_config":true,"analyze_recent":true,"revision":initial["revision"],"config":{
            "model":"judge","embedding_model":"vector","efficient_model":"writer","smart_model":"writer",
            "categories":["Debugging"],"signals":[]
        }}))
        .send().await.unwrap();
    assert_eq!(saved.status(), 200);
    let confirmed: Value = saved.json().await.unwrap();
    let (_, saved) = read(&server, ADMIN, "/lens/company/config").await;
    assert_eq!(confirmed["revision"], saved["revision"]);
    assert_eq!(confirmed["config"], saved["config"]);
    assert_eq!(confirmed["recent_sample"], json!({"size":5,"processed":0}));
    assert_eq!(saved["recent_sample"]["size"], 5);
    let service = company::CompanyWorker {
        wake: Default::default(),
        models,
        state: database.state.clone(),
        store: database.sessions.clone(),
    };
    let first = tokio::spawn(service.clone().serve());
    tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            let (_, config) = read(&server, ADMIN, "/lens/company/config").await;
            if config["analysis_pause"]["reason"] == "rate_limited" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    first.abort();
    let _ = first.await;
    let (_, summary) = read(
        &server,
        ADMIN,
        &format!("/lens/company/breakdown?start={day}&end={day}"),
    )
    .await;
    let answered = calls.lock().unwrap().len() - 1;
    assert!(answered >= 1);
    assert_eq!(summary["rows"][0]["traces"], answered);
    assert_eq!(summary["rows"][0]["name"], "Debugging");
    let latest = summary["rows"][0]["latest"].as_array().unwrap();
    assert_eq!(latest[1], reference(latest[0].as_str().unwrap()));
    let replacement = tokio::spawn(service.clone().serve());
    tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            if analyzed(&database).await.len() == 5
                && database
                    .sessions
                    .read("company/worker")
                    .await
                    .unwrap()
                    .value
                    .is_null()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    replacement.abort();
    let _ = replacement.await;
    let (_, config) = read(&server, ADMIN, "/lens/company/config").await;
    assert!(config["analysis_pause"].is_null());
    let (_, usage) = read(
        &server,
        ADMIN,
        &format!("/lens/company/dashboard?start={day}&end={day}"),
    )
    .await;
    let debugging = &usage["groups"]["work"]["Debugging"];
    assert_eq!(debugging["rated"], 5);
    assert!((debugging["difficulty"].as_f64().unwrap() - 5.0 * 4.2).abs() < 1e-4);
    assert_eq!(usage["totals"]["rated"], 5);
    insert(
        &database,
        "otel_traces",
        &[
            span(
                OWNED,
                "owner",
                &format!("{} 12:00:00", day.pred_opt().unwrap()),
                0,
                json!({"Input":"Review a second failure"}),
            ),
            span(
                &format!("{:032x}", 1),
                "owner",
                &(recent + chrono::Duration::minutes(1))
                    .format("%Y-%m-%d %H:%M:%S")
                    .to_string(),
                1,
                json!({"Input":"Continue investigating"}),
            ),
        ],
    )
    .await;
    let restart = tokio::spawn(service.serve());
    tokio::time::timeout(Duration::from_secs(12), async {
        while analyzed(&database).await.len() != 6 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    restart.abort();
    let _ = restart.await;
    let times = calls.lock().unwrap();
    assert_eq!(times.len(), 7);
    assert!(times[3].duration_since(times[1]) >= Duration::from_secs(2));
}

fn rounded(value: &Value) -> Value {
    match value {
        Value::Number(number) if number.is_f64() => {
            json!((number.as_f64().unwrap() * 1e9).round() / 1e9)
        }
        Value::Array(items) => Value::Array(items.iter().map(rounded).collect()),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .filter(|(key, _)| *key != "exact")
                .map(|(key, value)| (key.clone(), rounded(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

const SHARED: &str = "cccccccccccccccccccccccccccccccc";
const OVERNIGHT: &str = "dddddddddddddddddddddddddddddddd";

#[rstest]
#[tokio::test]
async fn model_breakdown_replaces_the_preview_before_session_counts_finish(
    #[future(awt)] database: Database,
) {
    use litellm_storage_clickhouse::state::Change;

    let server = database.serve(false).await;
    let day = chrono::Utc::now().date_naive();
    database
        .sessions
        .commit(vec![Change {
            previous: database.sessions.read(company::POLICY).await.unwrap(),
            value: json!({"mode":"company","company_since_ms":0}),
        }])
        .await
        .unwrap();
    let storage = &database.state.storage;
    execute_statement(
        &storage.client,
        storage.config.storage().writer(),
        &format!("INSERT INTO `{}`.spend_logs (request_id, start_time, end_time, model, user, prompt_tokens, completion_tokens)
            SELECT toString(number), toDateTime('{day}'), toDateTime('{day}'), toString(number%8), if(number=2001,'other','owner'), 4, 3 FROM numbers(2002)",
            storage.config.storage().database()),
        Duration::from_secs(10),
    ).await.unwrap();
    let path = format!("/lens/company/breakdown?start={day}&end={day}&scope=user:owner");
    let (status, preview) = read(&server, ADMIN, &path).await;
    assert_eq!(status, 200);
    assert_eq!(preview["sample_size"], 2000);
    assert!(preview.get("billing").is_none());

    execute_statement(
        &storage.client,
        storage.config.storage().writer(),
        &format!("ALTER TABLE `{}`.lens_company_usage_stage ADD CONSTRAINT interrupt_sessions CHECK Derived=0", storage.config.storage().database()),
        Duration::from_secs(10),
    ).await.unwrap();
    let worker = company::UsageWorker {
        state: database.state.clone(),
        store: database.sessions.clone(),
        refresh: Duration::ZERO,
        owner: "rollup-test".into(),
        bucket_sessions: 1000,
    };
    assert!(worker.settle().await.is_err());
    let (status, complete) = read(&server, ADMIN, &path).await;
    assert_eq!(status, 200);
    assert!(complete.get("sample_size").is_none());
    assert_eq!(complete["rows"].as_array().unwrap().len(), 6);
    assert_eq!(complete["rows"][0]["responses"], 251);
    assert_eq!(complete["billing"]["responses"], 2001);
    assert_eq!(complete["billing"]["tokens"], 2001 * 7);
}

#[rstest]
#[tokio::test]
async fn a_failed_session_count_resumes_without_rewriting_the_day(
    #[future(awt)] database: Database,
) {
    use litellm_storage_clickhouse::state::Change;

    let server = database.serve(false).await;
    let today = chrono::Utc::now().date_naive();
    database
        .sessions
        .commit(vec![Change {
            previous: database.sessions.read(company::POLICY).await.unwrap(),
            value: json!({"mode":"company","company_since_ms":0}),
        }])
        .await
        .unwrap();
    insert(
        &database,
        "spend_logs",
        &[json!({"request_id":"example","response_id":"example","user":"person","start_time":format!("{today} 00:00:00")})],
    )
    .await;
    let storage = &database.state.storage;
    let stage = format!(
        "`{}`.lens_company_usage_stage",
        storage.config.storage().database()
    );
    let alter = async |clause: &str| {
        execute_statement(
            &storage.client,
            storage.config.storage().writer(),
            &format!("ALTER TABLE {stage} {clause}"),
            Duration::from_secs(10),
        )
        .await
        .unwrap()
    };
    let worker = company::UsageWorker {
        state: database.state.clone(),
        store: database.sessions.clone(),
        refresh: Duration::ZERO,
        owner: "example-worker".into(),
        bucket_sessions: 1000,
    };
    alter("ADD CONSTRAINT interrupt CHECK Derived=0").await;
    assert!(worker.settle().await.is_err());

    alter("DROP CONSTRAINT interrupt, ADD CONSTRAINT preserve_finished_day CHECK Derived=1").await;
    worker.settle().await.unwrap();
    let (status, result) = read(&server, ADMIN, "/lens/company/dashboard?days=1").await;
    assert_eq!(status, 200);
    assert_eq!(result["exact"]["source"], "rollup");
    assert_eq!(result["totals"]["calls"], 1);
    assert_eq!(result["totals"]["sessions"], 1);
}

#[rstest]
#[case::everyone("")]
#[case::latest_day_only("&days=1")]
#[case::one_team("&scope=team:engineering")]
#[case::user_with_a_shared_trace("&scope=user:owner")]
#[case::user_with_a_gateway_session_across_days("&scope=user:colleague")]
#[tokio::test]
async fn rolled_usage_equals_the_direct_read_and_follows_late_arrivals(
    #[future(awt)] database: Database,
    #[case] filter: &str,
) {
    use litellm_storage_clickhouse::state::Change;

    let server = database.serve(false).await;
    database
        .sessions
        .commit(vec![Change {
            previous: database.sessions.read(company::POLICY).await.unwrap(),
            value: json!({"mode":"company","company_since_ms":0}),
        }])
        .await
        .unwrap();
    let today = chrono::Utc::now().date_naive();
    let (earlier, later) = (today - chrono::Days::new(2), today - chrono::Days::new(1));
    let llm = |response: &str| json!({"SpanAttributes":{"gen_ai.operation.name":"chat","gen_ai.response.id":response}});
    insert(
        &database,
        "otel_traces",
        &[
            span(OWNED, "owner", &format!("{later} 12:00:00"), 0, json!({})),
            span(
                OWNED,
                "owner",
                &format!("{later} 12:00:01"),
                1,
                llm("traced"),
            ),
            span(
                OWNED,
                "owner",
                &format!("{later} 12:00:02"),
                2,
                llm("linked-by-response"),
            ),
            span(
                SHARED,
                "owner",
                &format!("{later} 13:00:00"),
                0,
                llm("shared-owner"),
            ),
            span(
                SHARED,
                "colleague",
                &format!("{later} 13:00:01"),
                1,
                llm("shared-colleague"),
            ),
            span(
                OVERNIGHT,
                "owner",
                &format!("{earlier} 23:59:58"),
                0,
                llm("before-midnight"),
            ),
            span(
                OVERNIGHT,
                "owner",
                &format!("{later} 00:00:02"),
                1,
                llm("after-midnight"),
            ),
            span(
                UNBILLED,
                "colleague",
                &format!("{later} 14:00:00"),
                0,
                json!({}),
            ),
        ],
    )
    .await;
    let spend = |request: &str, user: &str, trace: &str, at: String, extra: Value| {
        let mut row = json!({"request_id":request,"response_id":request,"team_id":"engineering","api_key":"key","user":user,
            "trace_id":trace,"start_time":at,"end_time":at,"spend":0.125,"prompt_tokens":100,"completion_tokens":10,
            "model":"example-small","status":"success"});
        row.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        row
    };
    let noon = format!("{later} 12:00:01");
    insert(
        &database,
        "spend_logs",
        &[
            spend("traced", "owner", OWNED, noon.clone(), json!({"spend":9.0})),
            spend(
                "traced",
                "owner",
                OWNED,
                noon.clone(),
                json!({"spend":0.5,"end_time":format!("{later} 12:00:05")}),
            ),
            spend(
                "linked-by-response",
                "owner",
                "",
                noon.clone(),
                json!({"status":"failure"}),
            ),
            spend(
                "shared-owner",
                "owner",
                SHARED,
                format!("{later} 13:00:00"),
                json!({}),
            ),
            spend(
                "shared-colleague",
                "colleague",
                SHARED,
                format!("{later} 13:00:01"),
                json!({"model":"example-large"}),
            ),
            spend(
                "before-midnight",
                "owner",
                OVERNIGHT,
                format!("{earlier} 23:59:58"),
                json!({}),
            ),
            spend(
                "after-midnight",
                "owner",
                OVERNIGHT,
                format!("{later} 00:00:02"),
                json!({}),
            ),
            spend(
                "chat-1",
                "colleague",
                "",
                format!("{earlier} 23:50:00"),
                json!({"session_id":"chat"}),
            ),
            spend(
                "chat-2",
                "colleague",
                "",
                format!("{later} 00:10:00"),
                json!({"session_id":"chat","model":"example-a"}),
            ),
            spend(
                "chat-3",
                "colleague",
                "",
                format!("{later} 00:20:00"),
                json!({"session_id":"chat","model":"example-a"}),
            ),
            spend(
                "unpriced",
                "colleague",
                "",
                noon.clone(),
                json!({"spend":null,"model":"","model_group":"example-group"}),
            ),
            spend(
                "internal",
                "owner",
                "",
                noon.clone(),
                json!({"request_tags":["litellm-lens-analysis"]}),
            ),
        ],
    )
    .await;

    let path = format!("/lens/company/dashboard?start={earlier}&end={later}{filter}");
    let path = if filter.contains("days=") {
        format!("/lens/company/dashboard?start={later}&end={later}")
    } else {
        path
    };
    let worker = company::UsageWorker {
        state: database.state.clone(),
        store: database.sessions.clone(),
        refresh: Duration::ZERO,
        owner: "rollup-test".into(),
        bucket_sessions: 1,
    };
    let (status, direct) = read(&server, ADMIN, &path).await;
    assert_eq!(
        (status, &direct["exact"]["source"]),
        (200, &json!("direct"))
    );
    let matches = path.replace("/dashboard?", "/matches?match=model:example-small&");
    let (status, direct_matches) = read(&server, ADMIN, &matches).await;
    assert_eq!(status, 200);
    let breakdown = path.replace("/dashboard?", "/breakdown?");
    let (status, direct_breakdown) = read(&server, ADMIN, &breakdown).await;
    assert_eq!(status, 200);
    worker.settle().await.unwrap();
    let (status, rolled) = read(&server, ADMIN, &path).await;
    assert_eq!(
        (status, &rolled["exact"]["source"]),
        (200, &json!("rollup"))
    );
    assert_eq!(rounded(&rolled), rounded(&direct));
    let (status, rolled_breakdown) = read(&server, ADMIN, &breakdown).await;
    assert_eq!(status, 200);
    assert_eq!(
        rounded(&rolled_breakdown["rows"]),
        rounded(&direct_breakdown["rows"])
    );
    assert_eq!(read(&server, ADMIN, &matches).await, (200, direct_matches));
    if filter.is_empty() {
        assert_eq!(rolled["work_top_models"]["Gateway only"], "example-a");
        assert_eq!(rolled["totals"]["calls"], 10);
        assert_eq!(rolled["totals"]["sessions"], 6);
        assert_eq!(rolled["groups"]["work"]["Gateway only"]["sessions"], 2);
        assert_eq!(rolled["groups"]["models"]["example-small"]["sessions"], 4);
    }

    insert(
        &database,
        "otel_traces",
        &[span(
            UNBILLED,
            "colleague",
            &format!("{later} 14:00:01"),
            1,
            llm("chat-3"),
        )],
    )
    .await;
    insert(
        &database,
        "spend_logs",
        &[
            spend(
                "arrived-late",
                "colleague",
                "",
                format!("{earlier} 08:00:00"),
                json!({"session_id":"chat"}),
            ),
            spend("owner-late", "owner", "", noon, json!({})),
        ],
    )
    .await;
    let standby = company::UsageWorker {
        owner: "rollup-standby".into(),
        ..worker.clone()
    };
    standby.settle().await.unwrap();
    let (_, fenced) = read(&server, ADMIN, &path).await;
    assert_eq!(fenced["exact"], rolled["exact"]);
    worker.settle().await.unwrap();
    let (_, refreshed) = read(&server, ADMIN, &path).await;
    assert_eq!(refreshed["exact"]["source"], "rollup");
    assert_ne!(refreshed["exact"], rolled["exact"]);
    database
        .sessions
        .commit(vec![Change {
            previous: database.sessions.read("company/usage-days").await.unwrap(),
            value: Value::Null,
        }])
        .await
        .unwrap();
    let (_, direct) = read(&server, ADMIN, &path).await;
    assert_eq!(direct["exact"]["source"], "direct");
    assert_eq!(rounded(&refreshed), rounded(&direct));
    assert_ne!(rounded(&refreshed), rounded(&rolled));
}
