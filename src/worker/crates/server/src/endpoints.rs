mod connection;
mod worker;
pub use connection::EndpointPolicy;

use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
};
use chrono::Utc;
use lens_auth::{Authentication, SessionRepository};
use lens_contract::{
    auth::Role,
    eval::{CreateEvalRun, EvalSpec, Gate, Judge, Scorer},
};
use lens_datasets::DatasetRepository;
use lens_evals_sdk::model::Case;
use litellm_storage_clickhouse::{
    datasets::Datasets as Catalog,
    evals::{EvalStore, Submission},
    state::Change,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};

use crate::{ApiError, EvalApiError, eval_datasets::Datasets};
use connection::{Mapping, endpoint_url};

#[derive(Clone)]
pub struct Endpoints {
    store: EvalStore,
    policy: EndpointPolicy,
}

impl Endpoints {
    pub fn new(store: EvalStore, policy: EndpointPolicy) -> Self {
        Self { store, policy }
    }

    pub fn router<R: SessionRepository + 'static>(
        &self,
        auth: Arc<Authentication<R>>,
        public_url: String,
        judge_available: impl Fn(&str) -> bool + Send + Sync + 'static,
    ) -> Router {
        let state = Arc::new(App {
            endpoints: self.clone(),
            datasets: Datasets::new(self.store.state().clone(), None),
            public_url,
            judge_available: Box::new(judge_available),
        });
        Router::new()
            .route("/lens/agent-endpoints", get(catalog).post(register))
            .route("/lens/agent-endpoints/{id}/test-runs", post(test_run))
            .route("/lens/evals/{name}/endpoints", get(deployments))
            .route("/lens/evals/{name}/invoke", post(invoke))
            .layer(DefaultBodyLimit::max(crate::routing::MAX_REQUEST_BYTES))
            .route_layer(middleware::from_fn_with_state(auth, authorize::<R>))
            .with_state(state)
    }
}

struct App {
    endpoints: Endpoints,
    datasets: Datasets,
    judge_available: Box<dyn Fn(&str) -> bool + Send + Sync>,
    public_url: String,
}
#[derive(Clone)]
struct Team(String);

async fn authorize<R: SessionRepository>(
    State(auth): State<Arc<Authentication<R>>>,
    mut request: Request,
    next: Next,
) -> Result<Response, EvalApiError> {
    if request.headers().get_all("x-lens-contract").iter().count() != 1
        || request
            .headers()
            .get("x-lens-contract")
            .and_then(|v| v.to_str().ok())
            != Some("2")
    {
        return Err(EvalApiError::ContractVersion);
    }
    let identity = crate::auth::identity(&auth, request.headers(), request.method()).await?;
    if identity.user_role != Role::ProxyAdmin {
        return Err(EvalApiError::EndpointForbidden);
    }
    request
        .extensions_mut()
        .insert(Team(identity.team_id.unwrap_or_default()));
    Ok(next.run(request).await)
}

#[derive(Clone, Serialize, Deserialize)]
struct Endpoint {
    id: String,
    name: String,
    url: String,
    mapping: Mapping,
}

#[derive(Serialize, Deserialize)]
struct Registration {
    #[serde(flatten)]
    endpoint: Endpoint,
    sample_input: String,
    sample_output: String,
}
#[derive(Serialize, Deserialize)]
struct SavedRegistration {
    result: Registration,
    request_hash: String,
}

