mod datasets {
    pub mod support;
}
use datasets::support::{ADMIN, Database, Server, database};
use litellm_storage_clickhouse::{execute_statement, state::Change};
use rstest::rstest;
use serde_json::{Value, json};
use std::time::Duration;

const ROUTE: &str = "/lens/admin/trace-deletions";

async fn write(server: &Server, sql: &str) {
    let storage = &server.sources.0.storage;
    execute_statement(
        &storage.client,
        storage.config.storage().reader(),
        sql,
        Duration::from_secs(10),
    )
    .await
    .unwrap();
}

async fn call(server: &Server, suffix: &str, body: Option<Value>) -> Value {
    let url = format!("{}{ROUTE}{suffix}", server.url);
    let client = reqwest::Client::new();
    let request = match body {
        Some(body) => client.post(url).json(&body),
        None => client.get(url),
    };
    let response = request.bearer_auth(ADMIN).send().await.unwrap();
    let status = response.status();
    let data: Value = response.json().await.unwrap();
    assert!(status.is_success(), "{status} {data}");
    data
}

async fn count(server: &Server, sql: &str) -> Value {
    let storage = &server.sources.0.storage;
    let response = litellm_storage_clickhouse::execute_read(
        &storage.client,
        storage.config.storage().reader(),
        sql,
        &Default::default(),
    )
    .await
    .unwrap();
    serde_json::from_str::<Value>(&response).unwrap()["data"][0]["n"].clone()
}

async fn wait_for_job(server: &Server, path: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let job = call(server, path, None).await;
            if job["status"] != "running" {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap()
}

#[rstest]
#[case::one_service(json!({"scope":"service","service":"worker"}),1,2)]
#[case::all(json!({"scope":"all"}),2,1)]
#[tokio::test]
async fn frozen_preview_deletes_whole_traces_and_preserves_new_arrivals(
    #[future(awt)] database: Database,
    #[case] scope: Value,
    #[case] matched: u64,
    #[case] remaining: u64,
) {
    let server = database.serve(true).await;
    write(&server,"INSERT INTO otel_traces (Timestamp,TeamId,ApiKeyHash,TraceId,SpanId,ServiceName) VALUES (now64(),'a','one','same','1','worker'),(now64(),'a','one','same','2','child'),(now64(),'b','two','same','3','other')").await;
    write(
        &server,
        "INSERT INTO spend_logs (request_id, start_time, spend) VALUES ('kept',now64(),1)",
    )
    .await;
    let reference = count(
        &server,
        "SELECT hex(SHA256(concat('a',char(0),'one',char(0),'same'))) AS n",
    )
    .await;
    let previous = server.store.read("company/recent-sample").await.unwrap();
    server
        .store
        .commit(vec![Change {
            previous,
            value: json!([reference, "unrelated"]),
        }])
        .await
        .unwrap();
    let preview = call(&server, "/preview", Some(scope)).await;
    assert_eq!(preview["count"], matched);
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM otel_traces").await,
        3
    );
    write(&server,"INSERT INTO otel_traces (Timestamp,TeamId,ApiKeyHash,TraceId,SpanId,ServiceName) VALUES (now64()-INTERVAL 1 HOUR,'a','one','new','4','worker')").await;
    let path = format!("/{}", preview["id"].as_str().unwrap());
    let job = call(&server, &path, Some(json!({}))).await;
    assert_eq!(job["status"], "running");
    assert_eq!(job["total_steps"], 10);
    assert_eq!(job["step_label"], "Preparing deletion");
    assert!(job["started_at_ms"].is_i64());
    let done = wait_for_job(&server, &path).await;
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(done["total_steps"], 10);
    assert_eq!(done["step_label"], "Completed");
    assert!(done.get("eta_ms").is_none());
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM otel_traces").await,
        remaining
    );
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM spend_logs").await,
        1
    );
    assert_eq!(
        server
            .store
            .read("company/recent-sample")
            .await
            .unwrap()
            .value,
        json!(["unrelated"])
    );
    assert_eq!(count(&server,"SELECT toUInt32(uniqExact(tuple(TeamId,ApiKeyHash,TraceId))) AS n FROM agent_traces_by_key").await,remaining);
    assert_eq!(
        count(
            &server,
            "SELECT toUInt32(count()) AS n FROM otel_traces WHERE TraceId='new'"
        )
        .await,
        1
    );
    assert_eq!(
        call(&server, &path, Some(json!({}))).await["status"],
        "completed"
    );
}

