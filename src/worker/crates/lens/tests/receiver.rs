use litellm_lens::{
    State, Storage,
    auth::{Credential, Snapshot, unix_seconds},
    config::http_client,
    router,
};
use litellm_traces::Tenant;
use litellm_traces_clickhouse::Config;
use rstest::rstest;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{body_string_contains, method, query_param},
};

const KEY: &str = "lens-trace-test-credential";
const SERVICE_TOKEN: &str = "test-only-service-credential-32-characters";

struct Server {
    url: String,
    state: Arc<State>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn receiver_state(clickhouse: &str, ready: bool) -> Arc<State> {
    let storage = Storage::new(
        Config::new("litellm".into(), clickhouse, 14).unwrap(),
        http_client().unwrap(),
        SERVICE_TOKEN.into(),
    );
    let state = Arc::new(State::connected(storage, SERVICE_TOKEN.into()));
    state.schema_ready.store(ready, Ordering::Release);
    state
        .credentials
        .replace(Snapshot {
            issued_at: unix_seconds(),
            keys: vec![Credential {
                token_hash: format!("{:x}", Sha256::digest(KEY)),
                tenant: Tenant {
                    team_id: "authenticated-team".into(),
                    user_id: "authenticated-user".into(),
                    api_key_hash: "authenticated-key".into(),
                    ..Tenant::default()
                },
                expires_at: None,
            }],
        })
        .unwrap();
    state
}

#[tokio::test]
async fn startup_retries_a_storage_outage_and_surfaces_a_permission_error() {
    use litellm_lens::{api, eval_judge::GatewayJudge};
    let store = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(503))
        .up_to_n_times(1)
        .with_priority(1)
        .expect(1)
        .mount(&store)
        .await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(403))
        .expect(1)
        .mount(&store)
        .await;
    let url = store.uri();
    let state = receiver_state(&url, false);
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        api::initialize(
            &state,
            lens_auth::Settings::new(SERVICE_TOKEN, None, &url).unwrap(),
            Default::default(),
            Default::default(),
            api::EvalConfig {
                public_url: url.clone(),
                judge: GatewayJudge::new(http_client().unwrap(), url.parse().unwrap(), None, None),
            },
        ),
    )
    .await
    .unwrap();
    assert!(matches!(
        result,
        Err(litellm_lens::Error::Storage(
            litellm_traces_clickhouse::Error::Storage(
                litellm_storage_clickhouse::Error::SchemaFailed(403)
            )
        ))
    ));
    assert!(!state.schema_ready.load(Ordering::Acquire));
}

async fn serve(clickhouse: &str, ready: bool) -> Server {
    let state = receiver_state(clickhouse, ready);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = router(state.clone());
    let task = tokio::spawn(async {
        axum::serve(listener, app).await.unwrap();
    });
    Server { url, state, task }
}

fn export() -> serde_json::Value {
    json!({"resourceSpans": [{"resource": {"attributes": [
        {"key": "service.name", "value": {"stringValue": "lens-receiver-test"}},
        {"key": "litellm.team_id", "value": {"stringValue": "spoofed-team"}}
    ]}, "scopeSpans": [{"spans": [{
        "traceId": "1234567890abcdef1234567890abcdef", "spanId": "1234567890abcdef",
        "name": "receiver boundary", "startTimeUnixNano": "1791388800000000000",
        "endTimeUnixNano": "1791388801000000000", "status": {"code": 1},
        "attributes": [
            {"key": "litellm.api_key.hash", "value": {"stringValue": "spoofed-key"}},
            {"key": "litellm.team.id", "value": {"stringValue": "spoofed-team"}}
        ]
    }]}]}]})
}

