mod datasets {
    pub mod support;
}

use datasets::support::{ADMIN, Database, GATEWAY, database};
use jsonwebtoken::{EncodingKey, Header, encode};
use lens_contract::agent_config::{History, Revision};
use reqwest::{Client, StatusCode};
use rstest::{fixture, rstest};
use serde_json::{Value, json};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{method, path},
};

fn gateway_key(team: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    encode(
        &Header::default(),
        &json!({
            "iss": "litellm", "aud": "litellm-lens", "sub": "agent-runtime",
            "iat": now, "exp": now + 60,
            "identity": {"user_id": "agent-runtime", "team_id": team, "user_role": "team"}
        }),
        &EncodingKey::from_secret(GATEWAY.as_bytes()),
    )
    .unwrap()
}

fn release_admin(user: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    encode(
        &Header::default(),
        &json!({
            "iss": "litellm", "aud": "litellm-lens", "sub": user,
            "iat": now, "exp": now + 60,
            "identity": {"user_id": user, "user_role": "proxy_admin"}
        }),
        &EncodingKey::from_secret(GATEWAY.as_bytes()),
    )
    .unwrap()
}

#[fixture]
async fn catalog_gateway() -> MockServer {
    let gateway = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[
            {"model_group":"gateway-model","mode":"chat"},
            {"model_group":"model-one","mode":"chat"},
            {"model_group":"model-two","mode":"chat"}
        ]})))
        .mount(&gateway)
        .await;
    gateway
}

fn gateway_models(gateway: &MockServer) -> litellm_lens::gateway::Models {
    let config =
        litellm_lens::gateway::GatewayConfig::new(&gateway.uri(), "<API_KEY>".into()).unwrap();
    litellm_lens::gateway::Models::new(vec![], vec![], None, Some(config)).unwrap()
}

#[rstest]
#[tokio::test]
async fn approval_requires_a_second_user_and_records_both_users(
    #[future(awt)] database: Database,
    #[future(awt)] catalog_gateway: MockServer,
) {
    let server = database
        .serve_registry(true, gateway_models(&catalog_gateway))
        .await;
    let admin = format!("{}/lens/admin/agents/config", server.url);
    let client = Client::new();
    let requester = release_admin("requester");
    let approver = release_admin("approver");
    let selection = [("name", "card-delivery"), ("team", "payments-team")];
    let put = |suffix: &str, token: &str, body: Value| {
        client
            .put(format!("{admin}/{suffix}"))
            .query(&selection)
            .bearer_auth(token)
            .json(&body)
            .send()
    };
    let saved = client
        .post(&admin)
        .query(&selection)
        .bearer_auth(&requester)
        .json(&draft("gateway-model", "Hello {{name}}"))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), StatusCode::CREATED);
    put("approval", &requester, json!({"require_approval":true}))
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let pending = put("labels", &requester, json!({"label":"production","version":1,"base_version":0,"reason":"Publish delivery update"}))
        .await.unwrap().error_for_status().unwrap().json::<History>().await.unwrap();
    assert!(pending.labels.is_empty());
    assert!(pending.deployments.is_empty());
    let approve = json!({"label":"production","version":1,"base_version":0,"approve":true});
    assert_eq!(
        put("labels", &requester, approve.clone())
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let released = put("labels", &approver, approve)
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<History>()
        .await
        .unwrap();
    assert!(released.pending_release.is_none());
    let event = &released.deployments[0];
    assert_eq!(
        (
            event.author.as_str(),
            event.requested_by.as_deref(),
            event.reason.as_deref(),
            event.version
        ),
        (
            "approver",
            Some("requester"),
            Some("Publish delivery update"),
            1
        )
    );
}

fn draft(model: &str, template: &str) -> Value {
    json!({
        "config": {"model":model,"prompts":{"system":{"template":template,"variables":{"name":{"type":"str"}}}}},
        "message": "Update greeting",
        "base_version": 0
    })
}

