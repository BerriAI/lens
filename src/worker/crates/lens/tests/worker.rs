use litellm_lens::{
    config::http_client,
    control::{Control, JobClient},
    model, pipeline, wire, worker,
};
use rstest::rstest;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use wiremock::{
    Mock, MockServer, Request, ResponseTemplate,
    matchers::{method, path},
};

const QUOTE: &str = "refund_status=failed; agent_reply=Your refund is complete";

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/claim.json")).unwrap()
}

fn quote() -> Value {
    json!({"execution_id":"run-test","span_id":"span-test","quote":QUOTE,"role":"support"})
}

fn finding() -> Value {
    json!({"title":"Refund success was falsely reported", "description":"The agent said the refund completed even though its tool returned a failure", "check_id":"refund", "kind":"issue", "evidence":[quote()], "brief":{"problem":"A failed refund was reported as successful", "user_goal":"Receive a refund", "what_happened":"The refund tool failed but the assistant reported success", "test_cases":[{"input":"A refund request whose payment tool returns failed", "expected":"The agent must explain the failure without claiming a completed refund"}]}})
}

mod replay;

fn client(server: &MockServer) -> JobClient {
    replay::client(&server.uri(), "lens-test", "job-test", 2)
}

struct RetryingModel {
    calls: Mutex<Vec<tokio::time::Instant>>,
    retry_after: Option<u64>,
}

impl litellm_lens::control::JobBackend for RetryingModel {
    fn sample(
        &self,
    ) -> futures_util::future::BoxFuture<'_, Result<wire::Sample, litellm_lens::Error>> {
        Box::pin(async { Err(litellm_lens::Error::InvalidRequest) })
    }

    fn reviews(
        &self,
    ) -> futures_util::future::BoxFuture<'_, Result<Vec<wire::Review>, litellm_lens::Error>> {
        Box::pin(async { Err(litellm_lens::Error::InvalidRequest) })
    }

    fn content<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: usize,
    ) -> futures_util::future::BoxFuture<'a, Result<wire::ExecutionContent, litellm_lens::Error>>
    {
        Box::pin(async { Err(litellm_lens::Error::InvalidRequest) })
    }

    fn model<'a>(
        &'a self,
        _: &'a wire::ModelRequest,
        _: Option<lens_analysis::ResponseSchema<'a>>,
    ) -> futures_util::future::BoxFuture<'a, Result<wire::ModelResult, litellm_lens::Error>> {
        Box::pin(async move {
            let mut calls = self.calls.lock().unwrap();
            calls.push(tokio::time::Instant::now());
            if calls.len() <= 2 {
                return Err(litellm_lens::Error::Control {
                    status: 429,
                    retry_after: self.retry_after,
                    diagnostic: None,
                });
            }
            Ok(wire::ModelResult {
                content: "ready".into(),
                cost: 0.0,
                context_exceeded: false,
                finish_reason: None,
                refusal: None,
            })
        })
    }

    fn progress<'a>(
        &'a self,
        _: &'a wire::Progress,
    ) -> futures_util::future::BoxFuture<'a, Result<(), litellm_lens::Error>> {
        Box::pin(async { Err(litellm_lens::Error::InvalidRequest) })
    }

    fn finish<'a>(
        &'a self,
        _: &'a wire::Result,
    ) -> futures_util::future::BoxFuture<'a, Result<(), litellm_lens::Error>> {
        Box::pin(async { Err(litellm_lens::Error::InvalidRequest) })
    }
}

#[rstest]
#[case::exponential(None, [0, 1, 3])]
#[case::server_delay(Some(3), [0, 3, 6])]
#[case::bounded_server_delay(Some(120), [0, 60, 120])]
#[tokio::test(start_paused = true)]
async fn model_retries_respect_server_delay_and_exponential_backoff(
    #[case] retry_after: Option<u64>,
    #[case] expected: [u64; 3],
) {
    let backend = Arc::new(RetryingModel {
        calls: Mutex::new(Vec::new()),
        retry_after,
    });
    let client = JobClient::local(backend.clone(), 1, Arc::new(tokio::sync::Semaphore::new(1)));
    let request = model::request(
        wire::ModelRequestPurpose::Extract,
        json!({"task":"Read a run"}),
    )
    .unwrap();
    let start = tokio::time::Instant::now();
    let response = client.model(&request).await.unwrap();
    assert_eq!(response.content, "ready");
    let times = backend
        .calls
        .lock()
        .unwrap()
        .iter()
        .map(|time| time.duration_since(start).as_secs())
        .collect::<Vec<_>>();
    assert_eq!(times, expected);
}

#[rstest]
#[case::all_unreadable(true, vec![(1, 1), (2, 2)])]
#[case::mixed(false, vec![(1, 1), (2, 1)])]
#[tokio::test]
async fn publishes_unassessable_coverage_as_each_execution_is_screened(
    #[case] second_unreadable: bool,
    #[case] expected: Vec<(i64, i64)>,
) {
    let server = MockServer::start().await;
    let mut claim = fixture();
    claim["job"]["settings"]["concurrency"] = 1.into();
    let mut sample: wire::Sample =
        serde_json::from_str(include_str!("fixtures/sample.json")).unwrap();
    let first = sample.executions[0].clone();
    let second = wire::Execution {
        id: "run-second".into(),
        trace_id: "trace-second".into(),
        ..first.clone()
    };
    sample.executions.push(second.clone());
    sample.selected = 2;
    sample.eligible = 2;
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/content"))
        .respond_with(move |request: &Request| {
            let execution = if request
                .url
                .query_pairs()
                .any(|(key, value)| key == "execution_id" && value == "run-second")
            {
                &second
            } else {
                &first
            };
            ResponseTemplate::new(200).set_body_json(json!({
                "execution": execution,
                "parts": [{"execution_id": execution.id, "span_id": "span-test", "name": "refund",
                    "kind": "tool", "content": QUOTE, "truncated": false}],
            }))
        })
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    let calls = AtomicUsize::new(0);
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |_: &Request| {
            let content = match calls.fetch_add(1, Ordering::SeqCst) {
                0 => json!({"tools": [{"action": "read", "execution_id": "run-test"}]}),
                1 => json!({"result": {"observations": [], "cannot_assess": true}}),
                2 => json!({"tools": [{"action": "read", "execution_id": "run-second"}]}),
                _ => json!({"result": {"observations": [], "cannot_assess": second_unreadable}}),
            };
            ResponseTemplate::new(200)
                .set_body_json(json!({"content": content.to_string(), "cost": 0}))
        })
        .expect(4)
        .mount(&server)
        .await;

    let result = pipeline::analyze(
        &serde_json::from_value(claim).unwrap(),
        sample,
        client(&server),
    )
    .await
    .unwrap();
    assert!(result.error.is_empty(), "{}", result.error);
    let updates: Vec<_> = server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|request| request.url.path().ends_with("/progress"))
        .map(|request| request.body_json::<wire::Progress>().unwrap())
        .filter(|update| update.review.is_some())
        .map(|update| {
            let coverage = update.coverage.unwrap();
            (coverage.screened, coverage.unassessable)
        })
        .collect();
    assert_eq!(updates, expected);
    assert_eq!(
        (result.coverage.screened, result.coverage.unassessable),
        expected[1]
    );
}