#[rstest]
#[case::viewer("proxy_admin_viewer")]
#[case::user("internal_user")]
#[tokio::test]
async fn gateway_roles_without_admin_write_cannot_preview_or_confirm(
    #[future(awt)] database: Database,
    #[case] role: &str,
) {
    let server = database.serve(true).await;
    let now = chrono::Utc::now().timestamp();
    let jwt=jsonwebtoken::encode(&jsonwebtoken::Header::default(), &json!({
        "iss":"litellm","aud":"litellm-lens","sub":"fixture-user","iat":now,"exp":now+60,
        "identity":{"user_role":role,"user_id":"fixture-user","team_id":null,"org_id":null,"token":null,"models":[],"log_team_ids":[]}
    }), &jsonwebtoken::EncodingKey::from_secret(datasets::support::GATEWAY.as_bytes())).unwrap();
    let client = reqwest::Client::new();
    let preview = client
        .post(format!("{}{ROUTE}/preview", server.url))
        .bearer_auth(&jwt)
        .json(&json!({"scope":"all"}))
        .send()
        .await
        .unwrap();
    assert_eq!(preview.status(), 403);
    let confirm = client
        .post(format!("{}{ROUTE}/{}", server.url, uuid::Uuid::new_v4()))
        .bearer_auth(jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(confirm.status(), 403);
}

#[rstest]
#[case::span_and_rollup(
    "INSERT INTO otel_traces (Timestamp, TraceId, ServiceName) VALUES (now64(),'earlier','example')"
)]
#[case::rollup_only(
    "INSERT INTO agent_traces_by_key (StartTs, EndTs, TraceId, ServiceName, SpanCount) VALUES (now64(),now64(),'earlier','example',1)"
)]
#[tokio::test]
async fn resumes_a_partially_applied_job_on_another_server(
    #[future(awt)] database: Database,
    #[case] late_arrival: &str,
) {
    let server = database.serve(true).await;
    write(&server, "INSERT INTO otel_traces (Timestamp, TraceId, ServiceName) VALUES (now64(),'earlier','example')").await;
    let snap = call(&server, "/preview", Some(json!({"scope":"all"}))).await;
    let path = format!("/{}", snap["id"].as_str().unwrap());
    write(
        &server,
        "RENAME TABLE lens_trace_summaries TO summaries_unavailable",
    )
    .await;
    call(&server, &path, Some(json!({}))).await;
    let failed = wait_for_job(&server, &path).await;
    assert_eq!(failed["status"], "failed");
    assert!(failed.get("cleared_at_ms").is_none());
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM otel_traces").await,
        0
    );
    write(
        &server,
        "RENAME TABLE summaries_unavailable TO lens_trace_summaries",
    )
    .await;
    write(&server, late_arrival).await;
    write(&server, "INSERT INTO otel_traces (Timestamp, TraceId, ServiceName) VALUES (now64(),'later','example')").await;
    drop(server);
    let restarted = database.serve(true).await;
    assert_eq!(call(&restarted, &path, None).await, failed);
    call(&restarted, &path, Some(json!({}))).await;
    let done = wait_for_job(&restarted, &path).await;
    assert_eq!(done["status"], "completed");
    assert!(done["cleared_at_ms"].is_i64());
    assert_eq!(
        count(
            &restarted,
            "SELECT toUInt32(count()) AS n FROM otel_traces WHERE TraceId='earlier'"
        )
        .await,
        0
    );
    assert_eq!(
        count(
            &restarted,
            "SELECT toUInt32(count()) AS n FROM agent_traces_by_key WHERE TraceId='earlier'"
        )
        .await,
        0
    );
    assert_eq!(
        count(
            &restarted,
            "SELECT toUInt32(count()) AS n FROM otel_traces WHERE TraceId='later'"
        )
        .await,
        1
    );
    write(&restarted, "INSERT INTO otel_traces (Timestamp, TraceId, SpanId) VALUES (now64(),'earlier','after-completion')").await;
    assert_eq!(call(&restarted, &path, Some(json!({}))).await, done);
    assert_eq!(
        count(
            &restarted,
            "SELECT toUInt32(count()) AS n FROM otel_traces WHERE SpanId='after-completion'"
        )
        .await,
        1
    );
    assert_eq!(
        count(
            &restarted,
            "SELECT toUInt32(sum(SpanCount)) AS n FROM agent_traces_by_key WHERE TraceId='earlier'"
        )
        .await,
        1
    );
}