#[rstest]
#[case::no_release(None, None)]
#[case::render_failure(
    Some("Find delivery for {{reference}}."),
    Some("Missing or invalid case variable: reference")
)]
#[case::model_failure(
    Some("Return the delivery status."),
    Some("The production model could not complete this case.")
)]
#[tokio::test]
async fn standalone_case_renders_typed_variables_and_runs_through_gateway(
    #[future(awt)] database: Database,
    #[case] production: Option<&str>,
    #[case] production_error: Option<&str>,
) {
    use wiremock::matchers::body_partial_json;
    let gateway = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"data":[{"model_group":"gateway-model","mode":"chat"}]})),
        )
        .mount(&gateway)
        .await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .and(body_partial_json(json!({
            "model":"gateway-model",
            "messages":[{"role":"system","content":"Find delivery for Standard."},{"role":"user","content":"Has my card shipped?"}]
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"model":"gateway-model","choices":[{"message":{"role":"assistant","content":"Dispatched"}}]})))
        .expect(1).mount(&gateway).await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .and(body_partial_json(json!({"messages":[{"role":"system","content":"Return the delivery status."},{"role":"user","content":"Has my card shipped?"}]})))
        .respond_with(ResponseTemplate::new(400))
        .expect(u64::from(production == Some("Return the delivery status.")))
        .mount(&gateway).await;
    let gateway_config =
        litellm_lens::gateway::GatewayConfig::new(&gateway.uri(), "<API_KEY>".into()).unwrap();
    let models =
        litellm_lens::gateway::Models::new(vec![], vec![], None, Some(gateway_config)).unwrap();
    let server = database.serve_registry(true, models).await;
    let client = Client::new();
    let admin = format!("{}/lens/admin/agents/config", server.url);
    let selection = [("name", "card-delivery"), ("team", "payments-team")];
    if let Some(template) = production {
        let mut revision = draft("gateway-model", template);
        revision["config"]["prompts"]["system"]["variables"] = if template.contains("{{reference}}")
        {
            json!({"reference":{"type":"str"}})
        } else {
            json!({})
        };
        assert_eq!(
            client
                .post(&admin)
                .query(&selection)
                .bearer_auth(ADMIN)
                .json(&revision)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::CREATED
        );
        assert_eq!(
            client
                .put(format!("{admin}/labels"))
                .query(&selection)
                .bearer_auth(ADMIN)
                .json(&json!({"label":"production","version":1}))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
    let result = client
        .post(format!("{admin}/try"))
        .query(&selection)
        .bearer_auth(ADMIN)
        .json(
            &json!({"config":draft("gateway-model","Find delivery for {{name}}.")["config"],
            "case":{"input":"Has my card shipped?","variables":{"name":"Standard"}}}),
        )
        .send()
        .await
        .unwrap();
    let status = result.status();
    let body = result.json::<Value>().await.unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    let expected = match production_error {
        Some(detail) => json!({"production":null,"draft":"Dispatched","production_error":detail}),
        None => json!({"production":null,"draft":"Dispatched"}),
    };
    assert_eq!(body, expected);
}

#[rstest]
#[case::catalog_down(None, StatusCode::BAD_GATEWAY, "gateway error")]
#[case::unknown_model(Some(json!([])), StatusCode::BAD_REQUEST, "Choose a model")]
#[case::unsupported_parameter(
    Some(json!([{"model_group":"gateway-model","mode":"chat","supports_sampling_params":false}])),
    StatusCode::BAD_REQUEST,
    "does not support custom temperature"
)]
#[tokio::test]
async fn offline_save_does_not_bypass_promotion_validation(
    #[future(awt)] database: Database,
    #[case] catalog: Option<Value>,
    #[case] expected: StatusCode,
    #[case] detail: &str,
) {
    let gateway = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&gateway)
        .await;
    let server = database
        .serve_registry(true, gateway_models(&gateway))
        .await;
    let client = Client::new();
    let admin = format!(
        "{}/lens/admin/agents/config?name=card-delivery&team=payments-team",
        server.url
    );
    let mut revision = draft("gateway-model", "Hello {{name}}");
    revision["config"]["params"] = json!({"temperature":0.5});
    let saved = client
        .post(&admin)
        .bearer_auth(ADMIN)
        .json(&revision)
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), StatusCode::CREATED);

    if let Some(data) = catalog {
        gateway.reset().await;
        Mock::given(method("GET"))
            .and(path("/model_group/info"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":data})))
            .mount(&gateway)
            .await;
    }
    let rejected = client
        .put(format!("{}/lens/admin/agents/config/labels", server.url))
        .query(&[("name", "card-delivery"), ("team", "payments-team")])
        .bearer_auth(ADMIN)
        .json(&json!({"label":"production","version":1}))
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), expected);
    assert!(
        rejected.json::<Value>().await.unwrap()["detail"]
            .as_str()
            .unwrap()
            .contains(detail)
    );
    let history = client
        .get(&admin)
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<History>()
        .await
        .unwrap();
    assert_eq!(history.versions[0].version, 1);
    assert!(history.labels.is_empty());
    assert!(history.deployments.is_empty());
}

