use super::SignalModels;
use crate::{
    SourceReader,
    company::analysis::{decision_state, excerpts, rows},
    gateway::Models,
};
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use lens_auth::Authentication;
use lens_contract::{
    auth::Role,
    investigations::Scope,
    signals::{Signal, SignalAnswer, SignalConfig, SignalStep, TypedAnswer},
    worker::{
        Execution, ExecutionSource, ModelMessage, ModelMessageRole, ModelRequest,
        ModelRequestPurpose,
    },
};
use lens_signals::{DecisionRequest, Decisions, DecisionsError};
use litellm_storage_clickhouse::{Parameter, sessions::Sessions};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
    time::Duration,
};

const WRITER: &str = include_str!("tuning_prompt.md");

struct App {
    auth: Arc<Authentication<Sessions>>,
    sources: SourceReader,
    models: Models,
}

pub(crate) fn router(
    auth: Arc<Authentication<Sessions>>,
    sources: SourceReader,
    models: Models,
) -> Router {
    Router::new()
        .route("/lens/admin/signals/tune/question", post(question))
        .route("/lens/admin/signals/tune/score", post(score))
        .with_state(Arc::new(App {
            auth,
            sources,
            models,
        }))
}

struct Failure(StatusCode, &'static str);
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"detail": self.1}))).into_response()
    }
}
fn invalid(message: &'static str) -> Failure {
    Failure(StatusCode::UNPROCESSABLE_ENTITY, message)
}
fn rate_limited() -> Failure {
    Failure(
        StatusCode::TOO_MANY_REQUESTS,
        "The gateway model is rate limited. Your labels are kept. Retry tuning in a moment.",
    )
}
fn unavailable() -> Failure {
    Failure(
        StatusCode::SERVICE_UNAVAILABLE,
        "Could not read this trace. Try again.",
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Surface {
    Alerts,
    Company,
    CompanyDemo,
}

#[derive(Deserialize)]
struct Definition {
    id: String,
    name: String,
    model: String,
    #[serde(default)]
    question: String,
    #[serde(default)]
    answer: SignalAnswer,
    surface: Surface,
}

#[derive(Deserialize)]
struct Example {
    trace_id: String,
    trace_ref: String,
    label: String,
    prediction: Option<String>,
    sample: Option<String>,
}
#[derive(Deserialize)]
struct Proposal {
    definition: Definition,
    examples: Vec<Example>,
}
#[derive(Deserialize)]
struct Trial {
    sample: Option<String>,
    definition: Definition,
    trace_id: String,
    trace_ref: String,
}
#[derive(Deserialize)]
struct Record {
    id: String,
    team: String,
    owner: String,
    started: String,
}

impl App {
    async fn authorize(
        &self,
        headers: &HeaderMap,
        definition: &mut Definition,
    ) -> Result<[String; 2], Failure> {
        let identity = lens_server::auth::identity(&self.auth, headers, &Method::POST)
            .await
            .map_err(|_| Failure(StatusCode::UNAUTHORIZED, "Sign in to Lens"))?;
        if identity.user_role != Role::ProxyAdmin {
            return Err(Failure(
                StatusCode::FORBIDDEN,
                "Only administrators can tune signals.",
            ));
        }
        let mode = crate::company::policy(&self.auth.sessions.0)
            .await
            .map_err(|_| unavailable())?
            .mode;
        let enabled = match definition.surface {
            Surface::Alerts => mode.developer(),
            Surface::Company | Surface::CompanyDemo => mode.company(),
        };
        if !enabled {
            return Err(Failure(
                StatusCode::CONFLICT,
                "Enable analysis for this workspace before tuning.",
            ));
        }
        if definition.id.is_empty()
            || definition.id.len() > 80
            || !definition
                .id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        {
            return Err(invalid("Invalid signal identifier."));
        }
        if definition.name.trim().is_empty()
            || definition.name.len() > 256
            || definition.question.len() > 2000
        {
            return Err(invalid("Check the signal name, question and answer type."));
        }
        definition.answer.validate().map_err(invalid)?;
        let writers = if matches!(definition.surface, Surface::Company | Surface::CompanyDemo) {
            let (decision, writers) = crate::company::signal_models(&self.auth.sessions.0)
                .await
                .map_err(|_| unavailable())?;
            if matches!(definition.surface, Surface::CompanyDemo) {
                definition.model = decision;
                if definition.model.is_empty() {
                    return Err(invalid(
                        "Set up your gateway decision model to tune these sample traces.",
                    ));
                }
            }
            writers
        } else {
            Default::default()
        };
        if !self
            .models
            .evaluation()
            .models()
            .contains(&definition.model)
            && !self.models.analysis().models().contains(&definition.model)
        {
            return Err(invalid(
                "Choose an available evaluation model for this signal.",
            ));
        }
        Ok(writers)
    }
    async fn tuning_state(
        &self,
        trace_id: &str,
        reference: &str,
        surface: &Surface,
        sample: Option<&str>,
    ) -> Result<lens_signals::SignalState, Failure> {
        if matches!(surface, Surface::CompanyDemo) {
            let title = sample
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 2048)
                .ok_or_else(|| invalid("Choose a sample trace to tune this signal."))?;
            return Ok(decision_state(vec![SignalStep {
                kind: "user".into(),
                name: "Sample request".into(),
                content: title.into(),
            }]));
        }
        let record = self.record(trace_id, reference).await?;
        let state = if matches!(surface, Surface::Alerts) {
            lens_signals::signal_state(&self.sources, &scope(), &record.execution(reference))
                .await
                .map_err(|_| unavailable())?
        } else {
            decision_state(
                excerpts(
                    &self.sources.0,
                    &BTreeMap::from([
                        ("id".into(), Parameter::Text(record.id)),
                        ("team".into(), Parameter::Text(record.team)),
                        ("key".into(), Parameter::Text(record.owner)),
                    ]),
                )
                .await
                .map_err(|_| unavailable())?,
            )
        };
        if state.steps.is_empty() {
            return Err(invalid("This trace has no captured content."));
        }
        Ok(state)
    }
    async fn record(&self, trace_id: &str, reference: &str) -> Result<Record, Failure> {
        if trace_id.is_empty()
            || trace_id.len() > 128
            || reference.len() != 64
            || !reference.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err(invalid("Select a recorded trace."));
        }
        let sql = "SELECT TraceId AS id, TeamId AS team, ApiKeyHash AS owner, toString(StartTs, 'UTC') AS started FROM agent_traces_by_key FINAL WHERE TraceId={id:String} AND hex(SHA256(concat(TeamId,char(0),ApiKeyHash,char(0),TraceId)))={ref:String} LIMIT 1";
        rows(
            &self.sources.0,
            sql,
            &BTreeMap::from([
                ("ref".into(), Parameter::Text(reference.into())),
                ("id".into(), Parameter::Text(trace_id.into())),
            ]),
        )
        .await
        .map_err(|_| unavailable())?
        .pop()
        .ok_or(Failure(
            StatusCode::NOT_FOUND,
            "This trace is no longer available.",
        ))
    }
}
impl Record {
    fn execution(&self, reference: &str) -> Execution {
        Execution {
            id: reference.into(),
            trace_ref: reference.into(),
            trace_id: self.id.clone(),
            team_id: self.team.clone(),
            start_time: self.started.clone(),
            source: ExecutionSource::Traces,
            name: String::new(),
            metadata: vec![],
            root_seen: false,
            span_count: 0,
            service: String::new(),
        }
    }
}
fn scope() -> Scope {
    Scope {
        all_teams: true,
        ..Default::default()
    }
}

