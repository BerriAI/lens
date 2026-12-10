use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, Method},
};
use chrono::Utc;
use lens_auth::SessionRepository;
use lens_contract::{
    agent_config::{Config, DetectedPrompt, Params, Prompt},
    execution::ExecutionId,
    investigations::Scope,
    worker::{ExecutionSource, Finding},
};
use lens_investigations::LensRepository;
use lens_server::tracing::TraceReader;
use litellm_storage_clickhouse::investigations::Investigations;
use litellm_traces::{
    ChatRole, ObservationType, TraceSummary, UiContent,
    query::named::ReadAccessParams,
    request::{TraceDetailRequest, TraceSpanRequest},
};
use serde_json::{Value, json};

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
    let traces = recent_with_scope(app, agent, scope.clone(), limit).await?;
    Ok((scope, traces))
}

async fn recent_with_scope<R>(
    app: &App<R>,
    agent: String,
    scope: ReadAccessParams,
    limit: u32,
) -> Result<Vec<TraceSummary>, Error> {
    let now = Utc::now().timestamp_millis();
    let page = app
        .traces
        .list(
            scope.clone(),
            agent,
            false,
            false,
            true,
            now - 14 * 86_400_000,
            now,
            None,
            limit,
        )
        .await?;
    Ok(page.data)
}

pub(super) async fn teams<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
) -> Result<Json<Vec<String>>, Error> {
    let caller = identity(&app, &headers, &Method::GET, true).await?;
    if !matches!(
        caller.user_role,
        lens_contract::auth::Role::ProxyAdmin | lens_contract::auth::Role::ProxyAdminViewer
    ) {
        return Ok(Json(vec![namespace(&caller, selection.team.as_deref())?]));
    }
    if selection.agent.is_none() {
        let preferred = caller
            .team_id
            .as_deref()
            .filter(|team| *team != super::DASHBOARD_TEAM)
            .unwrap_or_default()
            .to_owned();
        let mut teams = app.optimizations.team_ids().await.unwrap_or_default();
        teams
            .retain(|team| !team.is_empty() && *team != preferred && team != super::DASHBOARD_TEAM);
        teams.sort_unstable();
        teams.dedup();
        if !preferred.is_empty() || teams.is_empty() {
            teams.insert(0, preferred);
        }
        return Ok(Json(teams));
    }
    let agent = selection.agent()?.to_owned();
    prefix(&caller, None, &agent)?;
    let scope = ReadAccessParams {
        all_teams: true,
        user_id: String::new(),
        team_ids: Vec::new(),
    };
    let mut teams: BTreeSet<_> = recent_with_scope(&app, agent, scope, 100)
        .await?
        .into_iter()
        .map(|trace| trace.owner.map_or_else(String::new, |owner| owner.team_id))
        .collect();
    if teams.is_empty() {
        teams.insert(namespace(&caller, None)?);
    }
    let preferred = caller.team_id.as_deref().unwrap_or_default();
    let mut choices = Vec::new();
    if let Some(team) = teams.take(preferred) {
        choices.push(team);
    }
    choices.extend(teams);
    Ok(Json(choices))
}

pub(super) async fn detect<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
) -> Result<Json<DetectedPrompt>, Error> {
    let caller = identity(&app, &headers, &Method::GET, true).await?;
    let team = namespace(&caller, selection.team.as_deref())?;
    let agent = selection.agent()?.to_owned();
    prefix(&caller, Some(&team), &agent)?;
    detected(&app, agent, team).await.map(Json)
}

pub(super) async fn detected<R: SessionRepository>(
    app: &App<R>,
    agent: String,
    team: String,
) -> Result<DetectedPrompt, Error> {
    let (scope, traces) = recent(app, agent, team, 5).await?;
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
                    return Ok(DetectedPrompt {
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
                    });
                }
            }
        }
    }
    Err(Error::NoPrompt)
}

fn finding_summaries<'a>(
    findings: impl Iterator<Item = &'a Finding>,
    executions: &BTreeSet<String>,
) -> Vec<Value> {
    findings
        .filter(|finding| {
            finding.occurrences.iter().any(|id| executions.contains(id))
                || finding
                    .evidence
                    .iter()
                    .any(|item| executions.contains(&item.execution_id))
        })
        .take(10)
        .map(|finding| {
            json!({
                "title": finding.title,
                "description": finding.description,
                "kind": finding.kind,
                "priority": finding.priority,
                "status": finding.status,
            })
        })
        .collect()
}

async fn recent_findings<R>(
    app: &App<R>,
    team: String,
    traces: &[TraceSummary],
) -> Result<Vec<Value>, Error> {
    if traces.is_empty() {
        return Ok(Vec::new());
    }
    let executions = traces
        .iter()
        .map(|trace| {
            ExecutionId {
                source: ExecutionSource::Traces.to_string(),
                team_id: team.clone(),
                trace_id: trace.trace_id.clone(),
                trace_ref: trace.trace_ref.clone(),
            }
            .encode()
        })
        .collect();
    let investigations = Investigations(app.store.clone())
        .lenses(&Scope {
            team_id: team,
            ..Scope::default()
        })
        .await?;
    Ok(finding_summaries(
        investigations.iter().flat_map(|lens| lens.findings.iter()),
        &executions,
    ))
}

pub(super) async fn context<R: SessionRepository>(
    app: &App<R>,
    agent: String,
    team: String,
) -> Result<(Vec<Value>, Vec<Value>), Error> {
    let (_, traces) = recent(app, agent, team.clone(), 10).await?;
    let findings = recent_findings(app, team, &traces).await?;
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
    Ok((summaries, findings))
}

#[cfg(test)]
mod tests {
    use rstest::rstest;

    use super::*;

    #[rstest]
    #[case::evidence("recent", Vec::new(), true)]
    #[case::occurrence("older", vec!["recent"], true)]
    #[case::unrelated("older", vec!["also older"], false)]
    fn includes_only_linked_findings_without_raw_evidence(
        #[case] evidence: &str,
        #[case] occurrences: Vec<&str>,
        #[case] matched: bool,
    ) {
        let finding: Finding = serde_json::from_value(json!({
            "id": "finding", "title": "Repeated tool failure", "description": "The card tool timed out",
            "check_id": "check", "first_seen": "2026-01-01T00:00:00Z",
            "last_seen": "2026-01-01T00:00:00Z", "revision": 1,
            "occurrences": occurrences,
            "evidence": [{"execution_id": evidence, "span_id": "span", "quote": "private evidence"}]
        })).unwrap();
        let summaries = finding_summaries(
            std::iter::once(&finding),
            &BTreeSet::from(["recent".into()]),
        );
        let expected = if matched {
            vec![json!({
                "title": "Repeated tool failure", "description": "The card tool timed out",
                "kind": "issue", "priority": "medium", "status": "open"
            })]
        } else {
            Vec::new()
        };
        assert_eq!(summaries, expected);
    }
}