impl SavedRegistration {
    fn replay(self, hash: &str) -> Result<Json<Registration>, EvalApiError> {
        if self.request_hash != hash {
            return Err(ApiError::InvalidRequest(
                "This request key was used with different endpoint settings",
            )
            .into());
        }
        Ok(Json(self.result))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Register {
    sample_input: Option<String>,
    url: String,
    name: Option<String>,
    mapping: Option<Mapping>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    dataset_id: String,
    revision: u64,
}
#[derive(Serialize)]
struct TestDataset {
    id: String,
    name: String,
    revision: i64,
    cases: usize,
}
#[derive(Serialize)]
struct EndpointCatalog {
    supports_sample_config: bool,
    endpoints: Vec<Endpoint>,
    datasets: Vec<TestDataset>,
}
#[derive(Serialize)]
struct Started {
    run_id: String,
    agent: String,
    #[serde(rename = "eval")]
    name: String,
}

fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn prefix(team: &str) -> String {
    format!("agent-endpoint/{}/", digest(team))
}
fn key(headers: &HeaderMap) -> Result<String, ApiError> {
    headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| uuid::Uuid::parse_str(v).ok())
        .map(|id| id.to_string())
        .ok_or(ApiError::InvalidRequest("Supply a UUID Idempotency-Key"))
}

async fn catalog(
    State(app): State<Arc<App>>,
    Extension(team): Extension<Team>,
) -> Result<Json<EndpointCatalog>, EvalApiError> {
    let endpoints = registered(&app, &team).await?;
    let state = app.endpoints.store.state();
    let storage = Catalog(state.clone());
    let entries = storage
        .summaries()
        .await
        .map_err(|e| ApiError::Internal(Box::new(e)))?;
    let mut datasets = Vec::new();
    for entry in entries
        .into_iter()
        .filter(|e| e.team_id == team.0 && e.summary.revision > 0)
    {
        let summary = entry.summary;
        if let Some(dataset) = storage
            .get(&summary.id, Some(summary.revision))
            .await
            .map_err(|e| ApiError::Internal(Box::new(e)))?
        {
            datasets.push(TestDataset {
                id: summary.id,
                name: summary.name,
                revision: summary.revision,
                cases: dataset.cases.iter().filter(|c| c.included).count(),
            });
        }
    }
    datasets.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    Ok(Json(EndpointCatalog {
        supports_sample_config: true,
        endpoints,
        datasets,
    }))
}

async fn registered(app: &App, team: &Team) -> Result<Vec<Endpoint>, EvalApiError> {
    let state = app.endpoints.store.state();
    let mut after = String::new();
    let mut endpoints = Vec::new();
    loop {
        let keys = state.keys(&prefix(&team.0), &after, 100).await?;
        let Some(last) = keys.last() else { break };
        for item in state
            .read_many(&keys.iter().map(String::as_str).collect::<Vec<_>>())
            .await?
        {
            if !item.value.is_null() {
                endpoints.push(serde_json::from_value::<Endpoint>(item.value)?);
            }
        }
        after = last.clone();
    }
    endpoints.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    Ok(endpoints)
}

async fn register(
    State(app): State<Arc<App>>,
    Extension(team): Extension<Team>,
    headers: HeaderMap,
    Json(input): Json<Register>,
) -> Result<Json<Registration>, EvalApiError> {
    let key = key(&headers)?;
    let url = endpoint_url(input.url.trim())?;
    let id = digest(url.as_str());
    let state = app.endpoints.store.state();
    let receipt_key = format!("agent-registration/{}/{key}", digest(&team.0));
    let receipt = state.read(&receipt_key).await?;
    let hash = digest(serde_json::to_vec(&input)?);
    if let Some(saved) = serde_json::from_value::<Option<SavedRegistration>>(receipt.value.clone())?
    {
        return saved.replay(&hash);
    }
    let previous = state.read(&format!("{}{id}", prefix(&team.0))).await?;
    let stored: Option<Endpoint> = serde_json::from_value(previous.value.clone())?;
    let old = stored.as_ref();
    let name = input
        .name
        .as_deref()
        .or_else(|| old.map(|e| e.name.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(url.host_str().unwrap_or("Agent"));
    if name.chars().count() > 80 {
        return Err(ApiError::InvalidRequest("Endpoint name exceeds 80 characters").into());
    }
    let mapping = input
        .mapping
        .or_else(|| old.map(|e| e.mapping.clone()))
        .unwrap_or_default();
    let executor = app
        .endpoints
        .policy
        .executor(&url, mapping.contract(&url)?)
        .await?;
    let sample_input = input
        .sample_input
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or("Please confirm that the agent is ready to answer a question.");
    let result = executor
        .run(
            Case {
                id: "sample".into(),
                input: sample_input.into(),
                expected: String::new(),
                followups: vec![],
                meta: Default::default(),
            },
            format!("lens-sample-{key}"),
            Duration::from_secs(120),
        )
        .await;
    let sample_output = result.output.ok_or_else(|| {
        EvalApiError::SampleFailed(
            result
                .error
                .map(|e| e.message)
                .unwrap_or_else(|| "No reply at the configured output field".into()),
        )
    })?;
    let registration = SavedRegistration {
        request_hash: hash,
        result: Registration {
            endpoint: Endpoint {
                id,
                name: name.to_owned(),
                url: url.to_string(),
                mapping,
            },
            sample_input: sample_input.into(),
            sample_output,
        },
    };
    let changes = vec![
        Change {
            previous,
            value: serde_json::to_value(&registration.result.endpoint)?,
        },
        Change {
            previous: receipt,
            value: serde_json::to_value(&registration)?,
        },
    ];
    match state.commit(changes).await {
        Ok(()) => Ok(Json(registration.result)),
        Err(litellm_storage_clickhouse::Error::StateConflict) => {
            let saved: Option<SavedRegistration> =
                serde_json::from_value(state.read(&receipt_key).await?.value)?;
            saved
                .ok_or(EvalApiError::EndpointChanged)?
                .replay(&registration.request_hash)
        }
        Err(e) => Err(e.into()),
    }
}

async fn test_run(
    State(app): State<Arc<App>>,
    Extension(team): Extension<Team>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(selection): Json<Selection>,
) -> Result<(StatusCode, Json<Started>), EvalApiError> {
    let key = key(&headers)?;
    let endpoint = lookup_endpoint(&app, &team, &id).await?;
    let state = app.endpoints.store.state();
    let revision = i64::try_from(selection.revision).map_err(|_| EvalApiError::RevisionNotFound)?;
    let dataset = Catalog(state.clone())
        .get(&selection.dataset_id, Some(revision))
        .await
        .map_err(|e| ApiError::Internal(Box::new(e)))?
        .filter(|d| d.team_id == team.0)
        .ok_or(EvalApiError::DatasetNotFound)?;
    let slug = dataset
        .name
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let name = format!(
        "{}-{}-r{}",
        if slug.is_empty() {
            "dataset"
        } else {
            &slug[..slug.len().min(48)]
        },
        &digest(&dataset.id)[..12],
        selection.revision
    );
    let agent = if dataset.agent_name.is_empty() {
        dataset.name
    } else {
        dataset.agent_name
    };
    let spec = EvalSpec {
        agent,
        dataset_id: dataset.id,
        revision: Some(selection.revision),
        trials: 1,
        baseline: "main".into(),
        timeout_per_trial_ms: 120_000,
        gate: Gate::default(),
        scorers: vec![Scorer::Judge(Judge {
            prompt: "Does the reply satisfy the expected answer for this input? If no expected answer was supplied, judge whether it answers the question.".into(),
            model: String::new(),
        })],
        agent_io: None,
    };
    start(&app, &team, &key, endpoint, name, spec, selection.revision).await
}

async fn lookup_endpoint(app: &App, team: &Team, id: &str) -> Result<Endpoint, EvalApiError> {
    if id.len() != 64 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::NotFound.into());
    }
    let state = app.endpoints.store.state();
    let snapshot = state.read(&format!("{}{id}", prefix(&team.0))).await?;
    let saved: Option<Endpoint> = serde_json::from_value(snapshot.value)?;
    Ok(saved.ok_or(ApiError::NotFound)?)
}

#[derive(Serialize)]
struct Deployment {
    id: String,
    label: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invocation {
    deployment: String,
}

fn registered_spec(spec: &EvalSpec) -> bool {
    spec.agent_io
        .as_ref()
        .is_some_and(|io| io.connection == "registered-agent")
        && spec
            .scorers
            .iter()
            .all(|scorer| matches!(scorer, Scorer::Judge(_)))
        && spec.gate.cost_per_case.is_none()
}

async fn deployments(
    State(app): State<Arc<App>>,
    Extension(team): Extension<Team>,
    Path(name): Path<String>,
) -> Result<Json<Vec<Deployment>>, EvalApiError> {
    let definition = app.endpoints.store.definition(&team.0, &name).await?;
    if !registered_spec(&definition.spec) {
        return Ok(Json(vec![]));
    }
    Ok(Json(
        registered(&app, &team)
            .await?
            .into_iter()
            .map(|e| Deployment {
                id: e.id,
                label: e.name,
            })
            .collect(),
    ))
}

async fn invoke(
    State(app): State<Arc<App>>,
    Extension(team): Extension<Team>,
    Path(name): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Invocation>,
) -> Result<(StatusCode, Json<Started>), EvalApiError> {
    let key = key(&headers)?;
    let spec = app.endpoints.store.definition(&team.0, &name).await?.spec;
    if !registered_spec(&spec) {
        return Err(
            ApiError::InvalidRequest("This eval requires its configured CLI connection").into(),
        );
    }
    let endpoint = lookup_endpoint(&app, &team, &input.deployment).await?;
    let dataset = Catalog(app.endpoints.store.state().clone())
        .get(
            &spec.dataset_id,
            spec.revision
                .map(i64::try_from)
                .transpose()
                .map_err(|_| EvalApiError::RevisionNotFound)?,
        )
        .await
        .map_err(|e| ApiError::Internal(Box::new(e)))?
        .filter(|d| d.team_id == team.0)
        .ok_or(EvalApiError::DatasetNotFound)?;
    start(
        &app,
        &team,
        &key,
        endpoint,
        name,
        spec,
        dataset.revision as u64,
    )
    .await
}

async fn start(
    app: &App,
    team: &Team,
    key: &str,
    endpoint: Endpoint,
    name: String,
    spec: EvalSpec,
    revision: u64,
) -> Result<(StatusCode, Json<Started>), EvalApiError> {
    if spec
        .scorers
        .iter()
        .any(|s| matches!(s, Scorer::Judge(judge) if !(app.judge_available)(&judge.model)))
    {
        return Err(ApiError::InvalidRequest(
            "Configure an available analysis model in Lens Settings before running this eval",
        )
        .into());
    }
    let url = endpoint_url(&endpoint.url)?;
    let agent = spec.agent;
    let request = CreateEvalRun {
        eval: name.clone(),
        agent: agent.clone(),
        agent_io: Some(endpoint.mapping.contract(&url)?),
        dataset_id: spec.dataset_id,
        revision,
        case_ids: None,
        version: format!("{} ({})", endpoint.name, &endpoint.id[..8]),
        branch: spec.baseline,
        pr: None,
        ci_url: String::new(),
        trials: spec.trials,
        timeout_per_trial_ms: spec.timeout_per_trial_ms,
        gate: spec.gate,
        scorers: spec.scorers,
    };
    crate::evals::validate_create(&request)?;
    let cases = app.datasets.selected_cases(&team.0, &request).await?;
    let run = app
        .endpoints
        .store
        .create_from(
            &team.0,
            request,
            cases,
            Submission::Endpoint {
                key: &format!("endpoint:{key}"),
                url: url.as_str(),
            },
            &app.public_url,
            Utc::now(),
        )
        .await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(Started {
            run_id: run.run.id,
            agent,
            name,
        }),
    ))
}