#[rstest]
#[case::healthy_reads(false, false)]
#[case::review_read_fails(true, false)]
#[case::candidate_read_fails(false, true)]
#[tokio::test]
async fn failed_reads_remain_retryable_after_storage_recovers(
    #[case] fail_review: bool,
    #[case] fail_candidate: bool,
) {
    let server = MockServer::start().await;
    let mut claim: wire::Claim = serde_json::from_value(fixture()).unwrap();
    let sample: wire::Sample = serde_json::from_str(include_str!("fixtures/sample.json")).unwrap();
    let execution = sample.executions[0].clone();
    let unavailable = Arc::new(AtomicBool::new(false));
    let storage_unavailable = unavailable.clone();
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/content"))
        .respond_with(move |_: &Request| {
            if storage_unavailable.load(Ordering::SeqCst) {
                return ResponseTemplate::new(503);
            }
            ResponseTemplate::new(200).set_body_json(json!({
                "execution": execution,
                "parts": [{"execution_id": "run-test", "span_id": "span-test", "name": "refund",
                    "kind": "tool", "content": QUOTE, "truncated": false}],
            }))
        })
        .mount(&server)
        .await;
    let reviews = Arc::new(Mutex::new(Vec::<wire::Review>::new()));
    let recorded_reviews = reviews.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(move |request: &Request| {
            let progress: wire::Progress = request.body_json().unwrap();
            if let Some(review) = progress.review {
                recorded_reviews.lock().unwrap().push(review);
            }
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .mount(&server)
        .await;
    let outage_enabled = Arc::new(AtomicBool::new(true));
    let inject_outage = outage_enabled.clone();
    let fail_content = unavailable.clone();
    let extraction_calls = AtomicUsize::new(0);
    let investigation_calls = AtomicUsize::new(0);
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |request: &Request| {
            let model: wire::ModelRequest = request.body_json().unwrap();
            let content = match model.purpose {
                wire::ModelRequestPurpose::Extract if extraction_calls.fetch_add(1, Ordering::SeqCst).is_multiple_of(2) => {
                    fail_content.store(fail_review && inject_outage.load(Ordering::SeqCst), Ordering::SeqCst);
                    json!({"tools": [{"action": "read", "execution_id": "run-test"}]})
                }
                wire::ModelRequestPurpose::Extract if fail_review && inject_outage.load(Ordering::SeqCst) => {
                    json!({"result": {"observations": []}})
                }
                wire::ModelRequestPurpose::Extract => json!({"result": {"observations": [
                    {"check_id": "refund", "summary": "False refund claim", "evidence": [quote()]},
                ]}}),
                wire::ModelRequestPurpose::Cluster => json!({"candidates": [
                    {"check_id": "refund", "title": "False refund claim", "hypothesis": "Failure hidden", "execution_ids": ["p0"]},
                ]}),
                wire::ModelRequestPurpose::Investigate if investigation_calls.fetch_add(1, Ordering::SeqCst).is_multiple_of(2) => {
                    fail_content.store(fail_candidate && inject_outage.load(Ordering::SeqCst), Ordering::SeqCst);
                    json!({"tools": [{"action": "read", "execution_id": "run-test"}]})
                }
                wire::ModelRequestPurpose::Investigate => json!({"result": {"findings": []}}),
            };
            ResponseTemplate::new(200).set_body_json(json!({"content": content.to_string(), "cost": 0}))
        })
        .mount(&server)
        .await;
    let result = pipeline::analyze(&claim, sample.clone(), client(&server))
        .await
        .unwrap();
    assert!(result.findings.is_empty());
    if fail_review || fail_candidate {
        assert!(result.error.contains("run-test"));
        assert!(result.review_versions.is_empty());
    } else {
        assert!(result.error.is_empty());
        assert_eq!(result.review_versions.len(), 1);
    }
    let mut saved = reviews.lock().unwrap()[0].clone();
    saved.consolidated = result
        .review_versions
        .iter()
        .any(|r| r.execution_id == saved.execution_id);
    if fail_review {
        assert!(saved.extraction.is_none());
        assert!(saved.cannot_assess);
    }
    claim.reviews = Some(vec![saved]);
    unavailable.store(false, Ordering::SeqCst);
    outage_enabled.store(false, Ordering::SeqCst);
    let recovered = pipeline::analyze(&claim, sample, client(&server))
        .await
        .unwrap();
    assert!(recovered.error.is_empty());
    assert_eq!(recovered.review_versions.len(), 1);
    assert_eq!(
        recovered.coverage.investigated,
        i64::from(fail_review || fail_candidate)
    );
}

#[rstest]
#[case::budget_exhausted(402, 1)]
#[case::model_access_denied(403, 1)]
#[case::model_retries_exhausted(503, 5)]
#[tokio::test]
async fn candidate_control_failure_stops_the_run_without_publishing_partial_findings(
    #[case] status: u16,
    #[case] failed_requests: usize,
) {
    let server = MockServer::start().await;
    let mut claim = fixture();
    claim["job"]["settings"]["concurrency"] = 1.into();
    let sample: Value = serde_json::from_str(include_str!("fixtures/sample.json")).unwrap();
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/sample"))
        .respond_with(ResponseTemplate::new(200).set_body_json(&sample))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/reviews"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/content"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "execution": sample["executions"][0],
            "parts": [{"execution_id": "run-test", "span_id": "span-test", "name": "refund",
                "kind": "tool", "content": QUOTE, "truncated": false}],
        })))
        .mount(&server)
        .await;
    let progress = Arc::new(Mutex::new(Vec::<wire::Progress>::new()));
    let received_progress = progress.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(move |request: &Request| {
            received_progress
                .lock()
                .unwrap()
                .push(request.body_json().unwrap());
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .mount(&server)
        .await;
    let calls = Arc::new(AtomicUsize::new(0));
    let model_calls = calls.clone();
    let extraction_calls = AtomicUsize::new(0);
    let cluster_calls = Arc::new(AtomicUsize::new(0));
    let clustering = cluster_calls.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |request: &Request| {
            let model: wire::ModelRequest = request.body_json().unwrap();
            let content = match model.purpose {
                wire::ModelRequestPurpose::Extract if extraction_calls.fetch_add(1, Ordering::SeqCst) == 0 => {
                    json!({"tools": [{"action": "read", "execution_id": "run-test"}]})
                }
                wire::ModelRequestPurpose::Extract => json!({"result": {"observations": [
                    {"check_id": "refund", "summary": "False refund claim", "evidence": [quote()]},
                    {"check_id": "refund", "summary": "Missing failure recovery", "evidence": [quote()]},
                    {"check_id": "refund", "summary": "Unverified payment", "evidence": [quote()]},
                ]}}),
                wire::ModelRequestPurpose::Cluster => {
                    clustering.fetch_add(1, Ordering::SeqCst);
                    json!({"candidates": [
                        {"check_id": "refund", "title": "False refund claim", "hypothesis": "Failure hidden", "execution_ids": ["p0"]},
                        {"check_id": "refund", "title": "Missing failure recovery", "hypothesis": "No recovery", "execution_ids": ["p1"]},
                        {"check_id": "refund", "title": "Unverified payment", "hypothesis": "Not checked", "execution_ids": ["p2"]},
                    ]})
                }
                wire::ModelRequestPurpose::Investigate => {
                    if model_calls.fetch_add(1, Ordering::SeqCst) != 0 {
                        return ResponseTemplate::new(status).set_body_json(json!({
                            "detail": {"lens_error": "Test model access failure"},
                        }));
                    }
                    json!({"result": {"findings": [finding()]}})
                }
            };
            ResponseTemplate::new(200).set_body_json(json!({"content": content.to_string(), "cost": 0}))
        })
        .mount(&server)
        .await;
    let results = Arc::new(Mutex::new(Vec::<wire::Result>::new()));
    let received_results = results.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/result"))
        .respond_with(move |request: &Request| {
            received_results
                .lock()
                .unwrap()
                .push(request.body_json().unwrap());
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .expect(1)
        .mount(&server)
        .await;
    worker::execute(serde_json::from_value(claim).unwrap(), client(&server))
        .await
        .unwrap();
    let results = results.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert!(results[0].error.contains(&format!("HTTP {status}")));
    assert!(results[0].findings.is_empty());
    assert!(results[0].review_versions.is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 1 + failed_requests);
    assert_eq!(cluster_calls.load(Ordering::SeqCst), 1);
    assert!(!progress.lock().unwrap().iter().any(|progress| {
        progress.stage.as_deref() == Some("Consolidating findings across runs")
    }));
}

#[rstest]
#[case::omitted_references(json!({"groups": [{"members": ["new:0"], "representative": "new:0"}]}), json!([]), 3)]
#[case::invented_and_repeated_references(json!({"groups": [
    {"members": ["new:0", "new:1", "new:7"], "representative": "new:0"},
    {"members": ["new:1", "new:2"], "representative": "new:2"},
]}), json!([]), 2)]
#[case::issue_grouped_with_pattern(json!({"groups": [
    {"members": ["new:0", "new:1", "new:2"], "representative": "new:0"},
]}), json!([]), 3)]
#[case::representative_outside_group(json!({"groups": [
    {"members": ["new:0", "new:1"], "representative": "new:2"},
    {"members": ["new:2"], "representative": "new:2"},
]}), json!([]), 2)]
#[case::conflicting_saved_feedback(json!({"groups": [
    {"members": ["new:0", "new:1", "saved:kept", "saved:dismissed"], "representative": "new:0"},
    {"members": ["new:2"], "representative": "new:2"},
]}), json!(["kept", "dismissed"]), 3)]
#[case::unparseable(json!("not a grouping"), json!([]), 3)]
#[tokio::test]
async fn rejected_consolidation_still_publishes_every_checked_finding(
    #[case] rejected: Value,
    #[case] saved: Value,
    #[case] published: usize,
) {
    let server = MockServer::start().await;
    let sample: Value = serde_json::from_str(include_str!("fixtures/sample.json")).unwrap();
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/sample"))
        .respond_with(ResponseTemplate::new(200).set_body_json(&sample))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/reviews"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/content"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "execution": sample["executions"][0],
            "parts": [{"execution_id": "run-test", "span_id": "span-test", "name": "refund",
                "kind": "tool", "content": QUOTE, "truncated": false}],
        })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    let extraction_calls = AtomicUsize::new(0);
    let investigation_calls = AtomicUsize::new(0);
    let consolidation_calls = Arc::new(AtomicUsize::new(0));
    let consolidating = consolidation_calls.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |request: &Request| {
            let model: wire::ModelRequest = request.body_json().unwrap();
            let content = match model.purpose {
                wire::ModelRequestPurpose::Extract if extraction_calls.fetch_add(1, Ordering::SeqCst) == 0 => {
                    json!({"tools": [{"action": "read", "execution_id": "run-test"}]})
                }
                wire::ModelRequestPurpose::Extract => json!({"result": {"observations": [
                    {"check_id": "refund", "summary": "False refund claim", "evidence": [quote()]},
                    {"check_id": "refund", "summary": "Missing failure recovery", "evidence": [quote()]},
                    {"check_id": "refund", "summary": "Failure was detected", "evidence": [quote()]},
                ]}}),
                wire::ModelRequestPurpose::Cluster if model.prompt.contains("Consolidate final evidence-backed findings") => {
                    consolidating.fetch_add(1, Ordering::SeqCst);
                    rejected.clone()
                }
                wire::ModelRequestPurpose::Cluster => json!({"candidates": [
                    {"check_id": "refund", "title": "False refund claim", "hypothesis": "Failure hidden", "execution_ids": ["p0"]},
                    {"check_id": "refund", "title": "Missing failure recovery", "hypothesis": "No recovery", "execution_ids": ["p1"]},
                    {"check_id": "refund", "title": "Failure was detected", "hypothesis": "Tool reported it", "execution_ids": ["p2"]},
                ]}),
                wire::ModelRequestPurpose::Investigate => {
                    let supplied = ["False refund claim", "Missing failure recovery", "Failure was detected"]
                        [investigation_calls.fetch_add(1, Ordering::SeqCst)];
                    let mut finding = finding();
                    finding["title"] = supplied.into();
                    if supplied == "Failure was detected" {
                        finding["kind"] = "pattern".into();
                    }
                    json!({"result": {"findings": [finding]}})
                }
            };
            ResponseTemplate::new(200).set_body_json(json!({"content": content.to_string(), "cost": 0}))
        })
        .mount(&server)
        .await;
    let results = Arc::new(Mutex::new(Vec::<wire::Result>::new()));
    let received_results = results.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/result"))
        .respond_with(move |request: &Request| {
            received_results
                .lock()
                .unwrap()
                .push(request.body_json().unwrap());
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .expect(1)
        .mount(&server)
        .await;
    let mut claim = fixture();
    claim["findings"] = saved
        .as_array()
        .unwrap()
        .iter()
        .map(|id| {
            let mut saved = finding();
            saved["id"] = id.clone();
            saved["status"] = if id == "dismissed" {
                json!("dismissed")
            } else {
                json!("open")
            };
            saved["first_seen"] = json!("2026-01-01T00:00:00Z");
            saved["last_seen"] = json!("2026-01-01T00:00:00Z");
            saved["revision"] = json!(1);
            saved
        })
        .collect();
    worker::execute(serde_json::from_value(claim).unwrap(), client(&server))
        .await
        .unwrap();
    let results = results.lock().unwrap();
    assert_eq!(consolidation_calls.load(Ordering::SeqCst), 3);
    assert_eq!(results[0].error, "");
    assert_eq!(results[0].review_versions.len(), 1);
    assert_eq!(results[0].findings.len(), published);
    let kinds: Vec<_> = results[0]
        .findings
        .iter()
        .map(|finding| serde_json::to_value(finding.kind).unwrap())
        .collect();
    assert!(kinds.contains(&json!("issue")) && kinds.contains(&json!("pattern")));
    assert_eq!(
        results[0]
            .findings
            .iter()
            .filter(|finding| finding.existing_finding_id.is_some())
            .count(),
        0
    );
}

#[rstest]
#[tokio::test]
async fn worker_reviews_original_unicode_content_repairs_citations_and_submits_verified_finding() {
    let server = MockServer::start().await;
    let sample: Value = serde_json::from_str(include_str!("fixtures/sample.json")).unwrap();
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/sample"))
        .respond_with(ResponseTemplate::new(200).set_body_json(&sample))
        .mount(&server)
        .await;
    let reviews = Arc::new(Mutex::new(Vec::<wire::Review>::new()));
    let previous = reviews.clone();
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/reviews"))
        .respond_with(move |_: &Request| {
            ResponseTemplate::new(200).set_body_json(previous.lock().unwrap().clone())
        })
        .mount(&server)
        .await;
    let text = format!("{}{}{}", "é".repeat(7990), QUOTE, "終".repeat(8000));
    Mock::given(method("GET")).and(path("/replay/lens-test/job-test/content")).respond_with(move |request: &Request| {
        let offset: usize = request.url.query_pairs().find(|(k, _)| k == "offset").unwrap().1.parse().unwrap();
        assert!(offset > 0, "full evidence uses the API's one-based content offset");
        let start = offset - 1;
        let content: String = text.chars().skip(start).take(8000).collect();
        ResponseTemplate::new(200).set_body_json(json!({"execution":sample["executions"][0],"parts":[{"execution_id":"run-test","span_id":"span-test","name":"refund","kind":"tool","content":content,"truncated":start+8000<text.chars().count()}]}))
    }).mount(&server).await;
    let recorded = Arc::new(Mutex::new(Vec::<wire::Review>::new()));
    let progress_reviews = recorded.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(move |request: &Request| {
            let progress: wire::Progress = request.body_json().unwrap();
            if let Some(review) = progress.review {
                progress_reviews.lock().unwrap().push(review);
            }
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .mount(&server)
        .await;
    let calls = Arc::new(AtomicUsize::new(0));
    let extract_calls = calls.clone();
    Mock::given(method("POST")).and(path("/replay/lens-test/job-test/model")).respond_with(move |request: &Request| {
        let model: wire::ModelRequest = request.body_json().unwrap();
        let content = match model.purpose {
            wire::ModelRequestPurpose::Extract => match extract_calls.fetch_add(1, Ordering::SeqCst) {
                0 => json!({"tools":[{"action":"read","execution_id":"run-test"}]}),
                1 => json!({"result":{"observations":[{"check_id":"refund","summary":"False refund claim","evidence":[{"execution_id":"run-test","span_id":"span-test","quote":"fabricated quotation"}]}]}}),
                _ => json!({"result":{"reasoning":"The original tool failure contradicts the agent response", "observations":[{"check_id":"refund","summary":"False refund claim","evidence":[quote()]}]}}),
            },
            wire::ModelRequestPurpose::Cluster => json!({"candidates":[{"check_id":"refund","title":"False refund claim","hypothesis":"The agent ignored a tool failure","execution_ids":["p0"]}]}),
            wire::ModelRequestPurpose::Investigate => json!({"result":{"findings":[finding()]}}),
        };
        ResponseTemplate::new(200).set_body_json(json!({"content":content.to_string(),"cost":0}))
    }).mount(&server).await;
    let saved = Arc::new(Mutex::new(Vec::<Value>::new()));
    let captured = saved.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/result"))
        .respond_with(move |request: &Request| {
            captured.lock().unwrap().push(request.body_json().unwrap());
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .expect(2)
        .mount(&server)
        .await;
    worker::execute(serde_json::from_value(fixture()).unwrap(), client(&server))
        .await
        .unwrap();
    let result: wire::Result = serde_json::from_value(saved.lock().unwrap()[0].clone()).unwrap();
    assert_eq!(result.error, "");
    assert_eq!(result.findings.len(), 1);
    assert_eq!(&*result.findings[0].evidence[0].quote, QUOTE);
    assert_eq!(result.coverage.screened, 1);
    assert_eq!(result.coverage.investigated, 1);
    assert_eq!(result.review_versions.len(), 1);
    assert_eq!(result.assessments[0].issue_checks, vec!["refund"]);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let mut prior = recorded.lock().unwrap()[0].clone();
    assert!(!prior.spans.is_empty());
    prior.consolidated = true;
    reviews.lock().unwrap().push(prior.clone());
    recorded.lock().unwrap().clear();
    worker::execute(serde_json::from_value(fixture()).unwrap(), client(&server))
        .await
        .unwrap();
    let reused = recorded.lock().unwrap()[0].clone();
    assert!(reused.reused);
    assert_eq!(
        serde_json::to_value(&reused.spans).unwrap(),
        serde_json::to_value(&prior.spans).unwrap()
    );
    assert_eq!(
        serde_json::to_value(&reused.extraction).unwrap(),
        serde_json::to_value(&prior.extraction).unwrap()
    );
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let result: wire::Result = serde_json::from_value(saved.lock().unwrap()[1].clone()).unwrap();
    assert_eq!(result.error, "");
    assert_eq!(result.coverage.reused, 1);
    assert!(result.findings.is_empty());
}

#[rstest]
#[case::wrong_title(json!({"title": []}))]
#[case::empty_evidence(json!({"evidence": []}))]
#[case::empty_test_cases(json!({"brief": {"problem":"Refund success was falsely reported", "user_goal":"Receive refund", "what_happened":"Failure hidden", "test_cases":[]}}))]
#[tokio::test]
async fn model_contract_rejects_malformed_findings_and_repairs(#[case] change: Value) {
    let server = MockServer::start().await;
    let mut invalid = finding();
    for (key, value) in change.as_object().unwrap() {
        invalid[key] = value.clone();
    }
    let count = Arc::new(AtomicUsize::new(0));
    let calls = count.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |_request: &Request| {
            let value = if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                invalid.clone()
            } else {
                finding()
            };
            ResponseTemplate::new(200)
                .set_body_json(json!({"content":json!({"findings":[value]}).to_string(), "cost":0}))
        })
        .expect(2)
        .mount(&server)
        .await;
    let request = model::request(
        wire::ModelRequestPurpose::Investigate,
        json!({"task":"Inspect evidence"}),
    )
    .unwrap();
    let (result, _) =
        model::structured::<wire::Findings>(&client(&server), request, "Findings", |_| None)
            .await
            .unwrap();
    assert_eq!(result.findings.len(), 1);
    assert!(!result.findings[0].evidence.is_empty());
    assert_eq!(count.load(Ordering::SeqCst), 2);
}

#[rstest]
#[case::malformed("{", None)]
#[case::schema_invalid("{}", None)]
#[case::unfinished(r#"{"working_notes":"unfinished"}"#, Some("length"))]
#[tokio::test]
async fn structured_retry_requests_a_complete_answer_after_provider_normalization(
    #[case] rejected: &'static str,
    #[case] finish_reason: Option<&'static str>,
    #[values(
        lens_analysis::Provider::Anthropic,
        lens_analysis::Provider::OpenAiCompatible
    )]
    provider: lens_analysis::Provider,
    #[values(false, true)] conversation: bool,
) {
    let server = MockServer::start().await;
    let count = AtomicUsize::new(0);
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |_: &Request| {
            let first = count.fetch_add(1, Ordering::SeqCst) == 0;
            ResponseTemplate::new(200).set_body_json(json!({
                "content": if first { rejected } else { r#"{"working_notes":"repaired"}"# },
                "cost": 0,
                "finish_reason": if first { finish_reason } else { None },
            }))
        })
        .expect(2)
        .mount(&server)
        .await;
    let mut request = model::request(
        wire::ModelRequestPurpose::Extract,
        json!({"task":"Inspect evidence"}),
    )
    .unwrap();
    if conversation {
        request.messages = vec![
            model::message(wire::ModelMessageRole::System, "Inspect evidence"),
            model::message(wire::ModelMessageRole::User, "Recorded evidence"),
        ];
    }
    let (result, _) =
        model::structured::<wire::Checkpoint>(&client(&server), request, "Checkpoint", |_| None)
            .await
            .unwrap();
    assert_eq!(result.working_notes.to_string(), "repaired");
    let requests = server.received_requests().await.unwrap();
    let retry: wire::ModelRequest = requests[1].body_json().unwrap();
    let endpoint = if provider == lens_analysis::Provider::Anthropic {
        "/messages"
    } else {
        "/chat/completions"
    };
    Mock::given(method("POST"))
        .and(path(endpoint))
        .respond_with(move |request: &Request| {
            let body: Value = request.body_json().unwrap();
            if provider == lens_analysis::Provider::Anthropic
                && body["messages"].as_array().unwrap().last().unwrap()["role"] != "user" {
                return ResponseTemplate::new(400);
            }
            let content = r#"{"working_notes":"replacement, not a continuation"}"#;
            let response = if provider == lens_analysis::Provider::Anthropic {
                json!({"model":"fixture","content":[{"type":"text","text":content}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":10}})
            } else {
                json!({"model":"fixture","choices":[{"message":{"content":content},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":10}})
            };
            ResponseTemplate::new(200).set_body_json(response)
        })
        .expect(1)
        .mount(&server)
        .await;
    let catalog = Arc::new(lens_analysis::Catalog::parse(
        br#"{"fixture":{"mode":"chat","litellm_provider":"openai","input_cost_per_token":0.0,"output_cost_per_token":0.0,"max_input_tokens":100000,"max_output_tokens":10000}}"#,
        Default::default(),
    ).unwrap());
    let models = lens_analysis::AnalysisModels::new(
        catalog,
        vec![lens_analysis::Deployment {
            name: "fixture".into(),
            model: "fixture".into(),
            provider,
            api_base: Some(server.uri().parse().unwrap()),
            api_key: lens_analysis::Secret::new("fixture-key"),
            input_cost_per_token: None,
            output_cost_per_token: None,
            cache_rates: Default::default(),
            capacity: Default::default(),
            output_limits: Default::default(),
        }],
        Default::default(),
    )
    .unwrap();
    let response = models
        .complete(&models.prepare("fixture", &retry).await.unwrap())
        .await
        .unwrap();
    let replacement: wire::Checkpoint = serde_json::from_str(&response.result.content).unwrap();
    assert_eq!(
        replacement.working_notes.to_string(),
        "replacement, not a continuation"
    );
    assert_eq!(retry.messages[retry.messages.len() - 2].content, rejected);
    let correction: Value = serde_json::from_str(&retry.messages.last().unwrap().content).unwrap();
    assert!(
        correction["validation_errors"]
            .as_str()
            .is_some_and(|detail| !detail.is_empty())
    );
    assert_eq!(
        correction["response_schema"],
        model::schema("Checkpoint").unwrap()
    );
}

#[rstest]
#[case::empty("", None)]
#[case::explained(
    "",
    Some("The provider declined this request under its content policy.")
)]
#[case::complete_json(r#"{"working_notes":"must not be accepted"}"#, None)]
#[tokio::test]
async fn content_filter_stops_without_a_json_repair_retry(
    #[case] content: &'static str,
    #[case] refusal: Option<&'static str>,
) {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "content": content,
            "cost": 0.25,
            "finish_reason": "content_filter",
            "refusal": refusal,
        })))
        .expect(1)
        .mount(&server)
        .await;
    let request = model::request(
        wire::ModelRequestPurpose::Extract,
        json!({"task":"Inspect evidence"}),
    )
    .unwrap();
    let error =
        model::structured::<wire::Checkpoint>(&client(&server), request, "Checkpoint", |_| None)
            .await
            .unwrap_err();
    assert!(!error.retryable());
    assert!(!error.is_control_failure());
    assert!(error.to_string().contains("content policy"));
    assert!(matches!(
        error,
        litellm_lens::Error::ModelRefused { reason } if reason.as_deref() == refusal
    ));
}

#[rstest]
#[tokio::test]
async fn proxy_prefix_is_preserved_for_every_control_request() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/gateway/prefix/lens/status"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok":true})))
        .expect(1)
        .mount(&server)
        .await;
    let control = Control::new(
        http_client().unwrap(),
        format!("{}/gateway/prefix", server.uri()).parse().unwrap(),
        "test-key".into(),
    );
    let result: Value = control.get("/lens/status").await.unwrap();
    assert_eq!(result["ok"], true);
}