#[rstest]
#[case::plain(false)]
#[case::gzip(true)]
#[tokio::test]
async fn large_uploads_preserve_complete_attributes(#[case] gzip: bool) {
    use std::io::{Read, Write};

    let store = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let content = "x".repeat(17 * 1024 * 1024);
    let mut payload = export();
    payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["attributes"] =
        json!([{ "key": "custom.large", "value": { "stringValue": content } }]);
    let bytes = serde_json::to_vec(&payload).unwrap();
    let mut request = http_client()
        .unwrap()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(KEY)
        .header("content-type", "application/json");
    let body = if gzip {
        request = request.header("content-encoding", "gzip");
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&bytes).unwrap();
        encoder.finish().unwrap()
    } else {
        bytes
    };
    assert_eq!(request.body(body).send().await.unwrap().status(), 200);
    let requests = store.received_requests().await.unwrap();
    let mut decoded = String::new();
    flate2::read::GzDecoder::new(requests[0].body.as_slice())
        .read_to_string(&mut decoded)
        .unwrap();
    let row: serde_json::Value = serde_json::from_str(decoded.trim()).unwrap();
    assert_eq!(row["SpanAttributes"]["custom.large"], content);
    assert_eq!(row["TeamId"], "authenticated-team");
}

#[rstest]
#[case::plain(false)]
#[case::gzip_members(true)]
#[tokio::test]
async fn oversized_uploads_are_rejected_before_storage(
    #[case] gzip: bool,
    #[values("/v1/traces", "/v1/logs")] path: &str,
) {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use std::io::Write;
    use tower::ServiceExt;

    let app = router(receiver_state("http://127.0.0.1:9", true));
    let bytes = vec![b' '; 33 * 1024 * 1024];
    let mut request = Request::post(path)
        .header("authorization", format!("Bearer {KEY}"))
        .header("content-type", "application/json");
    let body = if gzip {
        request = request.header("content-encoding", "gzip");
        let mut first = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        first.write_all(&bytes[..bytes.len() / 2]).unwrap();
        let mut second =
            flate2::write::GzEncoder::new(first.finish().unwrap(), flate2::Compression::fast());
        second.write_all(&bytes[bytes.len() / 2..]).unwrap();
        second.finish().unwrap()
    } else {
        bytes
    };
    let response = app
        .oneshot(request.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), 413);
    let body = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()["code"],
        8
    );
}