#[rstest]
#[case::idle_worker(false, false)]
#[case::already_polling(true, false)]
#[case::overlapping_legacy_locations(false, true)]
#[tokio::test]
async fn resume_finishes_the_saved_selection_while_span_mutations_are_stalled(
    #[future(awt)] database: Database,
    #[case] already_polling: bool,
    #[case] overlapping_locations: bool,
) {
    let server = database.serve(true).await;
    write(&server, &format!("ALTER TABLE otel_traces MODIFY SETTING enable_block_number_column=0, enable_block_offset_column={}", u8::from(overlapping_locations))).await;
    write(
        &server,
        "INSERT INTO otel_traces (Timestamp, TraceId) VALUES (now64(),'selected')",
    )
    .await;
    let preview = call(&server, "/preview", Some(json!({"scope":"activity"}))).await;
    write(&server, "INSERT INTO otel_traces (Timestamp, TraceId, ApiKeyHash) SELECT Timestamp, TraceId, 'other' FROM otel_traces").await;
    write(&server, "OPTIMIZE TABLE otel_traces FINAL").await;
    write(
        &server,
        &include_str!("../../traces-clickhouse/migrations/0056_span_patch_deletes.sql")
            .replace("{database}", &database.name),
    )
    .await;
    let path = format!("/{}", preview["id"].as_str().unwrap());
    let id = preview["id"].as_str().unwrap();
    write(&server, &format!("ALTER TABLE lens_trace_deletion_previews MOVE PARTITION '{id}' TO TABLE lens_trace_deletion_targets")).await;
    write(&server, "SYSTEM STOP MERGES otel_traces").await;
    write(
        &server,
        "ALTER TABLE otel_traces DELETE WHERE ServiceName='unrelated'",
    )
    .await;
    write(&server, &format!("ALTER TABLE otel_traces DELETE WHERE (TeamId, ApiKeyHash, TraceId) IN (SELECT TeamId, ApiKeyHash, TraceId FROM lens_trace_deletion_targets WHERE JobId=toUUID('{id}'))")).await;
    let mut saved = preview.clone();
    saved["status"] = json!("running");
    saved["step"] = json!(1);
    saved["step_submitted"] = json!(true);
    saved["step_parts_total"] = json!(1);
    saved["step_parts_left"] = json!(1);
    saved["last_progress_at_ms"] = json!(0);
    saved["started_at_ms"] = json!(0);
    saved["lease_until_ms"] = json!(0);
    let current = server.store.read("trace-deletion/current").await.unwrap();
    server
        .store
        .commit(vec![Change {
            previous: current,
            value: saved,
        }])
        .await
        .unwrap();
    write(
        &server,
        "INSERT INTO otel_traces (Timestamp, TraceId) VALUES (now64(),'later')",
    )
    .await;
    let server = if already_polling {
        let server = database.serve(true).await;
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let state = server
                    .store
                    .read("trace-deletion/current")
                    .await
                    .unwrap()
                    .value;
                if state["step_started_at_ms"].is_i64() && state["lease_until_ms"] == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        server
    } else {
        server
    };
    assert_eq!(
        call(&server, &path, None).await["wait_reason"],
        "no_progress"
    );
    let (first, again) = tokio::join!(
        call(&server, &path, Some(json!({}))),
        call(&server, &path, Some(json!({}))),
    );
    assert_eq!(first["id"], preview["id"]);
    assert_eq!(again["id"], preview["id"]);
    if overlapping_locations {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let job = call(&server, &path, None).await;
                assert_eq!(job["status"], "running");
                if job["step_label"]
                    == "Waiting for ClickHouse to finish the original span deletion"
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            count(
                &server,
                "SELECT groupArraySorted(3)((TraceId, ApiKeyHash)) AS n FROM otel_traces"
            )
            .await,
            json!([["later", ""], ["selected", ""], ["selected", "other"]])
        );
        call(&server, &path, Some(json!({}))).await;
        write(&server, "SYSTEM START MERGES otel_traces").await;
    }
    let done = wait_for_job(&server, &path).await;
    assert_eq!(done["status"], "completed");
    assert_eq!(done["id"], preview["id"]);
    assert_eq!(done["cutoff_ms"], preview["cutoff_ms"]);
    if !overlapping_locations {
        assert_eq!(
            count(&server, "SELECT toUInt32(count()) AS n FROM system.mutations WHERE database=currentDatabase() AND table='otel_traces' AND NOT is_done AND position(command,'unrelated') > 0").await,
            1
        );
    }
    assert_eq!(
        count(
            &server,
            "SELECT toUInt32(count()) AS n FROM otel_traces WHERE TraceId='selected' AND ApiKeyHash=''"
        )
        .await,
        0
    );
    assert_eq!(
        count(
            &server,
            "SELECT toUInt32(count()) AS n FROM otel_traces WHERE TraceId='later'"
        )
        .await,
        1
    );
    write(&server, "SYSTEM START MERGES otel_traces").await;
    write(&server, "OPTIMIZE TABLE otel_traces FINAL").await;
    assert_eq!(
        count(
            &server,
            "SELECT groupArraySorted(3)((TraceId, ApiKeyHash)) AS n FROM otel_traces"
        )
        .await,
        json!([["later", ""], ["selected", "other"]])
    );
}