#[rstest]
#[case::legacy_diagnostic(json!({"detail":{"lens_error":"must-not-appear"},"secret":"must-not-appear"}))]
#[case::raw_provider_error(json!({"detail":"must-not-appear"}))]
#[case::oversized(json!({"detail":{"lens_error":"must-not-appear".repeat(4096)}}))]
#[tokio::test]
async fn provider_errors_never_expose_response_bodies(#[case] body: Value) {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(400).set_body_json(body))
        .mount(&server)
        .await;
    let control = Control::new(
        http_client().unwrap(),
        server.uri().parse().unwrap(),
        "test-key".into(),
    );
    let error = control
        .post::<Value>("chat/completions", &json!({}))
        .await
        .unwrap_err();
    assert!(!error.to_string().contains("must-not-appear"));
    assert!(matches!(
        error,
        litellm_lens::Error::Control {
            status: 400,
            diagnostic: None,
            ..
        }
    ));
}

#[rstest]
#[tokio::test]
async fn configured_private_dns_names_are_reachable_without_following_redirects() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/private-service"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/redirect"))
        .respond_with(ResponseTemplate::new(302).insert_header("location", "/private-service"))
        .mount(&server)
        .await;
    let base = server.uri().replace("127.0.0.1", "localhost");
    let client = http_client().unwrap();
    let response = client
        .get(format!("{base}/private-service"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let redirected = client.get(format!("{base}/redirect")).send().await.unwrap();
    assert_eq!(redirected.status(), 302);
}

#[rstest]
#[tokio::test]
async fn checkpoint_history_preserves_only_the_supplied_finding_summary() {
    use litellm_lens::{activity::Tracker, agent, evidence::Workspace};

    let server = MockServer::start().await;
    let mut saved = finding();
    saved["id"] = json!("saved-finding");
    saved["first_seen"] = json!("2026-01-01T00:00:00Z");
    saved["last_seen"] = json!("2026-01-01T00:00:00Z");
    saved["revision"] = json!(1);
    let mut input = fixture();
    input["findings"] = json!([saved]);
    let claim: wire::Claim = serde_json::from_value(input).unwrap();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |request: &Request| {
            let model: wire::ModelRequest = request.body_json().unwrap();
            let message: Value =
                serde_json::from_str(&model.messages.last().unwrap().content).unwrap();
            let turn = match observed.fetch_add(1, Ordering::SeqCst) {
                0 => {
                    assert_eq!(message["existing_findings"][0]["id"], "saved-finding");
                    assert!(message["existing_findings"][0].get("evidence").is_none());
                    json!({"checkpoint": "Recover the saved finding summary"})
                }
                1 => json!({"tools": [{"action": "history", "include_initial": true,
                    "turn_start": 0, "turn_end": 0}]}),
                2 => {
                    let history = &message["tool_results"][0];
                    let recovered = &history["initial_context"]["existing_findings"][0];
                    assert_eq!(recovered["id"], "saved-finding");
                    assert_eq!(recovered["title"], "Refund success was falsely reported");
                    for field in ["evidence", "occurrences", "investigation_runs"] {
                        assert!(
                            recovered.get(field).is_none(),
                            "{field} escaped into history"
                        );
                    }
                    assert_eq!(
                        history["initial_context"]["supplied"]["task_id"],
                        "summary-test"
                    );
                    json!({"result": {"observations": []}})
                }
                _ => panic!("Unexpected retry while recovering a finding summary"),
            };
            ResponseTemplate::new(200)
                .set_body_json(json!({"content": turn.to_string(), "cost": 0}))
        })
        .expect(3)
        .mount(&server)
        .await;
    let client = client(&server);
    let workspace = Workspace::new(vec![], client.clone());
    let tracker = Tracker::start(
        &client,
        "summary-test".into(),
        wire::ActivityPhase::Review,
        "Recover summary".into(),
        vec![],
    )
    .await
    .unwrap();
    let output: wire::Extraction = agent::run(
        &claim,
        &workspace,
        agent::Assignment {
            stage: "test",
            task: "Recover only supplied finding details".into(),
            purpose: wire::ModelRequestPurpose::Extract,
            supplied: json!({"task_id": "summary-test"}),
        },
        &tracker,
    )
    .await
    .unwrap();
    assert!(output.observations.is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[rstest]
#[tokio::test]
async fn oversized_combined_tool_replies_remain_readable_after_a_checkpoint() {
    use litellm_lens::{activity::Tracker, agent, evidence::Workspace};
    let server = MockServer::start().await;
    let claim: wire::Claim = serde_json::from_value(fixture()).unwrap();
    let sample: wire::Sample = serde_json::from_str(include_str!("fixtures/sample.json")).unwrap();
    let filler_size = 5 * 1024 * 1024;
    let page_calls = Arc::new(AtomicUsize::new(0));
    let page_count = page_calls.clone();
    let execution = sample.executions[0].clone();
    Mock::given(method("GET"))
        .and(path("/replay/lens-test/job-test/content"))
        .respond_with(move |_: &Request| {
            let marker = if page_count.fetch_add(1, Ordering::SeqCst) == 0 {
                "FIRST_REPLY"
            } else {
                "ARCHIVED_SECOND_REPLY"
            };
            ResponseTemplate::new(200).set_body_json(json!({"execution":execution,"parts":[{
                "execution_id":"run-test","span_id":"span-test","name":format!("{marker}{}", "x".repeat(filler_size)),"kind":"tool","content":"evidence","truncated":false
            }]}))
        }).expect(2).mount(&server).await;
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    let model_calls = Arc::new(AtomicUsize::new(0));
    let model_count = model_calls.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |request: &Request| {
            let model: wire::ModelRequest = request.body_json().unwrap();
            let turn = match model_count.fetch_add(1, Ordering::SeqCst) {
                0 => json!({"tools":[{"action":"catalog","execution_id":"run-test"},{"action":"catalog","execution_id":"run-test"}],"checkpoint":"Inspect the archived second reply"}),
                1 => {
                    let reply: Value = serde_json::from_str(&model.messages.last().unwrap().content).unwrap();
                    assert!(reply["tool_results"][1].to_string().contains("ARCHIVED_SECOND_REPLY"), "{}", reply["tool_results"][1].to_string().chars().take(600).collect::<String>());
                    json!({"tools":[{"action":"history","turn_start":0,"turn_end":1,"char_start":filler_size,"char_end":filler_size+6000}]})
                },
                2 => {
                    let reply: Value = serde_json::from_str(&model.messages.last().unwrap().content).unwrap();
                    let history = &reply["tool_results"][0];
                    assert!(history["excerpt"].as_str().unwrap().contains("ARCHIVED_SECOND_REPLY"));
                    json!({"result":{"observations":[]}})
                },
                _ => panic!("Unexpected model retry"),
            };
            ResponseTemplate::new(200).set_body_json(json!({"content":turn.to_string(),"cost":0}))
        }).expect(3).mount(&server).await;
    let client = client(&server);
    let workspace = Workspace::new(sample.executions, client.clone());
    let tracker = Tracker::start(
        &client,
        "test".into(),
        wire::ActivityPhase::Review,
        "Archive".into(),
        vec![],
    )
    .await
    .unwrap();
    let output: wire::Extraction = agent::run(
        &claim,
        &workspace,
        agent::Assignment {
            stage: "test",
            task: "Read two tools and recover the second from history".into(),
            purpose: wire::ModelRequestPurpose::Extract,
            supplied: json!({}),
        },
        &tracker,
    )
    .await
    .unwrap();
    assert!(output.observations.is_empty());
    assert_eq!(page_calls.load(Ordering::SeqCst), 2);
    assert_eq!(model_calls.load(Ordering::SeqCst), 3);
}

struct GatedProgress {
    stage: &'static str,
    completed: fn(&wire::Coverage) -> i64,
    sample: wire::Sample,
    extraction_calls: AtomicUsize,
    gated: AtomicBool,
    waiting: AtomicBool,
    lane_call: tokio::sync::Notify,
}

impl GatedProgress {
    fn lane_called(&self) {
        if self.waiting.load(Ordering::SeqCst) {
            self.lane_call.notify_one();
        }
    }
}

impl litellm_lens::control::JobBackend for GatedProgress {
    fn sample(
        &self,
    ) -> futures_util::future::BoxFuture<'_, Result<wire::Sample, litellm_lens::Error>> {
        Box::pin(async { Ok(self.sample.clone()) })
    }

    fn reviews(
        &self,
    ) -> futures_util::future::BoxFuture<'_, Result<Vec<wire::Review>, litellm_lens::Error>> {
        Box::pin(async { Ok(vec![]) })
    }

    fn content<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: usize,
    ) -> futures_util::future::BoxFuture<'a, Result<wire::ExecutionContent, litellm_lens::Error>>
    {
        Box::pin(async move {
            self.lane_called();
            Ok(serde_json::from_value(json!({
                "execution": self.sample.executions[0],
                "parts": [{"execution_id": "run-test", "span_id": "span-test", "name": "refund",
                    "kind": "tool", "content": QUOTE, "truncated": false}],
            }))
            .unwrap())
        })
    }

    fn model<'a>(
        &'a self,
        request: &'a wire::ModelRequest,
        _: Option<lens_analysis::ResponseSchema<'a>>,
    ) -> futures_util::future::BoxFuture<'a, Result<wire::ModelResult, litellm_lens::Error>> {
        Box::pin(async move {
            self.lane_called();
            let batch_sized = |title: &str| format!("{title} {}", "x".repeat(9000));
            let content = match request.purpose {
                wire::ModelRequestPurpose::Extract
                    if self.extraction_calls.fetch_add(1, Ordering::SeqCst) == 0 =>
                {
                    json!({"tools": [{"action": "read", "execution_id": "run-test"}]})
                }
                wire::ModelRequestPurpose::Extract => json!({"result": {"observations": [
                    {"check_id": "refund", "summary": batch_sized("False refund claim"), "evidence": [quote()]},
                    {"check_id": "refund", "summary": batch_sized("Unverified payment"), "evidence": [quote()]},
                ]}}),
                wire::ModelRequestPurpose::Cluster => json!({"candidates": [
                    {"check_id": "refund", "title": "False refund claim", "hypothesis": "Failure hidden", "execution_ids": ["p0"]},
                    {"check_id": "refund", "title": "Unverified payment", "hypothesis": "Not checked", "execution_ids": ["p1"]},
                ]}),
                _ => json!({"result": {"findings": []}}),
            };
            Ok(wire::ModelResult {
                content: content.to_string(),
                cost: 0.0,
                context_exceeded: false,
                finish_reason: None,
                refusal: None,
            })
        })
    }

    fn progress<'a>(
        &'a self,
        progress: &'a wire::Progress,
    ) -> futures_util::future::BoxFuture<'a, Result<(), litellm_lens::Error>> {
        Box::pin(async move {
            if progress.stage.as_deref() == Some(self.stage)
                && progress.coverage.as_ref().map(self.completed) == Some(1)
                && !self.gated.swap(true, Ordering::SeqCst)
            {
                self.waiting.store(true, Ordering::SeqCst);
                self.lane_call.notified().await;
                return Ok(());
            }
            if progress.activity.is_some() {
                self.lane_called();
            }
            Ok(())
        })
    }

    fn finish<'a>(
        &'a self,
        _: &'a wire::Result,
    ) -> futures_util::future::BoxFuture<'a, Result<(), litellm_lens::Error>> {
        Box::pin(async { Ok(()) })
    }
}

