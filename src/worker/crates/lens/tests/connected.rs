use litellm_lens::{State, Storage, config::http_client, router};
use rstest::{fixture, rstest};
use serde_json::{Value, json};
use std::sync::{Arc, atomic::Ordering};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{body_string_contains, method},
};

const SERVICE_TOKEN: &str = "optional-gateway-service-token-32-chars";

struct Server {
    url: String,
    storage: MockServer,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[rstest]
#[tokio::test]
async fn trace_provider_labels_are_available_without_a_configured_gateway(
    #[future(awt)] server: Server,
) {
    let catalog = lens_analysis::bundled_catalog().unwrap();
    let (model, provider) = catalog
        .model_names()
        .find_map(|name| {
            Some((
                name,
                catalog
                    .lookup(name)?
                    .entry
                    .info()
                    .litellm_provider
                    .as_ref()?,
            ))
        })
        .unwrap();
    let response = reqwest::get(format!("{}/lens/model-providers", server.url))
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let labels = response.json::<Value>().await.unwrap();
    assert_eq!(labels[model], json!({"litellm_provider":provider}));
}

#[fixture]
async fn server() -> Server {
    let storage = MockServer::start().await;
    let config = litellm_traces_clickhouse::Config::new("lens".into(), &storage.uri(), 14).unwrap();
    let state = Arc::new(State::connected(
        Storage::new(config, http_client().unwrap(), "query-secret".into()),
        SERVICE_TOKEN.into(),
    ));
    state.schema_ready.store(true, Ordering::Release);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = router(state);
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Server { url, storage, task }
}

#[fixture]
async fn connected_later() -> Server {
    let storage = MockServer::start().await;
    let config = litellm_traces_clickhouse::Config::new("lens".into(), &storage.uri(), 14).unwrap();
    let state = Arc::new(State::standalone(Storage::new(
        config,
        http_client().unwrap(),
        "query-secret".into(),
    )));
    state.service_token_connected_by(|| Some(SERVICE_TOKEN.into()));
    state.schema_ready.store(true, Ordering::Release);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = router(state);
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Server { url, storage, task }
}

#[rstest]
#[case::gateway(SERVICE_TOKEN, 200)]
#[case::wrong("incorrect-secret", 401)]
#[tokio::test]
async fn a_gateway_connected_after_startup_uses_its_saved_credential(
    #[future(awt)] connected_later: Server,
    #[case] token: &str,
    #[case] expected: u16,
) {
    let response = reqwest::Client::new()
        .get(format!("{}/internal/status", connected_later.url))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), expected);
}

#[rstest]
#[case::gateway(SERVICE_TOKEN, 200)]
#[case::wrong("incorrect-secret", 401)]
#[case::missing("", 401)]
#[tokio::test]
async fn connected_service_requires_its_separate_credential(
    #[future(awt)] server: Server,
    #[case] token: &str,
    #[case] expected: u16,
) {
    let response = reqwest::Client::new()
        .get(format!("{}/internal/status", server.url))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), expected);
    if expected == 200 {
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({
                "storage_ready": true,
                "credentials_ready": false,
                "release": std::env::var("LENS_VERSION").unwrap_or_else(|_| env!("CARGO_PKG_VERSION").into()),
                "protocol_version": litellm_lens::wire::PROTOCOL_VERSION,
                "public_contract": 1,
            })
        );
    }
}

