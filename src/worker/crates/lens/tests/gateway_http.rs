mod datasets {
    pub mod support;
}

use datasets::support::{ADMIN, Database, database};
use litellm_lens::gateway::{GatewayConfig, Models};
use rstest::rstest;
use serde_json::{Value, json};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{method, path},
};

#[rstest]
#[tokio::test]
async fn embedded_setup_discovers_models_immediately_and_survives_restart(
    #[future(awt)] database: Database,
) {
    let gateway = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .and(wiremock::matchers::header(
            "authorization",
            "Bearer sk-private-model-key",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{
            "model_group":"gateway-chat","mode":"chat",
            "input_cost_per_token":0.000001,"output_cost_per_token":0.000002,
            "max_output_tokens":4096
        }]})))
        .mount(&gateway)
        .await;
    let registry = Models::new(vec![], vec![], None, None).unwrap();
    let server = database.serve_registry(true, registry.clone()).await;
    let client = reqwest::Client::new();
    let now = chrono::Utc::now().timestamp();
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({
            "iss":"litellm","aud":"litellm-lens","sub":"admin","iat":now,"exp":now+30,
            "identity":{"user_role":"proxy_admin","user_id":"admin","team_id":null,"org_id":null,"token":null}
        }),
        &jsonwebtoken::EncodingKey::from_secret(datasets::support::GATEWAY.as_bytes()),
    ).unwrap();
    let status: Value = client
        .post(format!("{}/lens/admin/gateway/connect", server.url))
        .bearer_auth(token)
        .json(&json!({"gateway_url":gateway.uri(),"api_key":"sk-private-model-key"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["connected"], true);
    assert_eq!(status["analysis_models"], 1);
    assert!(!status.to_string().contains("sk-private-model-key"));
    assert_eq!(registry.analysis().models(), vec!["gateway-chat"]);
    drop(server);
    let restored = Models::new(vec![], vec![], None, None).unwrap();
    let _restarted = database.serve_registry(true, restored.clone()).await;
    assert_eq!(restored.analysis().models(), vec!["gateway-chat"]);
}

#[rstest]
#[tokio::test]
async fn signals_validate_against_refreshed_models_without_a_restart(
    #[future(awt)] database: Database,
) {
    let gateway = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[]})))
        .up_to_n_times(1)
        .mount(&gateway)
        .await;
    let registry = Models::new(
        vec![],
        vec![],
        None,
        Some(GatewayConfig::new(&gateway.uri(), "private-gateway-fixture-key".into()).unwrap()),
    )
    .unwrap();
    let server = database.serve_registry(true, registry.clone()).await;
    let client = reqwest::Client::new();
    let config = json!({"model":"new/evaluator","threshold":0.5,"signals":[{"id":"correct","name":"Correctness","question":"Is the result correct?"}]});
    let missing = client
        .put(format!("{}/lens/admin/signals", server.url))
        .bearer_auth(ADMIN)
        .json(&config)
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 400);
    Mock::given(method("GET")).and(path("/model_group/info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[
            {"model_group":"new/evaluator","mode":"evaluation"},
            {"model_group":"typesafe/jev-latest","mode":"decisions"},
            {"model_group":"ordinary-chat","mode":"chat","input_cost_per_token":0.000001,"output_cost_per_token":0.000002,"max_output_tokens":4096},
            {"model_group":"embeddings","mode":"embedding"}
        ]}))).mount(&gateway).await;
    let refreshed: Value = client
        .post(format!("{}/lens/admin/gateway/refresh", server.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(refreshed["connected"], true);
    assert_eq!(refreshed["evaluation_models"], 2);
    let evaluation_models = registry.evaluation().models();
    assert!(evaluation_models.contains(&"new/evaluator".to_owned()));
    assert!(evaluation_models.contains(&"typesafe/jev-latest".to_owned()));
    let saved = client
        .put(format!("{}/lens/admin/signals", server.url))
        .bearer_auth(ADMIN)
        .json(&config)
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), 200);
    let mut decisions = config.clone();
    decisions["model"] = json!("typesafe/jev-latest");
    let saved_decisions = client
        .put(format!("{}/lens/admin/signals", server.url))
        .bearer_auth(ADMIN)
        .json(&decisions)
        .send()
        .await
        .unwrap();
    assert_eq!(saved_decisions.status(), 200);
    let mut chat = config.clone();
    chat["model"] = json!("ordinary-chat");
    let saved_chat = client
        .put(format!("{}/lens/admin/signals", server.url))
        .bearer_auth(ADMIN)
        .json(&chat)
        .send()
        .await
        .unwrap();
    assert_eq!(saved_chat.status(), 200);
    let mut embeddings = config;
    embeddings["model"] = json!("embeddings");
    let rejected = client
        .put(format!("{}/lens/admin/signals", server.url))
        .bearer_auth(ADMIN)
        .json(&embeddings)
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), 400);
    let public: Value = client
        .get(format!("{}/lens/admin/model_group/info", server.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(public["data"].as_array().unwrap().len(), 3);
    assert!(!public.to_string().contains("private-gateway-fixture-key"));
}

#[rstest]
#[case::unavailable(ResponseTemplate::new(503))]
#[case::no_models_yet(ResponseTemplate::new(200).set_body_json(json!({"data":[]})))]
#[tokio::test]
async fn models_load_without_a_restart_when_the_gateway_starts_late(
    #[future(awt)] database: Database,
    #[case] first_response: ResponseTemplate,
) {
    let gateway = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .respond_with(first_response)
        .up_to_n_times(1)
        .mount(&gateway)
        .await;
    Mock::given(method("GET"))
        .and(path("/model_group/info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{
            "model_group":"gateway-chat","mode":"chat",
            "input_cost_per_token":0.000001,"output_cost_per_token":0.000002,
            "max_output_tokens":4096
        }]})))
        .mount(&gateway)
        .await;
    let registry = Models::new(
        vec![],
        vec![],
        None,
        Some(GatewayConfig::new(&gateway.uri(), "private-gateway-fixture-key".into()).unwrap()),
    )
    .unwrap();
    let _server = database.serve_registry(true, registry.clone()).await;

    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        while registry.analysis().models().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
    })
    .await
    .expect("Lens did not retry loading the gateway models");

    assert_eq!(registry.analysis().models(), vec!["gateway-chat"]);
    assert_eq!(
        gateway
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|request| request.url.path() == "/model_group/info")
            .count(),
        2
    );
}