#[rstest]
#[tokio::test]
async fn reports_progress_while_a_table_delete_runs_in_the_background(
    #[future(awt)] database: Database,
) {
    let server = database.serve(true).await;
    write(&server,"INSERT INTO otel_traces (Timestamp,TeamId,ApiKeyHash,TraceId,SpanId,ServiceName) VALUES (now64(),'a','one','same','1','worker')").await;
    let preview = call(&server, "/preview", Some(json!({"scope":"all"}))).await;
    let path = format!("/{}", preview["id"].as_str().unwrap());
    write(&server, "SYSTEM STOP MERGES otel_traces").await;
    call(&server, &path, Some(json!({}))).await;
    let waiting = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let job = call(&server, &path, None).await;
            if job.get("step_progress").is_some() {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(waiting["status"], "running", "{waiting}");
    assert_eq!(waiting["step_label"], "Deleting trace spans");
    assert_eq!(waiting["step_progress"], 0.0);
    tokio::time::sleep(Duration::from_secs(3)).await;
    let still = call(&server, &path, None).await;
    assert_eq!(still["status"], "running", "{still}");
    assert_eq!(still["step_label"], "Deleting trace spans");
    write(&server, "SYSTEM START MERGES otel_traces").await;
    let done = wait_for_job(&server, &path).await;
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM otel_traces").await,
        0
    );
}

