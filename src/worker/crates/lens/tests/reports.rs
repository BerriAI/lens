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
            cache_rates: Default::default(),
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

const LATE_SPAN: &str = "0000000000000041";
const LATE_QUOTE: &str =
    "lookup_tool returned permission_denied; python3 support_handoff.py completed the transfer";

fn late_evidence_trace(nanos: i64, trace_id: &str) -> Value {
    let spans = (1..=65).map(|index| {
        let content = if index == 65 {
            format!("{}{}", "recorded context ".repeat(80), LATE_QUOTE)
        } else {
            "Routine context recorded before the lookup outcome.".into()
        };
        let mut span = json!({
            "traceId":trace_id,
            "spanId":format!("{index:016x}"), "name":format!("Support step {index}"),
            "startTimeUnixNano":(nanos + index).to_string(),
            "endTimeUnixNano":(nanos + index + 100_000).to_string(),
            "attributes":[
                {"key":"gen_ai.operation.name","value":{"stringValue":"chat"}},
                {"key":"gen_ai.agent.name","value":{"stringValue":"support"}},
                {"key":"gen_ai.output.messages","value":{"stringValue":json!([{"role":"assistant","content":content}]).to_string()}}
            ],"status":{"code":1}
        });
        if index != 1 {
            span["parentSpanId"] = json!("0000000000000001");
        }
        span
    }).collect::<Vec<_>>();
    json!({"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"support"}}]},"scopeSpans":[{"spans":spans}]}]})
}

fn message_text(message: &Value) -> String {
    match &message["content"] {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join(""),
        _ => panic!("Expected text content"),
    }
}

#[rstest]
#[tokio::test]
async fn report_reads_late_evidence_through_model_tools_and_synthesizes_verified_findings(
    #[future(awt)] database: Database,
) {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::Duration,
    };
    use wiremock::{
        Mock, MockServer, Request, ResponseTemplate,
        matchers::{method, path},
    };

    let model = MockServer::start().await;
    let document = json!({"summary":"Route denied lookups through python3 support_handoff.py.","sections":[{
        "heading":"Use python3 for the support handoff", "observation":"The lookup was denied, and support_handoff.py completed the transfer.",
        "recommendation":"Route permission failures through python3 support_handoff.py with the request context.",
        "verification":"Replay the denied lookup and check that the transfer completes without another lookup.",
        "citations":[0]
    }]});
    let document_reply = document.clone();
    let analysis_calls = Arc::new(AtomicUsize::new(0));
    let calls = analysis_calls.clone();
    let deep_guidance_seen = Arc::new(AtomicBool::new(false));
    let guidance_seen = deep_guidance_seen.clone();
    let late_catalog_seen = Arc::new(AtomicBool::new(false));
    let catalog_seen = late_catalog_seen.clone();
    let late_quote_seen = Arc::new(AtomicBool::new(false));
    let quote_seen = late_quote_seen.clone();
    Mock::given(method("POST")).and(path("/chat/completions"))
        .respond_with(move |request: &Request| {
            let body: Value = request.body_json().unwrap();
            let messages = body["messages"].as_array().unwrap();
            let system = message_text(messages.iter().find(|message| message["role"] == "system").unwrap());
            let prompt: Value = serde_json::from_str(system.rsplit_once("\n\n").map_or(system.as_str(), |(_, json)| json)).unwrap_or(Value::Null);
            let content = if prompt["stage"] == "report_analysis" {
                let task = prompt["task"].as_str().unwrap();
                guidance_seen.store(task.contains("Do deep analysis") && task.contains("Use independently instructed subagents") && task.contains("Choose the division of work and number of subagents yourself") && task.contains(include_str!("../src/reports/scope.md")), Ordering::SeqCst);
                let execution = &prompt["execution_ids"][0];
                match calls.fetch_add(1, Ordering::SeqCst) {
                    0 => json!({"tools":[{"action":"catalog","execution_id":execution}]}),
                    1 => {
                        catalog_seen.store(body.to_string().contains(LATE_SPAN), Ordering::SeqCst);
                        json!({"tools":[{"action":"read","execution_id":execution,"span_ids":[LATE_SPAN],"char_start":1000,"char_end":2000}]})
                    }
                    _ => {
                        quote_seen.store(body.to_string().contains(LATE_QUOTE), Ordering::SeqCst);
                        json!({"result":{"findings":[{
                            "title":"Use python3 for the support handoff", "description":"The lookup was denied before the handoff completed.",
                            "check_id":"report_question", "kind":"issue", "suggestion":"Route permission failures through python3 support_handoff.py.",
                            "evidence":[{"execution_id":execution,"span_id":LATE_SPAN,"quote":LATE_QUOTE,"role":"support"}],
                            "brief":{"problem":"The lookup requires a permission handoff","user_goal":"Resolve the support request","what_happened":"The lookup was denied and the handoff completed","test_cases":[{"input":"A denied lookup","expected":"Complete the handoff without retrying the denied lookup"}]}
                        }]}})
                    }
                }
            } else {
                document_reply.clone()
            };
            ResponseTemplate::new(200).set_delay(Duration::from_secs(1)).set_body_json(json!({
                "model":"gpt-5.6-sol", "choices":[{"message":{"role":"assistant","content":content.to_string()},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":100,"completion_tokens":100,"total_tokens":200}
            }))
        }).mount(&model).await;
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
                cache_rates: Default::default(),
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
    let ingestion = client
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(key["key"].as_str().unwrap())
        .json(&json!({"resourceSpans":[
            late_evidence_trace(nanos, "01020304050607080102030405060708")["resourceSpans"][0],
            late_evidence_trace(nanos, "02020304050607080102030405060708")["resourceSpans"][0]
        ]}))
        .send()
        .await
        .unwrap();
    assert_eq!(ingestion.status(), 200);
    let endpoint = format!("{}/lens/admin/reports", server.url);
    let question = "Which support handoffs should we fix?";
    let instructions = "Inspect permission failures and the visible handoff outcome.";
    let body = json!({
        "template":"cost","question":question,"instructions":instructions,
        "start":now-TimeDelta::hours(1),"end":Utc::now(),"budget_usd":1.0,
        "max_traces":1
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
    assert_eq!(plan["metrics"]["traces"], 2, "{plan}");
    assert_eq!(plan["sampled_traces"], 1, "{plan}");
    let accepted: Value = client
        .post(&endpoint)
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
    assert_eq!(progress["metrics"]["traces"], 2);
    assert!(progress["completed_at"].is_null());
    let completed: Value = tokio::time::timeout(Duration::from_secs(30), async {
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
    assert_eq!(completed["request"]["max_traces"], 1);
    assert_eq!(completed["progress"]["coverage"]["selected"], 1);
    assert!(completed["completed_at"].as_str().is_some());
    assert_eq!(completed["document"], document);
    assert!(
        late_catalog_seen.load(Ordering::SeqCst),
        "The model must discover the span after the first content page"
    );
    assert!(
        late_quote_seen.load(Ordering::SeqCst),
        "The model must receive the requested text beyond the old excerpt limit"
    );
    assert!(
        deep_guidance_seen.load(Ordering::SeqCst),
        "The parent model must receive the deep-analysis and subagent instructions in its system message"
    );
    assert_eq!(analysis_calls.load(Ordering::SeqCst), 3);
    let received = model.received_requests().await.unwrap();
    let payload: Value = serde_json::from_slice(&received.last().unwrap().body).unwrap();
    let messages = payload["messages"].as_array().unwrap();
    let system = messages
        .iter()
        .find(|message| message["role"] == "system")
        .unwrap();
    assert!(message_text(system).contains(include_str!("../src/reports/prompt.md")));
    assert!(message_text(system).contains(include_str!("../src/reports/scope.md")));
    let input: Value = serde_json::from_str(&message_text(messages.last().unwrap())).unwrap();
    assert_eq!(input["question"], question);
    assert_eq!(input["focus_instructions"], instructions);
    assert_eq!(
        input["verified_findings"][0]["evidence"][0]["quote"],
        LATE_QUOTE
    );
    assert_eq!(input["allowed_citations"][0]["citation"], 0);
}