fn question_writer<'a>(
    available: &'a [String],
    preferred: &[String],
    judge: &str,
) -> Option<&'a String> {
    preferred
        .iter()
        .map(String::as_str)
        .chain([judge])
        .find_map(|name| available.iter().find(|model| model.as_str() == name))
        .or_else(|| available.first())
}

async fn question(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<Proposal>,
) -> Result<Json<Value>, Failure> {
    let mut d = body.definition;
    let preferred_writers = app.authorize(&headers, &mut d).await?;
    let analysis = app.models.analysis();
    let writers = analysis.models();
    let writer = question_writer(&writers, &preferred_writers, &d.model).ok_or_else(|| {
        invalid("Choose an available chat model in Settings to write the signal question.")
    })?;
    let mut seen = HashSet::new();
    let labels: HashSet<_> = body.examples.iter().map(|e| e.label.as_str()).collect();
    if !(2..=64).contains(&body.examples.len())
        || labels.len() < 2
        || body.examples.iter().any(|e| {
            !seen.insert(&e.trace_ref)
                || !match &d.answer {
                    SignalAnswer::YesNo => matches!(e.label.as_str(), "Yes" | "No"),
                    SignalAnswer::Choice { options, .. } => options.contains(&e.label),
                    SignalAnswer::Score { levels, .. } => levels.contains(&e.label),
                }
        })
    {
        return Err(invalid(
            "Label distinct traces with at least two different answers (up to 64 traces).",
        ));
    }
    let mut examples = Vec::new();
    for e in body.examples {
        let trace = app
            .tuning_state(&e.trace_id, &e.trace_ref, &d.surface, e.sample.as_deref())
            .await?;
        examples.push(
            json!({"expected":e.label,"previous_prediction":e.prediction,"trace":trace.steps}),
        );
    }
    let user =
        json!({"name":d.name,"answer":d.answer,"previous_question":d.question,"examples":examples})
            .to_string();
    let req = ModelRequest {
        purpose: ModelRequestPurpose::Extract,
        prompt: WRITER.try_into().map_err(|_| unavailable())?,
        messages: vec![
            ModelMessage {
                role: ModelMessageRole::System,
                content: WRITER.into(),
            },
            ModelMessage {
                role: ModelMessageRole::User,
                content: user,
            },
        ],
    };
    let failure = || {
        Failure(
            StatusCode::BAD_GATEWAY,
            "The prompt writer could not finish. Check the model and try again.",
        )
    };
    let prepared = analysis
        .prepare(writer, &req)
        .await
        .map_err(|_| failure())?;
    if prepared.context_exceeded {
        return Err(invalid(
            "These traces exceed the writer's context window. Choose fewer or shorter traces.",
        ));
    }
    let completed = analysis
        .complete_with_gateway_metadata(&prepared, &json!({"tags":["litellm-lens-signals"]}))
        .await
        .map_err(|error| match error {
            lens_analysis::Error::Provider { status: 429, .. } => rate_limited(),
            _ => failure(),
        })?;
    let result = completed.result;
    if result.context_exceeded || result.finish_reason.is_some() {
        return Err(failure());
    }
    let question = written_question(&result.content).ok_or_else(failure)?;
    Ok(Json(json!({"question":question})))
}

