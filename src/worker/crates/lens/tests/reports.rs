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
    assert_eq!(report["question"], "Where can I save money?");
}