#[rstest]
#[tokio::test]
async fn agent_picker_query_preserves_scope_through_the_internal_read_route() {
    let store = MockServer::start().await;
    let result = json!({"data": [{
        "agent_name": "research-agent", "runs": "3", "failed_runs": "1",
        "last_seen_ms": "1791405060000", "frameworks": ["openai-agents"]
    }]});
    Mock::given(method("POST"))
        .and(body_string_contains("FROM lens_visible_runs"))
        .and(body_string_contains("o.AgentName"))
        .and(body_string_contains(
            "name=\"param_all_teams\"\r\n\r\n0\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_user_id\"\r\n\r\nagent-owner\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_team_ids\"\r\n\r\n['managed-team']\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_start_ms\"\r\n\r\n123\r\n",
        ))
        .and(body_string_contains("name=\"param_end_ms\"\r\n\r\n456\r\n"))
        .and(body_string_contains("name=\"param_limit\"\r\n\r\n100\r\n"))
        .respond_with(ResponseTemplate::new(200).set_body_json(&result))
        .expect(1)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let response = http_client()
        .unwrap()
        .post(format!("{}/internal/read", server.url))
        .bearer_auth(SERVICE_TOKEN)
        .json(&json!({
            "operation": "query", "name": "trace_agents", "parameters": {
                "all_teams": 0, "user_id": "agent-owner", "team_ids": ["managed-team"],
                "start_ms": 123, "end_ms": 456, "limit": 100
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.json::<serde_json::Value>().await.unwrap(), result);
}

#[rstest]
#[case::list_paid("list", None, 0.75)]
#[case::list_zero("list", None, 0.0)]
#[case::detail_paid("trace", None, 0.75)]
#[case::paged_zero("trace", Some(1), 0.0)]
#[tokio::test]
async fn internal_reads_refresh_delayed_gateway_amounts(
    #[case] operation: &str,
    #[case] page_size: Option<u32>,
    #[case] cost: f64,
) {
    let store = MockServer::start().await;
    let start_ms = (unix_seconds() as i64 - 600) * 1000;
    let available = Arc::new(AtomicBool::new(false));
    Mock::given(body_string_contains("FROM lens_visible_runs"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": [{
            "trace_id": "trace", "trace_ref": "ref", "team_id": "team",
            "api_key_hash": "key", "user_id": "owner", "name": "model call",
            "service": "agent", "input_preview": "", "status": "STATUS_CODE_OK",
            "start_ms": start_ms, "duration_ms": 1, "span_count": 1,
            "agent_count": 0, "agent_invocations": 0, "llm_calls": 1,
            "tool_calls": 0, "input_tokens": 1, "output_tokens": 1,
            "models": ["test-model"], "error_count": 0, "request_ids": []
        }]})))
        .mount(&store)
        .await;
    Mock::given(body_string_contains("FROM lens_visible_spans"))
        .and(body_string_contains(
            "name=\"param_trace_id\"\r\n\r\ntrace\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_user_id\"\r\n\r\nowner\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_wanted_ref\"\r\n\r\nref\r\n",
        ))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"data": [{"trace_ref": "ref"}]})),
        )
        .mount(&store)
        .await;
    Mock::given(body_string_contains("o.SpanId AS span_id"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": [{
            "trace_id": "trace", "span_id": "span", "parent_span_id": "",
            "name": "model call", "type": "llm", "agent": "",
            "status": "STATUS_CODE_OK", "status_message": "", "error_truncated": 0,
            "start_ns": start_ms * 1_000_000, "duration_ns": 1_000_000,
            "service": "agent", "input_preview": "", "model": "test-model",
            "input_tokens": 1, "output_tokens": 1, "litellm_request_id": "",
            "call_keys": ["provider_response:response"], "call_evidence": "complete",
            "team_id": "team", "api_key_hash": "key", "user_id": "owner"
        }]})))
        .expect(2)
        .mount(&store)
        .await;
    let spend_available = available.clone();
    Mock::given(body_string_contains("FROM lens_call_costs FINAL"))
        .respond_with(move |_: &wiremock::Request| {
            let rows = if spend_available.load(Ordering::Acquire) {
                json!([{
                    "request_id": "request", "litellm_call_id": "",
                    "response_id": "response", "upstream_response_id": "",
                    "trace_id": "", "span_id": "", "team_id": "team",
                    "api_key": "key", "user": "owner", "spend": cost,
                    "start_ms": start_ms
                }])
            } else {
                json!([])
            };
            ResponseTemplate::new(200).set_body_json(json!({"data": rows}))
        })
        .expect(2)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let scope = json!({"all_teams": 0, "user_id": "owner", "team_ids": []});
    let (request, summary_path) = if operation == "list" {
        (
            json!({
                "operation": operation, "scope": scope, "start_ms": start_ms,
                "end_ms": start_ms + 1000, "cursor": null, "limit": 50
            }),
            "/data/0",
        )
    } else {
        (
            json!({
                "operation": operation, "scope": scope, "trace_id": "trace",
                "trace_ref": "ref", "cursor": null, "page_size": page_size
            }),
            "/summary",
        )
    };
    let client = http_client().unwrap();
    for expected in [None, Some(cost)] {
        if expected.is_some() {
            available.store(true, Ordering::Release);
            tokio::time::sleep(litellm_traces_cache::LIVE_TTL + Duration::from_millis(200)).await;
        }
        let response = client
            .post(format!("{}/internal/read", server.url))
            .bearer_auth(SERVICE_TOKEN)
            .json(&request)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let body = response.json::<serde_json::Value>().await.unwrap();
        let summary = body.pointer(summary_path).unwrap();
        assert_eq!(summary["spend"], json!(expected));
        assert_eq!(summary["priced_calls"], u64::from(expected.is_some()));
        assert_eq!(summary["llm_calls"], 1);
        assert!(!body.to_string().contains("gateway_spend_pending"));
    }
}