async fn score(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<Trial>,
) -> Result<Json<Value>, Failure> {
    let mut d = body.definition;
    app.authorize(&headers, &mut d).await?;
    if d.question.trim().len() < 3 {
        return Err(invalid("Provide a signal question to test."));
    }
    let models = SignalModels {
        evaluation: app.models.evaluation(),
        analysis: app.models.analysis(),
    };
    let failure = || {
        Failure(
            StatusCode::BAD_GATEWAY,
            "The judge could not score this trace.",
        )
    };
    if !matches!(d.surface, Surface::Alerts) {
        let state = app
            .tuning_state(
                &body.trace_id,
                &body.trace_ref,
                &d.surface,
                body.sample.as_deref(),
            )
            .await?;
        let id = format!("signal_{}", d.id);
        let response = models
            .complete(&DecisionRequest {
                model: d.model,
                state,
                questions: BTreeMap::from([(
                    id.clone(),
                    lens_signals::primary_question(&d.question, &d.answer),
                )]),
                timeout: Duration::from_secs(120),
                tags: vec!["litellm-lens-company"],
            })
            .await
            .map_err(|error| match error {
                DecisionsError::Provider { status: 429, .. } => rate_limited(),
                _ => failure(),
            })?;
        let (probability, typed) =
            crate::company::analysis::decision_answer(&response["answers"][&id], &d.answer)
                .ok_or_else(failure)?;
        return Ok(Json(
            observation(probability, typed.as_ref()).ok_or_else(failure)?,
        ));
    }
    let record = app.record(&body.trace_id, &body.trace_ref).await?;
    let id = d.id;
    let signal = Signal {
        id: id.clone(),
        name: d.name,
        question: d.question,
        enabled: true,
        model: None,
        threshold: None,
        answer: d.answer,
    };
    let config = SignalConfig {
        model: d.model,
        threshold: 0.9,
        signals: vec![signal],
    };
    let result = lens_signals::classify(
        &app.sources,
        &models,
        &scope(),
        &record.execution(&body.trace_ref),
        &config,
    )
    .await;
    if result.partial {
        return Ok(Json(json!({"partial":true})));
    }
    Ok(Json(
        observation(result.scores.get(&id).copied(), result.answers.get(&id))
            .ok_or_else(failure)?,
    ))
}

fn observation(probability: Option<f64>, typed: Option<&TypedAnswer>) -> Option<Value> {
    match typed {
        Some(TypedAnswer::Choice { choice, .. }) => Some(json!({"choice":choice})),
        Some(TypedAnswer::Score { score, .. }) => Some(json!({"score":score})),
        None => probability.map(|p| json!({"score":p})),
    }
}

fn written_question(content: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Written {
        question: String,
    }
    let content = content.trim();
    let json = content
        .strip_prefix("```json")
        .and_then(|s| s.strip_suffix("```"))
        .unwrap_or(content);
    let written: Written = serde_json::from_str(json).ok()?;
    let question = written.question.trim();
    (question.chars().count() >= 3 && question.len() <= 2000).then(|| question.to_owned())
}

#[cfg(test)]
mod tests {
    use super::{question_writer, written_question};
    use rstest::rstest;

    #[rstest]
    #[case(&["chat", "judge", "efficient", "smart"], Some("smart"))]
    #[case(&["chat", "judge", "efficient"], Some("efficient"))]
    #[case(&["chat", "judge"], Some("judge"))]
    #[case(&["chat"], Some("chat"))]
    #[case(&[], None)]
    fn chooses_an_available_question_writer(
        #[case] catalog: &[&str],
        #[case] expected: Option<&str>,
    ) {
        let catalog: Vec<_> = catalog.iter().map(|model| (*model).to_owned()).collect();
        let configured = ["smart".to_owned(), "efficient".to_owned()];
        assert_eq!(
            question_writer(&catalog, &configured, "judge").map(String::as_str),
            expected
        );
    }

    #[rstest]
    #[case::structured(
        r#"{"question":" Is the customer requesting a refund? "}"#,
        Some("Is the customer requesting a refund?")
    )]
    #[case::fenced(
        "```json\n{\"question\":\"What was requested?\"}\n```",
        Some("What was requested?")
    )]
    #[case::invalid("{}", None)]
    #[case::blank(r#"{"question":"  "}"#, None)]
    fn extracts_usable_judge_instructions(#[case] response: &str, #[case] expected: Option<&str>) {
        assert_eq!(written_question(response).as_deref(), expected);
    }
}