#[rstest]
#[tokio::test]
async fn save_rejects_unsupported_sampling_before_creating_revision(
    #[future(awt)] database: Database,
) {
    let gateway = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{
            "model_group":"runtime-model","mode":"chat",
            "supported_openai_params":["temperature","max_tokens"],"supports_sampling_params":false
        }]})))
        .mount(&gateway)
        .await;
    let gateway_config =
        litellm_lens::gateway::GatewayConfig::new(&gateway.uri(), "<API_KEY>".into()).unwrap();
    let models =
        litellm_lens::gateway::Models::new(vec![], vec![], None, Some(gateway_config)).unwrap();
    let server = database.serve_registry(true, models).await;
    let admin = format!("{}/lens/admin/agents/config", server.url);
    let client = Client::new();
    let save = |body: Value| {
        client
            .post(&admin)
            .query(&[("name", "Greeting")])
            .bearer_auth(ADMIN)
            .json(&body)
            .send()
    };
    let mut body = draft("runtime-model", "Hello {{name}}");
    body["config"]["params"] = json!({"temperature":0.2});

    let rejected = save(body.clone()).await.unwrap();
    assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        rejected.json::<Value>().await.unwrap()["detail"],
        "runtime-model does not support custom temperature. Leave it unset to use the model default."
    );
    let unknown = save(draft("unknown-model", "Hello {{name}}"))
        .await
        .unwrap();
    assert_eq!(unknown.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        unknown.json::<Value>().await.unwrap()["detail"],
        "Choose a model from the gateway catalog."
    );
    body["config"]["params"] = json!({"max_tokens":128});
    let saved = save(body).await.unwrap();
    assert_eq!(saved.status(), StatusCode::CREATED);
    assert_eq!(saved.json::<Revision>().await.unwrap().info.version, 1);
}