#[rstest]
#[tokio::test]
async fn submits_its_own_delete_while_another_mutation_is_pending(
    #[future(awt)] database: Database,
) {
    let server = database.serve(true).await;
    write(&server,"INSERT INTO otel_traces (Timestamp,TeamId,ApiKeyHash,TraceId,SpanId,ServiceName) VALUES (now64(),'a','one','same','1','worker')").await;
    let preview = call(&server, "/preview", Some(json!({"scope":"all"}))).await;
    let id = preview["id"].as_str().unwrap();
    let path = format!("/{id}");
    write(&server, "SYSTEM STOP MERGES otel_traces").await;
    write(
        &server,
        "ALTER TABLE otel_traces DELETE WHERE ServiceName = 'unrelated'",
    )
    .await;
    call(&server, &path, Some(json!({}))).await;
    let own = format!(
        "SELECT toUInt32(count()) AS n FROM system.mutations WHERE database = currentDatabase() AND table = 'otel_traces' AND NOT is_done AND position(command, '{id}') > 0"
    );
    tokio::time::timeout(Duration::from_secs(30), async {
        while count(&server, &own).await == 0 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    write(&server, "SYSTEM START MERGES otel_traces").await;
    let done = wait_for_job(&server, &path).await;
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM otel_traces").await,
        0
    );
}

#[rstest]
#[tokio::test]
async fn resumes_after_partition_cleanup_before_completion_is_saved(
    #[future(awt)] database: Database,
) {
    let server = database.serve(true).await;
    write(
        &server,
        "INSERT INTO otel_traces (Timestamp, TraceId) VALUES (now64(),'first')",
    )
    .await;
    let preview = call(&server, "/preview", Some(json!({"scope":"all"}))).await;
    let id = preview["id"].as_str().unwrap();
    let path = format!("/{id}");
    call(&server, &path, Some(json!({}))).await;
    let mut checkpoint = wait_for_job(&server, &path).await;
    assert_eq!(checkpoint["status"], "completed");
    write(
        &server,
        &format!("ALTER TABLE lens_trace_deletion_targets DROP PARTITION '{id}'"),
    )
    .await;
    assert_eq!(
        count(
            &server,
            "SELECT toUInt32(count()) AS n FROM lens_trace_deletion_targets"
        )
        .await,
        0
    );
    checkpoint["status"] = json!("running");
    checkpoint.as_object_mut().unwrap().remove("cleared_at_ms");
    let current = server.store.read("trace-deletion/current").await.unwrap();
    let receipt = server
        .store
        .read(&format!("trace-deletion/completed/{id}"))
        .await
        .unwrap();
    server
        .store
        .commit(vec![
            Change {
                previous: current,
                value: checkpoint,
            },
            Change {
                previous: receipt,
                value: Value::Null,
            },
        ])
        .await
        .unwrap();
    drop(server);
    let restarted = database.serve(true).await;
    assert_eq!(wait_for_job(&restarted, &path).await["status"], "completed");
    write(
        &restarted,
        "INSERT INTO otel_traces (Timestamp, TraceId) VALUES (now64(),'second')",
    )
    .await;
    let next = call(&restarted, "/preview", Some(json!({"scope":"all"}))).await;
    assert_eq!(next["count"], 1);
    let next_path = format!("/{}", next["id"].as_str().unwrap());
    call(&restarted, &next_path, Some(json!({}))).await;
    assert_eq!(
        wait_for_job(&restarted, &next_path).await["status"],
        "completed"
    );
}

#[rstest]
#[case::missing(json!({}))]
#[case::empty_service(json!({"scope":"service","service":" " }))]
#[case::ambiguous(json!({"scope":"all","service":"example"}))]
#[tokio::test]
async fn requires_an_explicit_scope(#[future(awt)] database: Database, #[case] body: Value) {
    let server = database.serve(true).await;
    let response = reqwest::Client::new()
        .post(format!("{}{ROUTE}/preview", server.url))
        .bearer_auth(ADMIN)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 422);
}

