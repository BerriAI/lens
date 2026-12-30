use std::{sync::Arc, time::Duration};

#[path = "sessions/support.rs"]
pub mod support;

use chrono::Utc;
use lens_contract::{datasets::Dataset, eval::RunStatus};
use lens_datasets::DatasetRepository;
use lens_server::endpoints::{EndpointPolicy, Endpoints};
use litellm_storage_clickhouse::{
    datasets::Datasets,
    evals::EvalStore,
    state::Change,
    workspace::{Mode, POLICY, Policy},
};
use rstest::rstest;
use serde_json::{Value, json};
use support::{ADMIN, Database, database};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{body_json, header_exists, method, path},
};

#[rstest]
#[case::completes(false, None)]
#[case::cancel_in_flight(true, None)]
#[case::completes_in_company_workspace(false, Some(Mode::Company))]
#[case::completes_in_unconfigured_workspace(false, Some(Mode::Unconfigured))]
#[tokio::test]
async fn registered_endpoint_runs_pinned_cases_after_restart(
    #[future(awt)] database: Database,
    #[case] cancel: bool,
    #[case] workspace: Option<Mode>,
) {
    if let Some(mode) = workspace {
        let previous = database.store.read(POLICY).await.unwrap();
        let value = json!(Policy {
            mode,
            company_since_ms: 0,
        });
        database
            .store
            .commit(vec![Change { previous, value }])
            .await
            .unwrap();
    }
    let agent = MockServer::start().await;
    let url = format!("{}/reply/", agent.uri());
    let policy = EndpointPolicy::parse(&json!([{"url":url}]).to_string()).unwrap();
    let started = Arc::new(tokio::sync::Notify::new());
    for (input, output) in [
        ("ping", "ready"),
        ("check again", "available"),
        ("refund?", "issued"),
    ] {
        let started = started.clone();
        Mock::given(method("POST"))
            .and(path("/reply/"))
            .and(header_exists("idempotency-key"))
            .and(body_json(json!({"ticket":{"question":input}})))
            .respond_with(move |_: &wiremock::Request| {
                let response =
                    ResponseTemplate::new(200).set_body_json(json!({"response":{"text":output}}));
                if cancel && input == "refund?" {
                    started.notify_one();
                    response.set_delay(Duration::from_secs(20))
                } else {
                    response
                }
            })
            .expect(1)
            .mount(&agent)
            .await;
    }
    let store = EvalStore::new(database.store.clone());
    let runner = Endpoints::new(store.clone(), policy.clone());
    let server = database
        .serve_router(false, |auth| {
            runner.router(auth, "http://lens.test".into(), |_| true)
        })
        .await;
    let api = server.url.join("/lens/agent-endpoints").unwrap();
    let post = |url: reqwest::Url, key: &str, value: &Value| {
        server
            .client
            .post(url)
            .bearer_auth(ADMIN)
            .header("X-Lens-Contract", "2")
            .header("Idempotency-Key", key)
            .json(value)
            .send()
    };
    let registration = json!({"url":url,"name":"Support QA","sample_input":"ping","mapping":{"input_pointer":"/ticket/question","output_pointer":"/response/text","include_request_id":false}});
    let key = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        server
            .client
            .get(api.clone())
            .header("X-Lens-Contract", "2")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        server
            .client
            .get(api.clone())
            .bearer_auth(ADMIN)
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(
        post(api.clone(), &key, &json!({"url":agent.uri()}))
            .await
            .unwrap()
            .status(),
        422
    );
    let failed = post(api.clone(), &key, &json!({"url":url})).await.unwrap();
    assert_eq!(failed.status(), 422);
    let reg: Value = post(api.clone(), &key, &registration)
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reg["sample_output"], "ready");
    let rename = json!({"url":url,"sample_input":"check again","name":"Current support"});
    let updated: Value = post(api.clone(), &uuid::Uuid::new_v4().to_string(), &rename)
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated["sample_output"], "available");
    assert_eq!(
        post(api.clone(), &key, &registration)
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        reg
    );
    let ds = |revision: i64, question: &str| {
        serde_json::from_value::<Dataset>(json!({
      "id":"tickets","name":"Refund cases","agent_name":"","team_id":"","created_by":"admin","created_at":Utc::now(),"revision":revision,
      "cases":[{"id":"case1","messages":[{"role":"user","content":question}],"expected":"issued","source":{}}]
    })).unwrap()
    };
    let catalog = Datasets(database.store.clone());
    for row in [ds(1, "refund?"), ds(2, "new question")] {
        catalog.insert(&row, Utc::now()).await.unwrap();
    }
    let list = server
        .client
        .get(api.clone())
        .bearer_auth(ADMIN)
        .header("X-Lens-Contract", "2")
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(list["endpoints"][0]["name"], "Current support");
    assert_eq!(list["datasets"][0]["revision"], 2);
    let run_url = server
        .url
        .join(&format!(
            "/lens/agent-endpoints/{}/test-runs",
            reg["id"].as_str().unwrap()
        ))
        .unwrap();
    let run_key = uuid::Uuid::new_v4().to_string();
    let selection = json!({"dataset_id":"tickets","revision":1});
    let run = post(run_url.clone(), &run_key, &selection)
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        post(run_url.clone(), &run_key, &selection)
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        run
    );
    assert_eq!(
        post(
            run_url,
            &run_key,
            &json!({"dataset_id":"tickets","revision":2})
        )
        .await
        .unwrap()
        .status(),
        422
    );
    let name = run["eval"].as_str().unwrap();
    let targets = server
        .client
        .get(
            server
                .url
                .join(&format!("/lens/evals/{name}/endpoints"))
                .unwrap(),
        )
        .bearer_auth(ADMIN)
        .header("X-Lens-Contract", "2")
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(targets[0]["id"], reg["id"]);
    drop(server);
    let restarted = Endpoints::new(store.clone(), policy);
    let id = run["run_id"].as_str().unwrap();
    if cancel {
        let dispatch = restarted.dispatch_pending();
        let cancel = async {
            started.notified().await;
            store.cancel("", id, Utc::now()).await.unwrap();
            Ok(())
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::try_join!(dispatch, cancel)
        })
        .await
        .unwrap()
        .unwrap();
        restarted.dispatch_pending().await.unwrap();
        let stored = store.get("", id).await.unwrap();
        assert_eq!(stored.run.status, RunStatus::Cancelled);
        assert!(stored.trials.is_empty());
        let job = store
            .state()
            .read(&format!("eval-endpoint-job/{id}"))
            .await
            .unwrap();
        assert!(job.value.is_null());
        return;
    }
    tokio::try_join!(restarted.dispatch_pending(), restarted.dispatch_pending()).unwrap();
    restarted.dispatch_pending().await.unwrap();
    let stored = store.get("", id).await.unwrap();
    assert_eq!(stored.run.status, RunStatus::Scoring);
    assert_eq!(stored.request.revision, 1);
    assert_eq!(stored.trials.len(), 1);
    assert_eq!(stored.trials[0].result.output.as_deref(), Some("issued"));
}
