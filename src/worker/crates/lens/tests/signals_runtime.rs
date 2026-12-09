mod datasets {
    pub mod support;
}

use chrono::Utc;
use datasets::support::{Database, INGEST, database};
use lens_contract::{
    feedback::TraceIdentity,
    investigations::Scope,
    signals::{SignalConfig, SignalData, SignalEvidence, SignalFailure, TraceSignalStatus},
};
use lens_decisions::{Deployment, EvaluationModels, Provider, Secret, TransportLimits};
use lens_signals::{LIVE_SWEEP, SignalReader, SignalRepository, run_signal_tick, trace_signals};
use litellm_storage_clickhouse::signals::Signals;
use rstest::rstest;
use serde_json::{Value, json};
use std::time::Duration;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{method, path},
};

#[rstest]
#[case::classified(200, TraceSignalStatus::Classified, false)]
#[case::provider_failed(503, TraceSignalStatus::Failed, false)]
#[case::migrated_workspace_worker(200, TraceSignalStatus::Classified, true)]
#[tokio::test]
async fn ingested_trace_is_classified_and_durable_without_a_gateway(
    #[future(awt)] database: Database,
    #[case] status: u16,
    #[case] expected: TraceSignalStatus,
    #[case] migrated_worker: bool,
) {
    let server = database.serve(false).await;
    let ingested_at = Utc::now();
    let now = ingested_at + chrono::TimeDelta::seconds(30);
    let at = (ingested_at - chrono::TimeDelta::seconds(60))
        .timestamp_nanos_opt()
        .unwrap();
    let payload = json!({"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"signal-agent"}}]},"scopeSpans":[{"spans":[{"traceId":"a1112222333344445555666677778888","spanId":"1111222233334444","name":"Signal agent","startTimeUnixNano":at.to_string(),"endTimeUnixNano":(at+1_000_000).to_string(),"attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"invoke_agent"}},{"key":"gen_ai.agent.name","value":{"stringValue":"signal-agent"}},{"key":"unused.payload","value":{"stringValue":"x".repeat(65536)}},{"key":"gen_ai.input.messages","value":{"stringValue":"[{\"role\":\"user\",\"content\":\"I am frustrated that you ignored the request\"}]"}}],"status":{"code":1}}]}]}]});
    let result = reqwest::Client::new()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(INGEST)
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), 200, "{}", result.text().await.unwrap());
    let provider = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/systemone"))
        .respond_with(
            ResponseTemplate::new(status).set_body_json(json!({"answers":{
                "frustration":{"type":"noul","noul":0.9},
                "__evidence_0":{"type":"choice","choice":"L000","confidence":0.95}
            }})),
        )
        .expect(1)
        .mount(&provider)
        .await;
    let deployment = || Deployment {
        name: "signals".into(),
        model: "typesafe/jev-latest".into(),
        provider: Provider::Typesafe,
        max_input_tokens: None,
        api_base: Some(provider.uri().parse().unwrap()),
        api_key: Some(Secret::new("synthetic-key")),
    };
    let models = EvaluationModels::new(
        lens_analysis::bundled_catalog().unwrap(),
        vec![deployment()],
        TransportLimits {
            timeout: Duration::from_secs(5),
            max_response_bytes: 65536,
        },
    )
    .unwrap();
    let config:SignalConfig=serde_json::from_value(json!({"model":"signals","threshold":0.5,"signals":[{"id":"frustration","name":"Frustration","question":"Is the user frustrated?"}]})).unwrap();
    let repository = Signals(server.store.clone());
    repository.save_config(&config).await.unwrap();
    let settling = run_signal_tick(
        &server.sources,
        Some(&repository),
        Some(&models),
        &|| ingested_at,
        true,
        "",
        LIVE_SWEEP,
    )
    .await
    .unwrap();
    assert_eq!(settling.claimed, 0);
    assert!(provider.received_requests().await.unwrap().is_empty());
    let scope = Scope {
        all_teams: true,
        ..Default::default()
    };
    let sample = SignalReader::sample(
        &server.sources,
        &scope,
        (now - chrono::TimeDelta::minutes(15)).timestamp_millis(),
        now.timestamp_millis(),
        100,
        "",
    )
    .await
    .unwrap();
    let execution = &sample.executions[0];
    let content = SignalReader::content(&server.sources, &scope, execution, "")
        .await
        .unwrap();
    assert_eq!(content.parts.len(), 1);
    let evidence = SignalEvidence {
        span_id: "1111222233334444".into(),
        quote: content.parts[0].content.trim().into(),
    };
    assert_eq!(content.parts[0].span_id, evidence.span_id);
    assert!(
        evidence
            .quote
            .contains("I am frustrated that you ignored the request")
    );
    let identity = TraceIdentity {
        trace_id: execution.trace_id.clone(),
        trace_ref: execution.trace_ref.clone(),
    };
    if migrated_worker {
        use litellm_lens::{
            company,
            gateway::Models,
            signals::{CachedSignals, SignalsWorker},
        };
        company::initialize(&server.store).await.unwrap();
        assert_eq!(
            company::policy(&server.store).await.unwrap().mode,
            company::Mode::Company
        );
        let worker = tokio::spawn(
            SignalsWorker {
                repository: CachedSignals::new(repository.clone(), Default::default()),
                sources: server.sources.clone(),
                models: Models::new(vec![], vec![deployment()], None, None).unwrap(),
            }
            .serve(),
        );
        let classified = tokio::time::timeout(Duration::from_secs(35), async {
            loop {
                if repository
                    .traces(std::slice::from_ref(&identity))
                    .await
                    .unwrap()
                    .first()
                    .is_some_and(|row| row.classified_at.is_some())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        worker.abort();
        classified.expect("the signal worker should persist a verdict after migration");
    } else {
        let tick = run_signal_tick(
            &server.sources,
            Some(&repository),
            Some(&models),
            &|| now,
            true,
            "",
            LIVE_SWEEP,
        )
        .await
        .unwrap();
        assert_eq!(tick.claimed, 1);
    }
    let reopened = Signals(server.store.clone());
    let rows = reopened
        .traces(std::slice::from_ref(&identity))
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert!(rows[0].claimed_until.is_none());
    if !migrated_worker {
        assert_eq!(rows[0].classified_at, Some(now));
    }
    let projected = trace_signals(&identity, rows.first(), &config).unwrap();
    assert_eq!(projected.status, expected);
    assert_eq!(projected.model, "signals");
    assert_eq!(projected.flags.len(), usize::from(status == 200));
    let stored: SignalData = serde_json::from_value(rows[0].data.clone()).unwrap();
    if status == 200 {
        assert_eq!(stored.scores["frustration"], 0.9);
        assert_eq!(stored.evidence.get("frustration"), Some(&evidence));
        assert_eq!(projected.flags[0].signal_id, "frustration");
        assert_eq!(projected.flags[0].score, 0.9);
        assert_eq!(projected.flags[0].evidence.as_ref(), Some(&evidence));
    } else {
        assert!(stored.scores.is_empty());
        assert!(stored.evidence.is_empty());
    }
    let requests = provider.received_requests().await.unwrap();
    assert_eq!(requests.len(), 1);
    let sent: Value = requests[0].body_json().unwrap();
    assert_eq!(sent["model"], "jev-latest");
    assert_eq!(
        sent["state"]["steps"][0]["content"],
        format!("[L000] {}", evidence.quote)
    );
    assert_eq!(sent["questions"].as_object().unwrap().len(), 2);
    assert_eq!(
        sent["questions"]["frustration"],
        json!({"type":"noul","instructions":"Is the user frustrated?"})
    );
    assert_eq!(sent["questions"]["__evidence_0"]["type"], "choice");
    assert!(
        sent["questions"]["__evidence_0"]["instructions"]
            .as_str()
            .unwrap()
            .contains("Is the user frustrated?")
    );
    assert_eq!(
        sent["questions"]["__evidence_0"]["criteria"],
        json!({"L000":null,"none":"No excerpt directly supports a yes answer"})
    );
    assert_eq!(
        run_signal_tick(
            &server.sources,
            Some(&reopened),
            Some(&models),
            &|| now,
            true,
            "",
            LIVE_SWEEP
        )
        .await
        .unwrap()
        .claimed,
        0
    );
    assert_eq!(provider.received_requests().await.unwrap().len(), 1);
}

#[rstest]
#[tokio::test]
async fn typed_answers_from_multiple_models_survive_storage_and_project_flags(
    #[future(awt)] database: Database,
) {
    let server = database.serve(false).await;
    let now = Utc::now() + chrono::TimeDelta::seconds(30);
    let at = (now - chrono::TimeDelta::minutes(1))
        .timestamp_nanos_opt()
        .unwrap();
    let response = reqwest::Client::new()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(INGEST)
        .json(&json!({"resourceSpans":[{"scopeSpans":[{"spans":[{
            "traceId":"a1112222333344445555666677778888","spanId":"1111222233334444",
            "name":"Typed run","startTimeUnixNano":at.to_string(),"endTimeUnixNano":(at+1_000_000).to_string(),
            "attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"invoke_agent"}},
                          {"key":"gen_ai.input.messages","value":{"stringValue":"[{\"role\":\"user\",\"content\":\"Please review the completed report\"}]"}}],
            "status":{"code":1}
        }]}]}]}))
        .send().await.unwrap();
    assert_eq!(response.status(), 200);
    let provider = MockServer::start().await;
    Mock::given(method("POST")).and(path("/v1/decisions"))
        .respond_with(|request: &wiremock::Request| {
            let request: Value = request.body_json().unwrap();
            let questions = request["questions"].as_object().unwrap();
            assert_eq!(questions.len(), 1);
            let answers = if questions.contains_key("intent") {
                json!({"intent":{"type":"choice","choice":"Review","confidence":0.8}})
            } else {
                assert_eq!(questions["quality"]["criteria"], json!(["Low","High"]));
                json!({"quality":{"type":"score","score":0.9,"confidence":0.9,"probabilities":{"0":0.1,"1":0.9}}})
            };
            ResponseTemplate::new(200).set_body_json(json!({"answers":answers}))
        })
        .expect(2).mount(&provider).await;
    let models = EvaluationModels::new(
        lens_analysis::bundled_catalog().unwrap(),
        ["choice-model", "score-model"]
            .map(|name| Deployment {
                name: name.into(),
                model: "perplexity/pplx-decider-v1.3".into(),
                provider: Provider::Perplexity,
                max_input_tokens: None,
                api_base: Some(provider.uri().parse().unwrap()),
                api_key: Some(Secret::new("synthetic-key")),
            })
            .into(),
        TransportLimits {
            timeout: Duration::from_secs(5),
            max_response_bytes: 65536,
        },
    )
    .unwrap();
    let config: SignalConfig = serde_json::from_value(json!({"model":"choice-model","signals":[
        {"id":"intent","name":"Intent","question":"What did the user want?","answer":{"type":"choice","options":["Review","Write"],"alert_on":["Review"]}},
        {"id":"quality","name":"Quality","question":"How complete was the report?","model":"score-model","answer":{"type":"score","levels":["Low","High"],"alert_on":{"min":0.8}}}
    ]})).unwrap();
    let repository = Signals(server.store.clone());
    repository.save_config(&config).await.unwrap();
    assert_eq!(
        run_signal_tick(
            &server.sources,
            Some(&repository),
            Some(&models),
            &|| now,
            true,
            "",
            LIVE_SWEEP,
        )
        .await
        .unwrap()
        .claimed,
        1
    );
    let sample = SignalReader::sample(
        &server.sources,
        &Scope {
            all_teams: true,
            ..Default::default()
        },
        (now - chrono::TimeDelta::minutes(15)).timestamp_millis(),
        now.timestamp_millis(),
        10,
        "",
    )
    .await
    .unwrap();
    let execution = &sample.executions[0];
    let identity = TraceIdentity {
        trace_id: execution.trace_id.clone(),
        trace_ref: execution.trace_ref.clone(),
    };
    let rows = repository
        .traces(std::slice::from_ref(&identity))
        .await
        .unwrap();
    let stored: SignalData = serde_json::from_value(rows[0].data.clone()).unwrap();
    assert!(stored.scores.is_empty());
    assert!(stored.evidence.is_empty());
    assert_eq!(
        json!(stored.answers),
        json!({
            "intent":{"type":"choice","choice":"Review","confidence":0.8},
            "quality":{"type":"score","score":0.9,"confidence":0.9,"probabilities":[0.1,0.9]}
        })
    );
    let projection = trace_signals(&identity, rows.first(), &config).unwrap();
    assert_eq!(projection.status, TraceSignalStatus::Classified);
    assert!(!projection.partial);
    assert_eq!(projection.answers.len(), 2);
    assert_eq!(projection.flags.len(), 2);
    assert_eq!(
        projection.flags[0].answer.as_ref(),
        stored.answers.get("quality")
    );
    assert_eq!(
        projection.flags[1].answer.as_ref(),
        stored.answers.get("intent")
    );
}

#[rstest]
#[case::provider_refusal(None)]
#[case::advertised_capacity(std::num::NonZeroU64::new(4096))]
#[tokio::test]
async fn oversized_gateway_trace_keeps_durable_scores_and_reports_partial_coverage(
    #[future(awt)] database: Database,
    #[case] capacity: Option<std::num::NonZeroU64>,
) {
    let server = database.serve(false).await;
    let now = Utc::now();
    let at = (now - chrono::TimeDelta::seconds(60))
        .timestamp_nanos_opt()
        .unwrap();
    let content = format!(
        "{} Please fix the repeated failure",
        "Запрос пользователя 🦀 ".repeat(2000)
    );
    let payload = json!({"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":"b1112222333344445555666677778888","spanId":"1111222233334444","name":"Large agent run","startTimeUnixNano":at.to_string(),"endTimeUnixNano":(at+1_000_000).to_string(),"attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"invoke_agent"}},{"key":"gen_ai.input.messages","value":{"stringValue":json!([{"role":"user","content":content}]).to_string()}}],"status":{"code":1}}]}]}]});
    let http = reqwest::Client::new();
    assert_eq!(
        http.post(format!("{}/v1/traces", server.url))
            .bearer_auth(INGEST)
            .json(&payload)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let provider = MockServer::start().await;
    Mock::given(method("POST")).and(path("/v1/decisions"))
        .respond_with(|request: &wiremock::Request| {
            if request.body.len() > 3000 {
                ResponseTemplate::new(400).set_body_json(json!({"detail":{"error_type":"max_tokens_exceeded"}}))
            } else {
                ResponseTemplate::new(200).set_body_json(json!({"answers":[{"name":"frustration","type":"predicate","probability":0.9}]}))
            }
        }).expect(1..16).up_to_n_times(16).mount(&provider).await;
    let models = EvaluationModels::new(
        lens_analysis::bundled_catalog().unwrap(),
        vec![Deployment {
            name: "signals".into(),
            model: "test-evaluation-alias".into(),
            provider: Provider::DecisionsCompatible,
            max_input_tokens: capacity,
            api_base: Some(provider.uri().parse().unwrap()),
            api_key: Some(Secret::new("synthetic-key")),
        }],
        Default::default(),
    )
    .unwrap();
    let config: SignalConfig = serde_json::from_value(json!({"model":"signals","threshold":0.5,"signals":[{"id":"frustration","name":"Frustration","question":"Is the user frustrated?"}]})).unwrap();
    let repository = Signals(server.store.clone());
    repository.save_config(&config).await.unwrap();
    let settled = now + chrono::TimeDelta::seconds(30);
    let tick = run_signal_tick(
        &server.sources,
        Some(&repository),
        Some(&models),
        &|| settled,
        true,
        "",
        LIVE_SWEEP,
    )
    .await
    .unwrap();
    assert_eq!(tick.claimed, 1);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let read_url = format!("http://{}", listener.local_addr().unwrap());
    let authentication = std::sync::Arc::new(lens_auth::Authentication {
        settings: lens_auth::Settings::new(datasets::support::ADMIN, None, &read_url).unwrap(),
        sessions: litellm_storage_clickhouse::sessions::Sessions(server.store.clone()),
    });
    let routes = lens_server::signals::router(
        authentication,
        Signals(server.store.clone()),
        vec!["signals".into()],
    );
    let read_task = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    let sample = SignalReader::sample(
        &server.sources,
        &Scope {
            all_teams: true,
            ..Default::default()
        },
        (now - chrono::TimeDelta::minutes(15)).timestamp_millis(),
        settled.timestamp_millis(),
        100,
        "",
    )
    .await
    .unwrap();
    let execution = &sample.executions[0];
    let traces =
        json!({"traces":[{"trace_id":execution.trace_id,"trace_ref":execution.trace_ref}]});
    let response = http
        .post(format!("{read_url}/lens/admin/traces/signals"))
        .bearer_auth(datasets::support::ADMIN)
        .json(&traces)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let data: Value = response.json().await.unwrap();
    read_task.abort();
    assert_eq!(data[0]["status"], "classified");
    assert_eq!(data[0]["partial"], true);
    assert_eq!(data[0]["flags"][0]["score"], 0.9);
    assert!(data[0]["flags"][0].get("evidence").is_none());
    let requests = provider.received_requests().await.unwrap();
    assert!(requests.last().unwrap().body.len() <= 3000);
    if capacity.is_none() {
        assert!(requests[0].body.len() > 3000);
        assert!(requests.len() > 2);
    }
    assert_eq!(
        run_signal_tick(
            &server.sources,
            Some(&repository),
            Some(&models),
            &|| settled,
            true,
            "",
            LIVE_SWEEP
        )
        .await
        .unwrap()
        .claimed,
        0
    );
}

const JUDGE_ANSWERS: &str = "```json\n{\"answers\":[{\"id\":\"frustration\",\"probability\":0.9,\"choice\":null},{\"id\":\"__evidence_0\",\"probability\":null,\"choice\":\"[L000]\"}]}\n```";

#[rstest]
#[case::classified(200, JUDGE_ANSWERS, TraceSignalStatus::Classified, None)]
#[case::rate_limited(
    429,
    JUDGE_ANSWERS,
    TraceSignalStatus::Failed,
    Some(SignalFailure::Transient { retry_after_seconds: None })
)]
#[case::unusable_reply(
    200,
    "I cannot judge this run.",
    TraceSignalStatus::Failed,
    Some(SignalFailure::Permanent)
)]
#[tokio::test]
async fn ingested_trace_is_classified_by_a_chat_model_configured_for_analysis(
    #[future(awt)] database: Database,
    #[case] status: u16,
    #[case] answers: &str,
    #[case] expected: TraceSignalStatus,
    #[case] failure: Option<SignalFailure>,
) {
    let server = database.serve(false).await;
    let ingested_at = Utc::now();
    let now = ingested_at + chrono::TimeDelta::seconds(30);
    let at = (ingested_at - chrono::TimeDelta::seconds(60))
        .timestamp_nanos_opt()
        .unwrap();
    let payload = json!({"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"signal-agent"}}]},"scopeSpans":[{"spans":[{"traceId":"c1112222333344445555666677778888","spanId":"3111222233334444","name":"Signal agent","startTimeUnixNano":at.to_string(),"endTimeUnixNano":(at+1_000_000).to_string(),"attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"invoke_agent"}},{"key":"gen_ai.agent.name","value":{"stringValue":"signal-agent"}},{"key":"gen_ai.input.messages","value":{"stringValue":"[{\"role\":\"user\",\"content\":\"I am frustrated that you ignored the request\"}]"}}],"status":{"code":1}}]}]}]});
    let result = reqwest::Client::new()
        .post(format!("{}/v1/traces", server.url))
        .bearer_auth(INGEST)
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), 200, "{}", result.text().await.unwrap());
    let provider = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/chat/completions"))
        .respond_with(ResponseTemplate::new(status).set_body_json(json!({
            "model": "long-context-chat",
            "choices": [{"message": {"content": answers}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 20}
        })))
        .expect(1)
        .mount(&provider)
        .await;
    let catalog = lens_analysis::bundled_catalog().unwrap();
    let models = litellm_lens::signals::SignalModels {
        evaluation: std::sync::Arc::new(
            EvaluationModels::new(catalog.clone(), vec![], TransportLimits::default()).unwrap(),
        ),
        analysis: std::sync::Arc::new(
            lens_analysis::AnalysisModels::new(
                catalog,
                vec![lens_analysis::Deployment {
                    name: "judge".into(),
                    model: "long-context-chat".into(),
                    provider: lens_analysis::Provider::OpenAiCompatible,
                    api_base: Some(format!("{}/v1", provider.uri()).parse().unwrap()),
                    api_key: lens_analysis::Secret::new("synthetic-key"),
                    input_cost_per_token: Some(0.000001),
                    output_cost_per_token: Some(0.000002),
                    cache_rates: Default::default(),
                    capacity: lens_inference::ModelCapacity {
                        max_input_tokens: 1_000_000.try_into().ok(),
                        max_output_tokens: 4096.try_into().ok(),
                    },
                    output_limits: Default::default(),
                }],
                Default::default(),
            )
            .unwrap(),
        ),
    };
    let config: SignalConfig = serde_json::from_value(json!({"model":"judge","threshold":0.5,"signals":[{"id":"frustration","name":"Frustration","question":"Is the user frustrated?"}]})).unwrap();
    let repository = Signals(server.store.clone());
    repository.save_config(&config).await.unwrap();
    let tick = run_signal_tick(
        &server.sources,
        Some(&repository),
        Some(&models),
        &|| now,
        true,
        "",
        LIVE_SWEEP,
    )
    .await
    .unwrap();
    assert_eq!(tick.claimed, 1);
    let identity = TraceIdentity {
        trace_id: "c1112222333344445555666677778888".into(),
        trace_ref: SignalReader::sample(
            &server.sources,
            &Scope {
                all_teams: true,
                ..Default::default()
            },
            (now - chrono::TimeDelta::minutes(15)).timestamp_millis(),
            now.timestamp_millis(),
            100,
            "",
        )
        .await
        .unwrap()
        .executions[0]
            .trace_ref
            .clone(),
    };
    let rows = repository
        .traces(std::slice::from_ref(&identity))
        .await
        .unwrap();
    let projected = trace_signals(&identity, rows.first(), &config).unwrap();
    assert_eq!(projected.status, expected);
    assert_eq!(projected.model, "judge");
    let stored: SignalData = serde_json::from_value(rows[0].data.clone()).unwrap();
    let sent: Value = provider.received_requests().await.unwrap()[0]
        .body_json()
        .unwrap();
    assert_eq!(sent["model"], "long-context-chat");
    let asked: Value = serde_json::from_str(
        sent["messages"].as_array().unwrap().last().unwrap()["content"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let passage = asked["trace"]["steps"][0]["content"].as_str().unwrap();
    assert!(passage.starts_with("[L000] "));
    assert!(passage.contains("I am frustrated that you ignored the request"));
    assert_eq!(
        asked["questions"][1],
        json!({"id":"frustration","type":"noul","instructions":"Is the user frustrated?"})
    );
    assert_eq!(asked["questions"][0]["id"], "__evidence_0");
    assert_eq!(stored.failure, failure);
    if expected == TraceSignalStatus::Classified {
        assert_eq!(stored.scores["frustration"], 0.9);
        assert_eq!(projected.flags[0].score, 0.9);
        assert_eq!(
            projected.flags[0].evidence,
            Some(SignalEvidence {
                span_id: "3111222233334444".into(),
                quote: passage.trim_start_matches("[L000] ").into(),
            })
        );
    } else {
        assert!(stored.scores.is_empty());
        assert!(projected.flags.is_empty());
    }
}
