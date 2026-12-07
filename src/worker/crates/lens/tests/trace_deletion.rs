mod datasets {
    pub mod support;
}
use datasets::support::{ADMIN, Database, Server, database};
use litellm_storage_clickhouse::{execute_statement, state::Change};
use rstest::rstest;
use serde_json::{Value, json};
use std::time::Duration;

const ROUTE: &str = "/lens/admin/trace-deletions";

async fn enable_company_only(server: &Server) {
    let previous = server
        .store
        .read(litellm_storage_clickhouse::workspace::POLICY)
        .await
        .unwrap();
    server
        .store
        .commit(vec![Change {
            previous,
            value: json!({"mode": "company", "company_since_ms": 0}),
        }])
        .await
        .unwrap();
}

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
    enable_company_only(&server).await;
    write(&server,"INSERT INTO otel_traces (Timestamp,TeamId,ApiKeyHash,TraceId,SpanId,ServiceName) VALUES (now64(),'a','one','same','1','worker'),(now64(),'a','one','same','2','child'),(now64(),'b','two','same','3','other')").await;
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
    let done = wait_for_job(&server, &path).await;
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(
        count(&server, "SELECT toUInt32(count()) AS n FROM otel_traces").await,
        remaining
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
    enable_company_only(&server).await;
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