#[rstest]
#[tokio::test]
async fn connected_gateway_cannot_replace_lens_owned_ingestion_credentials(
    #[future(awt)] server: Server,
) {
    let response = reqwest::Client::new()
        .post(format!("{}/internal/credentials", server.url))
        .bearer_auth(SERVICE_TOKEN)
        .json(&json!({"issued_at":litellm_lens::auth::unix_seconds(),"keys":[]}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    assert!(server.storage.received_requests().await.unwrap().is_empty());
}

#[rstest]
#[tokio::test]
async fn connected_gateway_reads_using_its_authenticated_user_scope(#[future(awt)] server: Server) {
    let result = json!({"data":[{"agent_name":"scoped-agent","runs":"1","failed_runs":"0","last_seen_ms":"1791405060000","frameworks":[]}]});
    Mock::given(method("POST"))
        .and(body_string_contains(
            "name=\"param_all_teams\"\r\n\r\n0\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_user_id\"\r\n\r\ncaller\r\n",
        ))
        .and(body_string_contains(
            "name=\"param_team_ids\"\r\n\r\n['allowed-team']\r\n",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(&result))
        .expect(1)
        .mount(&server.storage)
        .await;
    let response = reqwest::Client::new().post(format!("{}/internal/read", server.url)).bearer_auth(SERVICE_TOKEN)
        .json(&json!({"operation":"query","name":"trace_agents","parameters":{
            "all_teams":0,"user_id":"caller","team_ids":["allowed-team"],"start_ms":123,"end_ms":456,"limit":100
        }})).send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.json::<Value>().await.unwrap(), result);
}

fn gateway_call(trace_id: &str, owner: &[(&str, &str)]) -> Value {
    let owner: Vec<Value> = owner
        .iter()
        .map(|(key, value)| json!({"key": key, "value": {"stringValue": value}}))
        .collect();
    json!({
        "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "litellm"}}]},
        "scopeSpans": [{"scope": {"name": "litellm"}, "spans": [
            {
                "traceId": trace_id,
                "spanId": "b7ad6b7169203331",
                "name": "chat gpt-4o-mini",
                "startTimeUnixNano": "1791405060000000000",
                "endTimeUnixNano": "1791405061000000000",
                "attributes": owner,
            },
            {
                "traceId": trace_id,
                "spanId": "b7ad6b7169203332",
                "parentSpanId": "b7ad6b7169203331",
                "name": "execute_guardrail",
                "startTimeUnixNano": "1791405060000000000",
                "endTimeUnixNano": "1791405061000000000",
            },
        ]}],
    })
}

#[rstest]
#[case::plain(false)]
#[case::gzip(true)]
#[tokio::test]
async fn gateway_traces_are_owned_by_the_virtual_key_each_call_used(
    #[future(awt)] server: Server,
    #[case] gzip: bool,
) {
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&server.storage)
        .await;
    let bytes = serde_json::to_vec(&json!({"resourceSpans": [
        gateway_call("0af7651916cd43dd8448eb211c80319a", &[
            ("litellm.api_key.hash", "key-a"),
            ("litellm.team.id", "team-a"),
            ("litellm.metadata.user_api_key_user_id", "user-a"),
            ("litellm.metadata.user_api_key_org_id", "org-a"),
            ("metadata.user_api_key_alias", "Development"),
            ("metadata.user_api_key_user_email", "developer@example.com"),
        ]),
        gateway_call("0af7651916cd43dd8448eb211c80319b", &[("litellm.api_key.hash", "key-b")]),
        gateway_call("0af7651916cd43dd8448eb211c80319c", &[]),
    ]}))
    .unwrap();
    let mut request = reqwest::Client::new()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(SERVICE_TOKEN)
        .header("content-type", "application/json");
    let body = if gzip {
        request = request.header("content-encoding", "gzip");
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        std::io::Write::write_all(&mut encoder, &bytes).unwrap();
        encoder.finish().unwrap()
    } else {
        bytes
    };
    let response = request.body(body).send().await.unwrap();
    assert_eq!(response.status(), 200);
    let requests = server.storage.received_requests().await.unwrap();
    let mut decoded = String::new();
    std::io::Read::read_to_string(
        &mut flate2::read::GzDecoder::new(requests[0].body.as_slice()),
        &mut decoded,
    )
    .unwrap();
    let owners: Vec<Value> = decoded
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .map(|row| {
            json!([
                row["TraceId"],
                row["SpanName"],
                row["TeamId"],
                row["ApiKeyHash"],
                row["UserId"],
                row["ResourceAttributes"]["litellm.org_id"],
                row["KeyAlias"],
                row["UserEmail"]
            ])
        })
        .collect();
    assert_eq!(
        Value::Array(owners),
        json!([
            [
                "0af7651916cd43dd8448eb211c80319a",
                "chat gpt-4o-mini",
                "team-a",
                "key-a",
                "user-a",
                "org-a",
                "Development",
                "developer@example.com"
            ],
            [
                "0af7651916cd43dd8448eb211c80319a",
                "execute_guardrail",
                "team-a",
                "key-a",
                "user-a",
                "org-a",
                "Development",
                "developer@example.com"
            ],
            [
                "0af7651916cd43dd8448eb211c80319b",
                "chat gpt-4o-mini",
                "",
                "key-b",
                "",
                "",
                "",
                ""
            ],
            [
                "0af7651916cd43dd8448eb211c80319b",
                "execute_guardrail",
                "",
                "key-b",
                "",
                "",
                "",
                ""
            ],
            [
                "0af7651916cd43dd8448eb211c80319c",
                "chat gpt-4o-mini",
                "",
                "",
                "",
                "",
                "",
                ""
            ],
            [
                "0af7651916cd43dd8448eb211c80319c",
                "execute_guardrail",
                "",
                "",
                "",
                "",
                "",
                ""
            ],
        ])
    );
}

#[rstest]
#[tokio::test]
async fn spans_a_gateway_forwards_belong_to_the_key_that_sent_them_whatever_owner_they_claim(
    #[future(awt)] server: Server,
) {
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&server.storage)
        .await;
    let response = reqwest::Client::new()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(SERVICE_TOKEN)
        .header("x-litellm-api-key-hash", "key-f")
        .header("x-litellm-team-id", "team-f")
        .header("x-litellm-user-id", "user-f")
        .header("x-litellm-org-id", "org-f")
        .json(&json!({"resourceSpans": [
            gateway_call("0af7651916cd43dd8448eb211c80319a", &[("litellm.api_key.hash", "key-a")]),
            gateway_call("0af7651916cd43dd8448eb211c80319c", &[]),
        ]}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let requests = server.storage.received_requests().await.unwrap();
    let mut decoded = String::new();
    std::io::Read::read_to_string(
        &mut flate2::read::GzDecoder::new(requests[0].body.as_slice()),
        &mut decoded,
    )
    .unwrap();
    let owners: std::collections::BTreeSet<String> = decoded
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .map(|row| {
            json!([
                row["TraceId"],
                row["TeamId"],
                row["ApiKeyHash"],
                row["UserId"],
                row["ResourceAttributes"]["litellm.org_id"]
            ])
            .to_string()
        })
        .collect();
    assert_eq!(
        owners,
        std::collections::BTreeSet::from([
            json!([
                "0af7651916cd43dd8448eb211c80319a",
                "team-f",
                "key-f",
                "user-f",
                "org-f"
            ])
            .to_string(),
            json!([
                "0af7651916cd43dd8448eb211c80319c",
                "team-f",
                "key-f",
                "user-f",
                "org-f"
            ])
            .to_string(),
        ])
    );
}

#[rstest]
#[tokio::test]
async fn logs_a_gateway_forwards_are_stored_under_the_key_that_sent_them(
    #[future(awt)] server: Server,
) {
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&server.storage)
        .await;
    let response = reqwest::Client::new()
        .post(format!("{}/v1/logs", server.url))
        .bearer_auth(SERVICE_TOKEN)
        .header("x-litellm-api-key-hash", "key-f")
        .header("x-litellm-team-id", "team-f")
        .header("x-litellm-user-id", "user-f")
        .header("x-litellm-org-id", "org-f")
        .json(&json!({"resourceLogs": [{"scopeLogs": [{
            "scope": {"name": "com.anthropic.claude_code.events"},
            "logRecords": [{
                "traceId": "0af7651916cd43dd8448eb211c80319a",
                "spanId": "b7ad6b7169203331",
                "timeUnixNano": "1700000000000000020",
                "body": {"stringValue": "claude_code.assistant_response"},
                "attributes": [
                    {"key": "event.name", "value": {"stringValue": "assistant_response"}},
                    {"key": "session.id", "value": {"stringValue": "session-f"}},
                    {"key": "response", "value": {"stringValue": "The add function subtracts."}}
                ]
            }]
        }]}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let requests = server.storage.received_requests().await.unwrap();
    let mut decoded = String::new();
    std::io::Read::read_to_string(
        &mut flate2::read::GzDecoder::new(requests[0].body.as_slice()),
        &mut decoded,
    )
    .unwrap();
    let row: Value = serde_json::from_str(decoded.lines().next().unwrap()).unwrap();
    assert_eq!(
        json!([row["TeamId"], row["ApiKeyHash"], row["UserId"]]),
        json!(["team-f", "key-f", "user-f"])
    );
    assert!(decoded.contains("The add function subtracts."));
}

#[rstest]
#[case::unknown_token_before_tracing_keys_load("incorrect-secret", r#"{"resourceSpans":[]}"#, 503)]
#[case::malformed(SERVICE_TOKEN, "{", 400)]
#[tokio::test]
async fn rejected_gateway_traces_never_reach_storage(
    #[future(awt)] server: Server,
    #[case] token: &str,
    #[case] body: &'static str,
    #[case] expected: u16,
) {
    let response = reqwest::Client::new()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(token)
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), expected);
    assert!(server.storage.received_requests().await.unwrap().is_empty());
}

fn state(token: Option<&str>) -> State {
    let config =
        litellm_traces_clickhouse::Config::new("lens".into(), "http://127.0.0.1:1", 14).unwrap();
    let storage = Storage::new(config, http_client().unwrap(), "query-secret".into());
    match token {
        Some(token) => State::connected(storage, token.into()),
        None => State::standalone(storage),
    }
}

#[rstest]
#[case::environment_token(Some(SERVICE_TOKEN), None, true)]
#[case::gateway_connected_after_startup(None, Some(SERVICE_TOKEN), true)]
#[case::disconnected_again(None, None, false)]
fn a_service_token_marks_the_gateway_connected(
    #[case] environment: Option<&str>,
    #[case] saved: Option<&'static str>,
    #[case] expected: bool,
) {
    let state = state(environment);
    state.service_token_connected_by(move || saved.map(str::to_owned));
    assert_eq!(state.gateway_connected(), expected);
}

#[rstest]
fn standalone_lens_has_no_connected_gateway() {
    assert!(!state(None).gateway_connected());
}