async fn select_company_mode(client: &Client, url: &str) {
    let experience = format!("{url}/lens/workspace/experience");
    let settings = client
        .get(&experience)
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        client
            .put(&experience)
            .bearer_auth(ADMIN)
            .json(&json!({"mode":"company","revision":settings["revision"]}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
}

#[rstest]
#[tokio::test]
async fn company_mode_can_save_promote_and_resolve_a_standalone_prompt(
    #[future(awt)] database: Database,
    #[future(awt)] catalog_gateway: MockServer,
) {
    let server = database.serve(false).await;
    server
        .optimizations
        .configure(&gateway_models(&catalog_gateway))
        .unwrap();
    let client = Client::new();
    select_company_mode(&client, &server.url).await;
    let analysis_write = client
        .post(format!("{}/lens/admin/optimizations", server.url))
        .bearer_auth(ADMIN)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(analysis_write.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let admin = format!("{}/lens/admin/agents/config", server.url);
    let selection = [("team", "alpha"), ("name", "Order status")];
    let invalid_chat = client
        .post(format!("{admin}/chat"))
        .query(&selection)
        .bearer_auth(ADMIN)
        .json(&json!({"model":"model-one","messages":[],"config":draft("model-one","Hello {{name}}")["config"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_chat.status(), StatusCode::BAD_REQUEST);
    let saved = client
        .post(&admin)
        .query(&selection)
        .bearer_auth(ADMIN)
        .json(&draft("model-one", "Hello {{name}}"))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), StatusCode::CREATED);
    let promoted = client
        .put(format!("{admin}/labels"))
        .query(&selection)
        .bearer_auth(ADMIN)
        .json(&json!({"label":"production","version":1}))
        .send()
        .await
        .unwrap();
    assert_eq!(promoted.status(), StatusCode::OK);
    let listed: Vec<Value> = client
        .get(format!("{admin}/list"))
        .bearer_auth(ADMIN)
        .query(&[("team", "alpha")])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["name"], "Order status");
    assert!(listed[0]["agent"].is_null());
    assert_eq!(listed[0]["production"], 1);
    assert_eq!(listed[0]["model"], "model-one");
    let resolved: Revision = client
        .get(format!("{}/lens/agents/config", server.url))
        .query(&[("name", "Order status")])
        .bearer_auth(gateway_key("alpha"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resolved.name.as_deref(), Some("Order status"));
    assert_eq!(resolved.config.model, "model-one");
}

#[rstest]
#[case::success(200, "message", "Keep the greeting.")]
#[case::gateway_rejection(
    429,
    "detail",
    "Prompt assistant gateway error: The gateway returned HTTP 429"
)]
#[tokio::test]
async fn company_mode_prompt_chat_reaches_the_gateway(
    #[future(awt)] database: Database,
    #[case] gateway_status: u16,
    #[case] field: &str,
    #[case] expected: &str,
) {
    let gateway = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"data":[{"model_group":"model-one","mode":"chat"}]})),
        )
        .mount(&gateway)
        .await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(gateway_status).set_body_json(if gateway_status == 200 {
            json!({"model":"model-one","choices":[{"message":{"content":"Keep the greeting."}}]})
        } else {
            json!({"error":{"message":"Untrusted upstream error details"}})
        }))
        .expect(1)
        .mount(&gateway)
        .await;
    let gateway_config =
        litellm_lens::gateway::GatewayConfig::new(&gateway.uri(), "<API_KEY>".into()).unwrap();
    let models =
        litellm_lens::gateway::Models::new(vec![], vec![], None, Some(gateway_config)).unwrap();
    let server = database.serve_registry(true, models).await;
    let client = Client::new();
    select_company_mode(&client, &server.url).await;
    let response = client
        .post(format!("{}/lens/admin/agents/config/chat", server.url))
        .query(&[("name", "Greeting")])
        .bearer_auth(ADMIN)
        .json(&json!({
            "model": "model-one",
            "messages": [{"role":"user","content":"Review the greeting"}],
            "config": draft("model-one", "Hello {{name}}")["config"],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        if gateway_status == 200 {
            StatusCode::OK
        } else {
            StatusCode::BAD_GATEWAY
        }
    );
    assert_eq!(response.json::<Value>().await.unwrap()[field], expected);
}

#[rstest]
#[tokio::test]
async fn versioning_is_immutable_and_runtime_is_team_scoped(
    #[future(awt)] database: Database,
    #[future(awt)] catalog_gateway: MockServer,
) {
    let server = database.serve(false).await;
    server
        .optimizations
        .configure(&gateway_models(&catalog_gateway))
        .unwrap();
    let client = Client::new();
    let admin = format!("{}/lens/admin/agents/config", server.url);
    let runtime = format!("{}/lens/agents/config?agent=assistant%2Ftest", server.url);
    let scoped = [("agent", "assistant/test"), ("team", "alpha")];
    let v1 = client
        .post(&admin)
        .query(&scoped)
        .bearer_auth(ADMIN)
        .json(&draft("model-one", "Hello {{name}}"))
        .send()
        .await
        .unwrap();
    assert_eq!(v1.status(), StatusCode::CREATED);
    let v1: Revision = v1.json().await.unwrap();
    assert_eq!(v1.info.version, 1);
    let beta = gateway_key("beta");
    let alpha = gateway_key("alpha");
    let unpublished = client
        .get(&runtime)
        .bearer_auth(&alpha)
        .send()
        .await
        .unwrap();
    assert_eq!(unpublished.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        unpublished.json::<Value>().await.unwrap()["detail"],
        "Prompt version or label not found in team \"alpha\""
    );
    let labels = format!("{admin}/labels");
    let promoted = client
        .put(&labels)
        .query(&scoped)
        .bearer_auth(ADMIN)
        .json(&json!({"label":"production","version":1}))
        .send()
        .await
        .unwrap();
    assert_eq!(promoted.status(), StatusCode::OK);
    let v2 = client
        .post(&admin)
        .query(&scoped)
        .bearer_auth(ADMIN)
        .json(&{
            let mut body = draft("model-two", "Greetings {{name}}");
            body["base_version"] = json!(1);
            body
        })
        .send()
        .await
        .unwrap();
    assert_eq!(v2.status(), StatusCode::CREATED);
    let stale = client
        .post(&admin)
        .query(&scoped)
        .bearer_auth(ADMIN)
        .json(&draft("model-two", "Stale {{name}}"))
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    assert_eq!(
        stale.json::<Value>().await.unwrap()["code"],
        "stale_version"
    );
    let deployment = |version, reason| {
        client
            .put(&labels)
            .query(&scoped)
            .bearer_auth(ADMIN)
            .json(&json!({"label":"production","version":version,"reason":reason}))
            .send()
    };
    assert_eq!(
        deployment(2, "Promote").await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        deployment(1, "Restore").await.unwrap().status(),
        StatusCode::OK
    );
    let production = client
        .get(&runtime)
        .bearer_auth(&alpha)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Revision>()
        .await
        .unwrap();
    assert_eq!(production.config.model, "model-one");
    let pinned = client
        .get(&runtime)
        .query(&[("version", 2)])
        .bearer_auth(&alpha)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Revision>()
        .await
        .unwrap();
    assert_eq!(pinned.config.model, "model-two");
    assert_eq!(pinned.id, v1.id);
    let other_team = client
        .get(&runtime)
        .query(&[("team", "alpha")])
        .bearer_auth(beta)
        .send()
        .await
        .unwrap();
    assert_eq!(other_team.status(), StatusCode::FORBIDDEN);
    let forbidden_write = client
        .put(&labels)
        .query(&scoped)
        .bearer_auth(alpha)
        .json(&json!({"label":"production","version":1}))
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden_write.status(), StatusCode::FORBIDDEN);
    let history = client
        .get(&admin)
        .query(&scoped)
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<History>()
        .await
        .unwrap();
    assert_eq!(history.versions.len(), 2);
    assert_eq!(history.deployments.len(), 3);
    let rollback = &history.deployments[2];
    assert_eq!((rollback.previous_version, rollback.version), (Some(2), 1));
    assert_eq!(rollback.reason.as_deref(), Some("Restore"));
    assert_eq!(rollback.author, v1.info.author);
}

#[rstest]
#[case::unknown("Hello {{missing}}", "undeclared variable")]
#[case::unused("Hello", "unused variable")]
#[tokio::test]
async fn rejects_invalid_templates(
    #[future(awt)] database: Database,
    #[case] template: &str,
    #[case] expected: &str,
) {
    let server = database.serve(false).await;
    let response = Client::new()
        .post(format!(
            "{}/lens/admin/agents/config?agent=assistant",
            server.url
        ))
        .bearer_auth(ADMIN)
        .json(&draft("model", template))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(response.text().await.unwrap().contains(expected));
}