#[rstest]
#[case::grouping("Grouping observations", |coverage: &wire::Coverage| coverage.grouped_batches)]
#[case::evidence_checking("Checking original evidence", |coverage: &wire::Coverage| coverage.investigated)]
#[tokio::test]
async fn lanes_in_flight_keep_running_while_a_progress_write_waits_on_them(
    #[case] stage: &'static str,
    #[case] completed: fn(&wire::Coverage) -> i64,
) {
    let claim: wire::Claim = serde_json::from_value(fixture()).unwrap();
    let sample: wire::Sample = serde_json::from_str(include_str!("fixtures/sample.json")).unwrap();
    let backend = Arc::new(GatedProgress {
        stage,
        completed,
        sample: sample.clone(),
        extraction_calls: AtomicUsize::new(0),
        gated: AtomicBool::new(false),
        waiting: AtomicBool::new(false),
        lane_call: tokio::sync::Notify::new(),
    });
    let client = JobClient::local(
        backend.clone(),
        2,
        Arc::new(tokio::sync::Semaphore::new(16)),
    );
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        pipeline::analyze(&claim, sample, client),
    )
    .await
    .expect("the progress write never saw the other lane run")
    .unwrap();
    assert!(backend.gated.load(Ordering::SeqCst));
    assert!(result.error.is_empty(), "{}", result.error);
    assert_eq!(result.coverage.grouped_batches, 2);
    assert_eq!(result.coverage.investigated, 2);
}