#[rstest]
#[case::usage_only(0)]
#[case::with_traces(1)]
#[tokio::test]
async fn clears_only_lens_activity_through_the_preview_cutoff(
    #[future(awt)] database: Database,
    #[case] traces: u64,
) {
    let server = database.serve(true).await;
    write(&server, &format!("INSERT INTO otel_traces (Timestamp,TraceId) SELECT now64(),toString(number) FROM numbers({traces})")).await;
    write(
        &server,
        "INSERT INTO spend_logs (request_id, start_time, spend) VALUES ('old',now64(),4.57)",
    )
    .await;
    write(
        &server,
        "INSERT INTO lens_call_costs (key_value, start_time) VALUES ('old',now64())",
    )
    .await;
    write(
        &server,
        "INSERT INTO otel_logs (RecordId, Timestamp) VALUES ('old',now64())",
    )
    .await;
    write(
        &server,
        "INSERT INTO lens_company_usage (Day,Kind) VALUES (today(),'owner_sessions')",
    )
    .await;
    write(
        &server,
        "CREATE TABLE gateway_billing_sentinel (amount UInt32) ENGINE=Memory",
    )
    .await;
    write(&server, "INSERT INTO gateway_billing_sentinel VALUES (42)").await;
    let sample = server.store.read("company/recent-sample").await.unwrap();
    let coverage = server.store.read("company/usage-days").await.unwrap();
    let config = server.store.read("company/config").await.unwrap();
    server
        .store
        .commit(vec![
            Change {
                previous: sample,
                value: json!(["old-trace"]),
            },
            Change {
                previous: coverage,
                value: json!({"first":null,"days":{}}),
            },
            Change {
                previous: config,
                value: json!({"model":"example-model","categories":[],"signals":[]}),
            },
        ])
        .await
        .unwrap();
    let dashboard = || async {
        reqwest::Client::new()
            .get(format!(
                "{}/lens/company/dashboard?scope=all&days=1&work_models=false",
                server.url
            ))
            .bearer_auth(ADMIN)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    };
    let before = dashboard().await;
    assert_eq!(before["totals"]["spend"], 4.57);
    let preview = call(&server, "/preview", Some(json!({"scope":"activity"}))).await;
    assert_eq!(preview["count"], traces);
    assert_eq!(
        preview["activity"],
        json!({"usage_records":1,"log_records":1})
    );
    let later = preview["cutoff_ms"].as_i64().unwrap() + 1;
    write(&server, &format!("INSERT INTO spend_logs (request_id, start_time, spend, EngineReceivedMs) VALUES ('new',now64(),0.05,{later})")).await;
    let path = format!("/{}", preview["id"].as_str().unwrap());
    let started = call(&server, &path, Some(json!({}))).await;
    assert_eq!(started["total_steps"], 17);
    assert_eq!(started["step_label"], "Preparing deletion");
    let done = wait_for_job(&server, &path).await;
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(done["total_steps"], 17);
    assert_eq!(done["step_label"], "Completed");
    let after = dashboard().await;
    assert_eq!(after["totals"]["spend"], 0.05);
    assert_eq!(after["top_sessions"], json!([]));

    assert_eq!(
        count(
            &server,
            "SELECT toUInt32(count()) AS n FROM spend_logs WHERE request_id='old'"
        )
        .await,
        0
    );
    assert_eq!(
        count(
            &server,
            "SELECT toUInt32(count()) AS n FROM spend_logs WHERE request_id='new'"
        )
        .await,
        1
    );
    assert_eq!(
        count(
            &server,
            "SELECT toUInt32(count()) AS n FROM lens_call_costs"
        )
        .await,
        0
    );
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM otel_logs").await,
        0
    );
    assert_eq!(
        count(
            &server,
            "SELECT toUInt32(count()) AS n FROM lens_company_usage"
        )
        .await,
        0
    );
    assert_eq!(
        count(&server, "SELECT amount AS n FROM gateway_billing_sentinel").await,
        42
    );
    assert_eq!(
        server
            .store
            .read("company/recent-sample")
            .await
            .unwrap()
            .value,
        Value::Null
    );
    assert_eq!(
        server.store.read("company/usage-days").await.unwrap().value,
        Value::Null
    );
    assert_eq!(
        server.store.read("company/config").await.unwrap().value["model"],
        "example-model"
    );
    let next = call(&server, "/preview", Some(json!({"scope":"activity"}))).await;
    assert_eq!(next["count"], 0);
    assert_eq!(next["activity"]["usage_records"], 1);
    let path = format!("/{}", next["id"].as_str().unwrap());
    call(&server, &path, Some(json!({}))).await;
    assert_eq!(wait_for_job(&server, &path).await["status"], "completed");
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM spend_logs").await,
        0
    );
}