#[rstest]
#[tokio::test]
async fn feedback_summary_query_preserves_scope_through_the_internal_read_route() {
    let store = MockServer::start().await;
    let result = json!({"data": [{
        "trace_id": "1234567890abcdef1234567890abcdef", "trace_ref": "REF",
        "count": "2", "average": 5.5, "lowest": "2"
    }]});
    Mock::given(method("POST"))
        .and(body_string_contains("FROM lens_feedback FINAL"))
        .and(body_string_contains(
            "name=\"param_all_teams\"\r\n\r\n0\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_team\"\r\n\r\nfeedback-team\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_trace_ids\"\r\n\r\n['1234567890abcdef1234567890abcdef']\r\n",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(&result))
        .expect(1)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let response = http_client()
        .unwrap()
        .post(format!("{}/internal/read", server.url))
        .bearer_auth(SERVICE_TOKEN)
        .json(&json!({
            "operation": "query", "name": "feedback_summary", "parameters": {
                "all_teams": 0, "team": "feedback-team", "key_hash": "",
                "trace_ids": ["1234567890abcdef1234567890abcdef"]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.json::<serde_json::Value>().await.unwrap(), result);
}

#[rstest]
#[tokio::test]
async fn feedback_rows_are_written_to_the_feedback_table() {
    let store = MockServer::start().await;
    Mock::given(method("POST"))
        .and(query_param(
            "query",
            "INSERT INTO `litellm`.lens_feedback FORMAT JSONEachRow",
        ))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let response = http_client()
        .unwrap()
        .post(format!("{}/internal/feedback", server.url))
        .bearer_auth(SERVICE_TOKEN)
        .json(&json!([{
            "TeamId": "team", "ApiKeyHash": "", "TraceId": "1234567890abcdef1234567890abcdef",
            "Author": "customer-1042", "Score": 2, "Comment": "wrong command",
            "CreatedAt": "2026-10-07T21:57:01.414Z", "UpdatedAt": "2026-10-07T21:57:01.414Z",
            "IsDeleted": 0
        }]))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 204);
}

#[rstest]
#[case::gateway(SERVICE_TOKEN, "工程 key%", "user+test@example.com")]
#[case::direct(KEY, "", "")]
#[tokio::test]
async fn owner_labels_are_taken_only_from_the_gateway(
    #[case] token: &str,
    #[case] key_alias: &str,
    #[case] user_email: &str,
) {
    let store = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let response = http_client()
        .unwrap()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(token)
        .header("x-litellm-api-key-hash", "gateway-key")
        .header("x-litellm-user-id", "gateway-user")
        .header("x-litellm-key-alias", "%E5%B7%A5%E7%A8%8B%20key%25")
        .header("x-litellm-user-email", "user%2Btest%40example.com")
        .json(&export())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let requests = store.received_requests().await.unwrap();
    let mut decoded = String::new();
    std::io::Read::read_to_string(
        &mut flate2::read::GzDecoder::new(requests[0].body.as_slice()),
        &mut decoded,
    )
    .unwrap();
    let row: serde_json::Value = serde_json::from_str(decoded.trim()).unwrap();
    assert_eq!(row["KeyAlias"], key_alias);
    assert_eq!(row["UserEmail"], user_email);
}

#[rstest]
#[case::native(SERVICE_TOKEN, false, vec!["model", "application", "tool", "mixed-error", "failed-chat"])]
#[case::forwarded_import(SERVICE_TOKEN, true, vec!["model", "application", "tool", "mixed-error", "failed-chat", "auth", "traces", "logs"])]
#[case::import(KEY, false, vec!["model", "application", "tool", "mixed-error", "failed-chat", "auth", "traces", "logs"])]
#[tokio::test]
async fn gateway_capture_omits_transport_requests_and_unowned_auth_failures(
    #[case] token: &str,
    #[case] owned: bool,
    #[case] expected: Vec<&str>,
) {
    let store = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let request = |trace: u8, id: u8, label: &str, name: &str, route: &str, failure: bool| {
        json!({
            "traceId":format!("{trace:032x}"),"spanId":format!("{id:016x}"),"name":name,
            "startTimeUnixNano":"1791388800000000000","endTimeUnixNano":"1791388801000000000",
            "status":{"code":if failure {2} else {1},"message":if failure {"Authentication Error, Malformed API Key passed in."} else {""}},
            "attributes":[{"key":"http.route","value":{"stringValue":route}},{"key":"example.case","value":{"stringValue":label}}]
        })
    };
    let spans = json!({"resourceSpans":[{"scopeSpans":[
        {"scope":{"name":"litellm"},"spans":[
            request(1,1,"traces","litellm_request","/v1/traces",false),
            request(2,2,"logs","litellm_request","/v1/logs",false),
            request(3,3,"auth","Failed Proxy Server Request","",true),
            request(4,4,"model","litellm_request","/v1/responses",false),
            request(4,5,"mixed-error","Failed Proxy Server Request","",true),
            request(5,6,"tool","litellm_request","/mcp-rest/tools/call",false),
            request(6,7,"failed-chat","Failed Proxy Server Request","/v1/messages",true)
        ]},
        {"scope":{"name":"example.agent"},"spans":[request(7,8,"application","litellm_request","/v1/traces",false)]}
    ]}]});
    let mut post = http_client()
        .unwrap()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(token);
    if owned {
        post = post.header("x-litellm-user-id", "owner");
    }
    assert_eq!(post.json(&spans).send().await.unwrap().status(), 200);
    let writes = store.received_requests().await.unwrap();
    let decoded = flate2::read::GzDecoder::new(writes[0].body.as_slice());
    let stored: std::collections::BTreeSet<_> = serde_json::Deserializer::from_reader(decoded)
        .into_iter::<serde_json::Value>()
        .map(|r| {
            r.unwrap()["SpanAttributes"]["example.case"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(stored, expected.into_iter().map(str::to_owned).collect());
}

#[rstest]
#[tokio::test]
async fn ingestion_confirms_storage_and_overwrites_exporter_tenant() {
    let store = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_millis(100)))
        .expect(1)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let before = std::time::Instant::now();
    let response = http_client()
        .unwrap()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(KEY)
        .json(&export())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(before.elapsed() >= Duration::from_millis(100));
    let requests = store.received_requests().await.unwrap();
    let mut decoded = String::new();
    std::io::Read::read_to_string(
        &mut flate2::read::GzDecoder::new(requests[0].body.as_slice()),
        &mut decoded,
    )
    .unwrap();
    let row: serde_json::Value = serde_json::from_str(decoded.trim()).unwrap();
    assert_eq!(row["TeamId"], "authenticated-team");
    assert_eq!(row["UserId"], "authenticated-user");
    assert_eq!(row["ApiKeyHash"], "authenticated-key");
}

#[rstest]
#[tokio::test]
async fn shared_ingress_prefix_exposes_uploads_without_internal_control_routes() {
    let store = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let client = http_client().unwrap();
    let upload = client
        .post(format!("{}/lens-ingest/v1/traces", server.url))
        .bearer_auth(KEY)
        .json(&export())
        .send()
        .await
        .unwrap();
    assert_eq!(upload.status(), 200);
    let internal = client
        .get(format!("{}/lens-ingest/internal/status", server.url))
        .bearer_auth(SERVICE_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(internal.status(), 404);
    let preflight = client
        .request(
            http::Method::OPTIONS,
            format!("{}/lens-ingest/v1/traces", server.url),
        )
        .header("origin", "https://dashboard.example")
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "authorization,content-type",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.headers()["access-control-allow-origin"], "*");
    assert!(
        !preflight
            .headers()
            .contains_key("access-control-allow-credentials")
    );
}

#[rstest]
#[case::refused(503)]
#[case::disk_full(507)]
#[tokio::test]
async fn storage_failure_returns_retryable_otlp_error(#[case] status: u16) {
    let store = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(status))
        .mount(&store)
        .await;
    let server = serve(&store.uri(), true).await;
    let response = http_client()
        .unwrap()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(KEY)
        .json(&export())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    assert_eq!(response.headers()["retry-after"], "5");
    assert!(response.json::<serde_json::Value>().await.unwrap()["message"].is_string());
}

#[rstest]
#[tokio::test]
async fn no_storage_or_credentials_does_not_prevent_service_liveness() {
    let server = serve("http://127.0.0.1:1", false).await;
    server.state.credentials.clear();
    let client = http_client().unwrap();
    assert_eq!(
        client
            .get(format!("{}/health/live", server.url))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        client
            .get(format!("{}/health/ready", server.url))
            .send()
            .await
            .unwrap()
            .status(),
        503
    );
    assert_eq!(
        client
            .post(format!("{}/v1/traces", server.url))
            .bearer_auth(KEY)
            .json(&export())
            .send()
            .await
            .unwrap()
            .status(),
        503
    );
}

#[rstest]
#[tokio::test]
async fn ingestion_key_cannot_read_or_export_gateway_records() {
    let store = MockServer::start().await;
    let server = serve(&store.uri(), true).await;
    let client = http_client().unwrap();
    for path in ["/internal/read", "/internal/spend", "/internal/feedback"] {
        let response = client
            .post(format!("{}{path}", server.url))
            .bearer_auth(KEY)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 401);
    }
    assert!(store.received_requests().await.unwrap().is_empty());
}

#[rstest]
#[tokio::test]
async fn malformed_uploads_never_reach_storage() {
    let store = MockServer::start().await;
    let server = serve(&store.uri(), true).await;
    let client = http_client().unwrap();
    let malformed = client
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(KEY)
        .header("content-type", "application/json")
        .body("{")
        .send()
        .await
        .unwrap();
    assert_eq!(malformed.status(), 400);
    assert!(store.received_requests().await.unwrap().is_empty());
}

#[rstest]
#[tokio::test]
async fn replacing_credentials_revokes_previous_keys() {
    let server = serve("http://127.0.0.1:1", true).await;
    server
        .state
        .credentials
        .replace(Snapshot {
            issued_at: unix_seconds(),
            keys: vec![],
        })
        .unwrap();
    let response = http_client()
        .unwrap()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(KEY)
        .json(&export())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
}

#[rstest]
#[tokio::test]
async fn newly_created_key_is_retryable_until_this_replica_has_refreshed() {
    let server = serve("http://127.0.0.1:1", true).await;
    let now = unix_seconds();
    let token = format!("lens-trace-{now}-new-key");
    let client = http_client().unwrap();
    let pending = client
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(&token)
        .json(&export())
        .send()
        .await
        .unwrap();
    assert_eq!(pending.status(), 429);
    assert_eq!(pending.headers()["retry-after"], "5");
    let older = format!("lens-trace-{}-invalid-key", now - 100);
    let denied = client
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(&older)
        .json(&export())
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 401);
    assert!(
        server
            .state
            .credentials
            .replace(Snapshot {
                issued_at: now - 1,
                keys: vec![],
            })
            .is_err()
    );
    let headers = http::HeaderMap::from_iter([(
        http::header::AUTHORIZATION,
        http::HeaderValue::from_str(&format!("Bearer {KEY}")).unwrap(),
    )]);
    assert!(server.state.credentials.tenant(&headers).is_ok());
}
