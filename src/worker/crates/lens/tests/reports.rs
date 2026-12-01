mod datasets {
    pub mod support;
}

use chrono::{TimeDelta, Utc};
use datasets::support::{ADMIN, Database, database};
use lens_analysis::{Deployment, Provider, Secret};
use rstest::rstest;
use serde_json::{Value, json};

#[rstest]
#[case::not_configured(false, "Not configured")]
#[case::empty_scope(true, "No traces matched this scope")]
#[tokio::test]
async fn report_preflight_and_saved_failure_explain_why_the_run_cannot_proceed(
    #[future(awt)] database: Database,
    #[case] configured: bool,
    #[case] reason: &str,
) {
    let deployments = configured
        .then(|| Deployment {
            name: "report-fixture".into(),
            model: "gpt-4o-mini".into(),
            provider: Provider::OpenAiCompatible,
            api_base: Some("http://127.0.0.1:1".parse().unwrap()),
            api_key: Secret::new("unused-fixture-key"),
            input_cost_per_token: Some(0.000001),
            output_cost_per_token: Some(0.000001),
            capacity: Default::default(),
            output_limits: Default::default(),
        })
        .into_iter()
        .collect();
    let server = database.serve_models(true, deployments).await;
    let client = reqwest::Client::new();
    let endpoint = format!("{}/lens/admin/reports", server.url);
    let existing: Value = client
        .get(&endpoint)
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(existing, json!({"configured": configured, "reports": []}));
    let end = Utc::now();
    let body = json!({
        "template": "cost", "start": end - TimeDelta::hours(1), "end": end,
        "agents": ["support", "coding"], "budget_usd": 0.25
    });
    let plan: Value = client
        .post(format!("{endpoint}/plan"))
        .bearer_auth(ADMIN)
        .json(&body)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(plan["metrics"]["traces"], 0, "{plan}");
    assert!(plan["issue"].as_str().unwrap().contains(reason), "{plan}");
    let accepted = client
        .post(&endpoint)
        .bearer_auth(ADMIN)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(accepted.status(), 202);
    let accepted: Value = accepted.json().await.unwrap();
    let id = accepted["id"].as_str().unwrap();
    let report = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let report: Value = client
                .get(format!("{endpoint}/{id}"))
                .bearer_auth(ADMIN)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if report["status"] != "running" {
                break report;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(report["status"], "failed");
    assert!(
        report["error"].as_str().unwrap().contains(reason),
        "{report}"
    );
    assert_eq!(
        report["question"],
        "How can we make our agents more cost-efficient?"
    );
}

#[rstest]
#[tokio::test]
async fn report_persists_progress_and_delivers_writing_guidance_to_the_model(
    #[future(awt)] database: Database,
) {
    use std::time::Duration;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };

    let model = MockServer::start().await;
    let document = json!({"summary":"Escalate permission failures before repeating the lookup.","sections":[{
        "heading":"Stop retrying denied lookups", "observation":"The lookup failed and the agent repeated it.",
        "recommendation":"Route permission failures to a human with the request context.",
        "verification":"Replay the denied lookup and check that the agent opens a handoff without repeating the call.",
        "citations":[0]
    }]});
    Mock::given(method("POST")).and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(3)).set_body_json(json!({
            "model":"gpt-5.6-sol", "choices":[{"message":{"content":document.to_string()},"finish_reason":"stop"}]
        }))).expect(1).mount(&model).await;
    let server = database
        .serve_models(
            true,
            vec![Deployment {
                name: "report-fixture".into(),
                model: "gpt-5.6-sol".into(),
                provider: Provider::OpenAiCompatible,
                api_base: Some(model.uri().parse().unwrap()),
                api_key: Secret::new("unused-fixture-key"),
                input_cost_per_token: Some(0.000001),
                output_cost_per_token: Some(0.000001),
                capacity: Default::default(),
                output_limits: Default::default(),
            }],
        )
        .await;
    let client = reqwest::Client::new();
    let now = Utc::now();
    let nanos = now.timestamp_nanos_opt().unwrap() - 1_000_000_000;
    let key: Value = client
        .post(format!("{}/lens/admin/tracing/keys", server.url))
        .bearer_auth(ADMIN)
        .json(&json!({"name":"Report fixture"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let ingestion = client.post(format!("{}/v1/traces", server.url)).bearer_auth(key["key"].as_str().unwrap()).json(&json!({
        "resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"support"}}]},
        "scopeSpans":[{"spans":[{"traceId":"01020304050607080102030405060708","spanId":"0000000000000001", "name":"Order lookup",
            "startTimeUnixNano":nanos.to_string(),"endTimeUnixNano":(nanos + 100_000).to_string(),
            "attributes":[
                {"key":"gen_ai.operation.name","value":{"stringValue":"chat"}},
                {"key":"gen_ai.input.messages","value":{"stringValue":"[{\"role\":\"user\",\"content\":\"Check my order\"}]"}},
                {"key":"gen_ai.output.messages","value":{"stringValue":"[{\"role\":\"assistant\",\"content\":\"The lookup was denied. I tried again and received the same error.\"}]"}}
            ],"status":{"code":1}
        }]}]}]
    })).send().await.unwrap();
    assert_eq!(ingestion.status(), 200);
    let endpoint = format!("{}/lens/admin/reports", server.url);
    let end = Utc::now();
    let question = "Which support handoffs should we fix?";
    let instructions = "Inspect permission failures and the visible handoff outcome.";
    let accepted: Value = client
        .post(&endpoint)
        .bearer_auth(ADMIN)
        .json(&json!({
            "template":"cost","question":question,"instructions":instructions,
            "start":now-TimeDelta::hours(1),"end":end,"budget_usd":1.0
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let report_url = format!("{endpoint}/{}", accepted["id"].as_str().unwrap());
    let progress: Value = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let report: Value = client
                .get(&report_url)
                .bearer_auth(ADMIN)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if !report["metrics"].is_null() || report["status"] == "failed" {
                break report;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(progress["status"], "running", "{progress}");
    assert_eq!(progress["sampled_traces"], 1);
    assert!(progress["completed_at"].is_null());
    let completed: Value = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let report: Value = client
                .get(&report_url)
                .bearer_auth(ADMIN)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if report["status"] != "running" {
                break report;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(completed["status"], "completed", "{completed}");
    assert_eq!(completed["question"], question);
    assert_eq!(completed["request"]["instructions"], instructions);
    assert!(completed["completed_at"].as_str().is_some());
    assert_eq!(completed["document"], document);
    let received = model.received_requests().await.unwrap();
    let payload: Value = serde_json::from_slice(&received[0].body).unwrap();
    let messages = payload["messages"].as_array().unwrap();
    let text = |message: &Value| match &message["content"] {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join(""),
        _ => panic!("Expected text content"),
    };
    let system = messages
        .iter()
        .find(|message| message["role"] == "system")
        .unwrap();
    assert!(text(system).contains(include_str!("../src/reports/prompt.md")));
    let input: Value = serde_json::from_str(&text(messages.last().unwrap())).unwrap();
    assert_eq!(input["question"], question);
    assert_eq!(input["focus_instructions"], instructions);
    assert_eq!(input["sample"][0]["citation"], 0);
}
