use std::{sync::Arc, time::Duration};

use lens_auth::Settings;
use litellm_lens::{
    State, Storage, api,
    auth::{Credential, Snapshot, unix_seconds},
    config::http_client,
};
use litellm_storage_clickhouse::{
    Connection, execute_statement,
    state::{Change, ClickHouseState},
    workspace::{Mode, POLICY, Policy},
};
use litellm_traces::Tenant;
use litellm_traces_clickhouse::Config;
use rstest::fixture;
use sha2::{Digest, Sha256};
use testcontainers_modules::{
    clickhouse::ClickHouse,
    testcontainers::{ContainerAsync, ImageExt, runners::AsyncRunner},
};

pub const SLACK: &str = "slack-investigator-test-token-only";
pub const GATEWAY: &str = "dataset-test-gateway-secret-at-least-32";

pub const ADMIN: &str = "dataset-integration-admin-token-at-least-32";
pub const INGEST: &str = "dataset-integration-tracing-key";
const SERVICE: &str = "dataset-integration-service-token-at-least-32";

pub struct Database {
    _container: Option<ContainerAsync<ClickHouse>>,
    url: String,
    pub name: String,
}

impl Drop for Database {
    fn drop(&mut self) {
        if self._container.is_some() {
            return;
        }
        let url = self.url.clone();
        let name = self.name.clone();
        std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    execute_statement(
                        &http_client().unwrap(),
                        &Connection::writer(&url).unwrap(),
                        &format!("DROP DATABASE `{name}` SYNC"),
                        Duration::from_secs(30),
                    )
                    .await
                    .unwrap();
                });
        })
        .join()
        .unwrap();
    }
}

#[fixture]
pub async fn database() -> Database {
    let (container, url) = match std::env::var("CLICKHOUSE_STATE_TEST_URL") {
        Ok(url) => (None, url),
        Err(_) => {
            let container = ClickHouse::default()
                .with_tag("26.9.6.6@sha256:eb4870e7ca7ed70c259eebfcfbee6cf797017f6b5436c2926bbbfe3d4d28486e")
                .with_env_var("CLICKHOUSE_SKIP_USER_SETUP", "1")
                .with_copy_to("/etc/clickhouse-server/config.d/lens-keeper.xml", include_bytes!("../../../storage-clickhouse/tests/state/fixtures/keeper.xml").to_vec())
                .start().await.unwrap();
            let url = format!(
                "http://{}:{}",
                container.get_host().await.unwrap(),
                container.get_host_port_ipv4(8123).await.unwrap()
            );
            (Some(container), url)
        }
    };
    Database {
        _container: container,
        url,
        name: format!("lens_dataset_e2e_{}", uuid::Uuid::new_v4().simple()),
    }
}

#[allow(
    dead_code,
    reason = "Shared fixture handles are used by different integration test targets"
)]
pub struct Server {
    pub url: String,
    pub store: ClickHouseState,
    pub sources: litellm_lens::SourceReader,
    pub optimizations: litellm_lens::optimizations::Optimizations,
    pub worker: Option<litellm_lens::local::LocalControl>,
    evaluations: tokio::task::JoinHandle<()>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.evaluations.abort();
        self.task.abort();
    }
}

impl Database {
    #[allow(
        dead_code,
        reason = "Other integration targets use the configured-model fixture"
    )]
    pub async fn serve(&self, standalone: bool) -> Server {
        self.serve_models(standalone, vec![]).await
    }

    pub async fn serve_models(
        &self,
        standalone: bool,
        models: Vec<lens_analysis::Deployment>,
    ) -> Server {
        self.serve_registry(
            standalone,
            litellm_lens::gateway::Models::new(models, vec![], None, None).unwrap(),
        )
        .await
    }

    pub async fn serve_registry(
        &self,
        standalone: bool,
        models: litellm_lens::gateway::Models,
    ) -> Server {
        let client = http_client().unwrap();
        let config = Config::new(self.name.clone(), &self.url, 14).unwrap();
        let store = ClickHouseState::new(client.clone(), config.storage().reader().clone());
        let storage = Storage::new(config, client, SERVICE.into());
        let state = Arc::new(if standalone {
            State::standalone(storage)
        } else {
            State::connected(storage, SERVICE.into())
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let application = api::initialize(
            &state,
            Settings::new(ADMIN, Some(GATEWAY.into()), &url)
                .unwrap()
                .with_slack_investigator(SLACK, "alpha")
                .unwrap(),
            Default::default(),
            Default::default(),
            api::EvalConfig {
                public_url: url.clone(),
                judge: litellm_lens::eval_judge::GatewayJudge::new(
                    http_client().unwrap(),
                    url.parse().unwrap(),
                    None,
                    None,
                )
                .with_models(models.clone()),
            },
        )
        .await
        .unwrap()
        .with_service(state.clone(), url.clone(), "standalone-test".into());
        let previous = store.read(POLICY).await.unwrap();
        if previous.value["mode"] == "unconfigured" {
            let value = serde_json::to_value(Policy {
                mode: Mode::Developer,
                company_since_ms: 0,
            })
            .unwrap();
            store
                .commit(vec![Change { previous, value }])
                .await
                .unwrap();
        }
        let application = if standalone {
            application
                .with_models(state.clone(), models, ADMIN)
                .await
                .unwrap()
        } else {
            application
        };
        if standalone {
            assert!(application.credentials.synchronize().await.unwrap());
        } else {
            state
                .credentials
                .replace(Snapshot {
                    issued_at: unix_seconds(),
                    keys: vec![Credential {
                        token_hash: format!("{:x}", Sha256::digest(INGEST)),
                        tenant: Tenant {
                            team_id: "dataset-team".into(),
                            user_id: "dataset-owner".into(),
                            api_key_hash: "dataset-key-hash".into(),
                            ..Tenant::default()
                        },
                        expires_at: None,
                    }],
                })
                .unwrap();
        }
        let sources = litellm_lens::SourceReader(state.clone());
        let worker = application.local_worker.clone();
        let evaluations = application.evals.start();
        let optimizations = application.optimizations.clone();
        let routes =
            litellm_lens::router(state)
                .merge(application.router)
                .layer(axum::middleware::from_fn(
                    lens_server::routing::redirect_trailing_slash,
                ));
        let task = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        Server {
            url,
            store,
            sources,
            worker,
            evaluations,
            optimizations,
            task,
        }
    }
}