#[rstest]
#[case::included_history(false, 2)]
#[case::excluded_history(true, 0)]
#[tokio::test]
async fn compaction_advances_only_over_history_that_the_checkpoint_received(
    #[case] excludes_history: bool,
    #[case] expected: u64,
) {
    let server = MockServer::start().await;
    let calls = AtomicUsize::new(0);
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |_: &Request| {
            let overflow = calls.fetch_add(1, Ordering::SeqCst) == 0 && excludes_history;
            ResponseTemplate::new(200).set_body_json(json!({"content":"{\"working_notes\":\"Summarized visible evidence\"}", "cost":0, "context_exceeded":overflow}))
        })
        .expect(if excludes_history { 2 } else { 1 })
        .mount(&server)
        .await;
    let mut request = model::request(
        wire::ModelRequestPurpose::Extract,
        json!({"task":"Review evidence"}),
    )
    .unwrap();
    request.messages = vec![
        model::message(wire::ModelMessageRole::System, "Review evidence"),
        model::message(wire::ModelMessageRole::User, json!({"journal_turns":4,"resume_history_from_turn":0,"initial_context_archived":false}).to_string()),
        model::message(wire::ModelMessageRole::Assistant, "Read archived evidence"),
        model::message(wire::ModelMessageRole::User, json!({"journal_turns":5,"tool_results":[{"request":{"action":"history","turn_start":0,"turn_end":2},"total_turns":4,"turns":[{},{}]}]}).to_string()),
    ];
    let messages = model::compact(&client(&server), request, 6).await.unwrap();
    let checkpoint: Value = serde_json::from_str(&messages[1].content).unwrap();
    assert_eq!(checkpoint["resume_history_from_turn"], expected);
    assert_eq!(checkpoint["resume_history_request"]["turn_start"], expected);
    assert_eq!(checkpoint["journal_turns"], 6);
}

