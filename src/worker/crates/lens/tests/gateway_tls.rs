mod gateway_tls {
    pub mod support;
}

use std::{
    collections::BTreeMap,
    io::Read,
    path::PathBuf,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    routing::{get, post},
};
use gateway_tls::support::Authority;
use lens_contract::worker::{ModelRequest, ModelRequestPurpose};
use lens_server::models::ModelCatalog;
use lens_signals::{DecisionRequest, Question, SignalState};
use litellm_http::HttpSettings;
use litellm_lens::gateway::{GatewayConfig, Models};
use rstest::{fixture, rstest};
use serde_json::json;

const UNREACHABLE: &str =
    "Cannot reach the LiteLLM gateway. Check the URL and network connection, then refresh.";

#[fixture]
fn authority() -> Authority {
    Authority::new()
}

fn gateway() -> Router {
    Router::new()
        .route(
            "/model_group/info",
            get(|| async {
                Json(json!({"data":[
                    {"model_group":"team/system-one","mode":"evaluation"},
                    {"model_group":"team/analysis","mode":"chat","input_cost_per_token":0.000001,"output_cost_per_token":0.000002,"max_input_tokens":128000.0,"max_output_tokens":128000.0}
                ]}))
            }),
        )
        .route(
            "/v1/decisions",
            post(|| async {
                Json(json!({"answers":[{"type":"predicate","name":"quality","probability":0.9}]}))
            }),
        )
        .route(
            "/v1/chat/completions",
            post(|| async {
                Json(json!({"id":"completion","object":"chat.completion","created":1,"model":"team/analysis","choices":[{"index":0,"message":{"role":"assistant","content":"Result"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}))
            }),
        )
}

fn trusting(bundle: PathBuf) -> HttpSettings {
    HttpSettings {
        ssl_cert_file: Some(bundle),
        ..HttpSettings::default()
    }
}

fn models(base: &str, http: HttpSettings) -> Models {
    Models::with_http(
        vec![],
        vec![],
        None,
        Some(GatewayConfig::new(base, "fixture-only".into()).unwrap()),
        http,
    )
    .unwrap()
}

#[rstest]
#[tokio::test]
async fn a_gateway_signed_by_the_bundled_authority_serves_discovery_and_inference(
    authority: Authority,
) {
    let base = authority.serve(gateway()).await;
    let models = models(&base, trusting(authority.bundle()));

    let status = models.refresh().await;

    assert!(status.connected, "{:?}", status.error);
    assert_eq!(status.analysis_models, 1);
    assert_eq!(status.evaluation_models, 1);
    let decision = DecisionRequest {
        model: "team/system-one".into(),
        state: SignalState {
            task: "classify",
            steps: vec![],
        },
        questions: BTreeMap::from([(
            "quality".into(),
            Question::Noul {
                instructions: "Was the task completed?".into(),
            },
        )]),
        timeout: Duration::from_secs(2),
        tags: vec!["litellm-lens-signals"],
    };
    assert_eq!(
        models.evaluation().evaluate(&decision).await.unwrap(),
        json!({"answers":{"quality":{"type":"noul","noul":0.9}}})
    );
    let analysis = models.analysis();
    let prepared = analysis
        .prepare(
            "team/analysis",
            &ModelRequest {
                messages: vec![],
                prompt: "Check the evidence".try_into().unwrap(),
                purpose: ModelRequestPurpose::Extract,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        analysis.complete(&prepared).await.unwrap().result.content,
        "Result"
    );
}

enum Roots {
    BuiltIn,
    AnotherAuthority,
}

#[rstest]
#[case::built_in_roots(Roots::BuiltIn)]
#[case::another_authority(Roots::AnotherAuthority)]
#[tokio::test]
async fn a_gateway_signed_by_an_untrusted_authority_stays_unreachable(
    authority: Authority,
    #[case] roots: Roots,
) {
    let base = authority.serve(gateway()).await;
    let unrelated = Authority::new();
    let http = match roots {
        Roots::BuiltIn => HttpSettings::default(),
        Roots::AnotherAuthority => trusting(unrelated.bundle()),
    };
    let models = models(&base, http);

    let status = models.refresh().await;

    assert!(!status.connected);
    assert_eq!(status.error.as_deref(), Some(UNREACHABLE));
    assert_eq!(status.analysis_models + status.evaluation_models, 0);
}

#[rstest]
#[case::missing(None)]
#[case::without_certificates(Some("not a certificate"))]
fn an_unusable_ssl_cert_file_stops_startup_instead_of_skipping_verification(
    #[case] contents: Option<&str>,
) {
    let directory = tempfile::tempdir().unwrap();
    let bundle = directory.path().join("unusable.pem");
    if let Some(contents) = contents {
        std::fs::write(&bundle, contents).unwrap();
    }
    let mut lens = Command::new(env!("CARGO_BIN_EXE_litellm-lens"))
        .env_clear()
        .env(
            "LENS_ADMIN_TOKEN",
            "standalone-setup-token-at-least-32-characters",
        )
        .env("LITELLM_LENS_LISTEN", "127.0.0.1:0")
        .env("SSL_CERT_FILE", &bundle)
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        match lens.try_wait().unwrap() {
            Some(status) => break status,
            None if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            None => {
                lens.kill().unwrap();
                panic!("Lens kept starting with an unusable SSL_CERT_FILE");
            }
        }
    };
    let mut stderr = String::new();
    lens.stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();

    assert!(!status.success());
    assert!(stderr.contains(bundle.to_str().unwrap()), "{stderr}");
}
