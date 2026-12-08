use std::{collections::BTreeMap, sync::Arc};

use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, Method},
};
use chrono::Utc;
use lens_auth::SessionRepository;
use lens_contract::agent_config::{
    Config, DetectedPrompt, ImproveConfig, Params, Prompt, Proposal,
};
use lens_server::tracing::TraceReader;
use litellm_traces::{
    ChatRole, ObservationType, TraceSummary, UiContent,
    query::named::ReadAccessParams,
    request::{TraceDetailRequest, TraceSpanRequest},
};
use serde_json::json;

use super::{App, Error, Selection, identity, namespace, prefix};

async fn recent<R>(
    app: &App<R>,
    agent: String,
    team: String,
    limit: u32,
) -> Result<(ReadAccessParams, Vec<TraceSummary>), Error> {
    let scope = ReadAccessParams {
        all_teams: false,
        user_id: String::new(),
        team_ids: vec![team],
    };
    let now = Utc::now().timestamp_millis();
    let page = app
        .traces
        .list(
            scope.clone(),
            agent,
            false,
            true,
            now - 14 * 86_400_000,
            now,
            None,
            limit,
        )
        .await?;
    Ok((scope, page.data))
}

pub(super) async fn detect<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
) -> Result<Json<DetectedPrompt>, Error> {
    let caller = identity(&app, &headers, &Method::GET, true).await?;
    let team = namespace(&caller, selection.team.as_deref())?;
    prefix(&caller, Some(&team), &selection.agent)?;
    let (scope, traces) = recent(&app, selection.agent, team, 5).await?;
    for trace in traces {
        let Some(model) = trace.models.first() else {
            continue;
        };
        let Some(detail) = app
            .traces
            .trace(
                scope.clone(),
                trace.trace_id.clone(),
                TraceDetailRequest {
                    trace_ref: trace.trace_ref.clone(),
                    cursor: None,
                    page_size: Some(50),
                },
            )
            .await?
        else {
            continue;
        };
        for span in detail
            .spans
            .into_iter()
            .filter(|span| span.kind == ObservationType::Llm)
            .take(10)
        {
            let Some(input) = app
                .traces
                .span(
                    scope.clone(),
                    trace.trace_id.clone(),
                    span.span_id,
                    TraceSpanRequest {
                        trace_ref: trace.trace_ref.clone(),
                    },
                )
                .await?
            else {
                continue;
            };
            if let UiContent::Messages { messages } = input.input_ui {
                let template = messages
                    .into_iter()
                    .filter(|message| message.role == ChatRole::System)
                    .map(|message| message.content)
                    .collect::<Vec<_>>()
                    .join("\n\n");
                if !template.trim().is_empty() && template.len() <= 32 * 1024 {
                    return Ok(Json(DetectedPrompt {
                        trace_id: trace.trace_id,
                        config: Config {
                            model: span.model.unwrap_or_else(|| model.clone()),
                            params: Params::default(),
                            prompts: BTreeMap::from([(
                                "system".into(),
                                Prompt {
                                    template,
                                    variables: BTreeMap::new(),
                                    output_schema: None,
                                },
                            )]),
                        },
                    }));
                }
            }
        }
    }
    Err(Error::NoPrompt)
}

pub(super) async fn improve<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
    Json(request): Json<ImproveConfig>,
) -> Result<Json<Proposal>, Error> {
    let caller = identity(&app, &headers, &Method::POST, true).await?;
    let team = namespace(&caller, selection.team.as_deref())?;
    prefix(&caller, Some(&team), &selection.agent)?;
    request.config.validate().map_err(Error::Invalid)?;
    if request.instruction.trim().is_empty() || request.instruction.len() > 4096 {
        return Err(Error::Invalid("instruction must have 1–4096 bytes".into()));
    }
    let (_, traces) = recent(&app, selection.agent, team, 10).await?;
    let summaries = traces
        .into_iter()
        .map(|trace| {
            json!({
                "models": trace.models,
                "status": trace.status,
                "errors": trace.error_count,
                "duration_ms": trace.duration_ms,
                "llm_calls": trace.llm_calls,
                "tool_calls": trace.tool_calls,
                "outcomes": trace.outcomes,
                "input_tokens": trace.input_tokens,
                "output_tokens": trace.output_tokens,
            })
        })
        .collect::<Vec<_>>();
    let payload = json!({"instruction": request.instruction, "config": request.config, "recent_traces": summaries});
    app.optimizations
        .propose_config(&request.model, &payload)
        .await
        .map(Json)
        .map_err(Error::Gateway)
}