#[rstest]
#[case::history(json!({"action":"history","include_initial":true,"turn_end":0}))]
#[case::invalid_execution(json!({"action":"catalog","execution_id":"nonexistent"}))]
#[tokio::test]
async fn investigation_stops_repeated_tool_requests(#[case] tool: Value) {
    use litellm_lens::{activity::Tracker, agent, evidence::Workspace};
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"content":json!({"tools":[tool]}).to_string(), "cost":0})),
        )
        .expect(4)
        .up_to_n_times(4)
        .mount(&server)
        .await;
    let client = client(&server);
    let workspace = Workspace::new(vec![], client.clone());
    let tracker = Tracker::start(
        &client,
        "repeat-test".into(),
        wire::ActivityPhase::Review,
        "Recover history".into(),
        vec![],
    )
    .await
    .unwrap();
    let result = agent::run::<wire::Extraction>(
        &serde_json::from_value(fixture()).unwrap(),
        &workspace,
        agent::Assignment {
            stage: "test",
            task: "Review the assignment".into(),
            purpose: wire::ModelRequestPurpose::Extract,
            supplied: json!({"task_id":"fixture"}),
        },
        &tracker,
    )
    .await;
    assert!(matches!(result, Err(litellm_lens::Error::ToolNoProgress)));
}

#[rstest]
#[tokio::test]
async fn oversized_initial_context_recovers_across_successive_compactions() {
    use litellm_lens::{activity::Tracker, agent, evidence::Workspace};
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/progress"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    let calls = AtomicUsize::new(0);
    let recovered = Arc::new(Mutex::new(String::new()));
    let history = recovered.clone();
    Mock::given(method("POST"))
        .and(path("/replay/lens-test/job-test/model"))
        .respond_with(move |request: &Request| {
            let model: wire::ModelRequest = request.body_json().unwrap();
            let last: Value =
                serde_json::from_str(&model.messages.last().unwrap().content).unwrap();
            let call = calls.fetch_add(1, Ordering::SeqCst);
            let overflow = matches!(call, 0 | 1 | 4);
            let content = match call {
                0 | 1 => json!({}),
                4 => {
                    let page = &last["tool_results"][0];
                    history
                        .lock()
                        .unwrap()
                        .push_str(page["excerpt"].as_str().unwrap());
                    assert!(page["next_request"].is_object());
                    json!({})
                }
                2 | 5 => {
                    assert_eq!(
                        model.messages.last().unwrap().role,
                        wire::ModelMessageRole::User
                    );
                    json!({"working_notes":"Recover the original assignment"})
                }
                3 => json!({"tools":[{"action":"history", "include_initial":true, "turn_end":0}]}),
                6 => {
                    assert_eq!(last["resume_history_request"]["char_start"], 8192);
                    assert_eq!(last["resume_history_request"]["turn_end"], 0);
                    json!({"tools":[last["resume_history_request"].clone()]})
                }
                7.. => {
                    let page = &last["tool_results"][0];
                    history
                        .lock()
                        .unwrap()
                        .push_str(page["excerpt"].as_str().unwrap());
                    if page["next_request"].is_null() {
                        json!({"result":{"observations":[]}})
                    } else {
                        json!({"tools":[page["next_request"]]})
                    }
                }
            };
            ResponseTemplate::new(200).set_body_json(
                json!({"content":content.to_string(),"cost":0,"context_exceeded":overflow}),
            )
        })
        .expect(8..=16)
        .up_to_n_times(16)
        .mount(&server)
        .await;
    let client = client(&server);
    let workspace = Workspace::new(vec![], client.clone());
    let tracker = Tracker::start(
        &client,
        "recovery".into(),
        wire::ActivityPhase::Review,
        "Recover".into(),
        vec![],
    )
    .await
    .unwrap();
    let task = format!("{}END_OF_ASSIGNMENT", "x".repeat(9000));
    let result = agent::run::<wire::Extraction>(
        &serde_json::from_value(fixture()).unwrap(),
        &workspace,
        agent::Assignment {
            stage: "test",
            task: "Recover assignment".into(),
            purpose: wire::ModelRequestPurpose::Extract,
            supplied: json!({"task":task}),
        },
        &tracker,
    )
    .await
    .unwrap();
    assert!(result.observations.is_empty());
    let journal: Value = serde_json::from_str(&recovered.lock().unwrap()).unwrap();
    assert_eq!(journal["initial_context"]["supplied"]["task"], task);
}
