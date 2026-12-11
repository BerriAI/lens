use std::collections::{BTreeSet, HashSet};

use indexmap::IndexMap;
use time::OffsetDateTime;

use crate::{
    normalize::ObservationType,
    query::named::{ListTracesRow, SpendByResponseIdsRow as SpendRow, TraceSpansRow},
    view::{
        AgentNode, PromptCacheUsage, RunSource, RunSourceType, Span, SpanStatus, SpendMatch, Trace,
        TraceGit, TraceOwner, TracePromptCache, TracePromptConfig, TraceSummary,
    },
};

use super::{
    resolution::{Resolution, agent_label},
    spend::{Requests, request_cost, total},
};

const NANOS_PER_MS: f64 = 1_000_000.0;
const CLAUDE_CODE_FRAMEWORK: &str = "claude-code";
const CLAUDE_CODE_REPLY: &str = "claude_code.assistant_response";

fn optional(value: &str) -> Option<String> {
    (!value.is_empty()).then(|| value.to_owned())
}

fn model_label(row: &TraceSpansRow) -> &str {
    if row.model_label.is_empty() {
        &row.model
    } else {
        &row.model_label
    }
}

fn span(resolution: &Resolution<'_>, index: usize, trace_start_ns: i64) -> Span {
    let row = resolution.row(index);
    let status = resolution.status_source(index);
    let (requests, spend_match) = if let Some(matched) = resolution.call_match(index) {
        (matched.requests.clone(), Some(matched.state))
    } else {
        (resolution.requests(index).complete_requests(), None)
    };
    let spend = requests
        .as_ref()
        .and_then(|requests| request_cost(requests));
    let spend_log_request_id = match (spend_match, requests.as_deref()) {
        (Some(SpendMatch::Matched), Some([request])) => Some(request.request_id.clone()),
        _ => None,
    };
    Span {
        span_id: row.span_id.clone(),
        parent_span_id: optional(&row.parent_span_id),
        name: row.name.clone(),
        kind: resolution.kind(index),
        agent: row.agent.clone(),
        framework: row.framework.clone(),
        start_offset_ms: (i128::from(row.start_ns) - i128::from(trace_start_ns)) as f64
            / NANOS_PER_MS,
        duration_ms: row.duration_ns as f64 / NANOS_PER_MS,
        status: status.status,
        error: optional(&status.status_message),
        error_truncated: status.error_truncated,
        input_preview: row.input_preview.clone(),
        model: optional(model_label(row)),
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        litellm_request_id: optional(&row.litellm_request_id),
        spend,
        spend_log_request_id,
        spend_match,
    }
}

fn agents(resolution: &Resolution<'_>, tools: &[(usize, &str, &str)]) -> Vec<AgentNode> {
    let graph = &resolution.graph;
    let mut entries: IndexMap<&str, Vec<usize>> = IndexMap::new();
    for index in (0..graph.rows.len()).filter(|index| resolution.is_agent(*index)) {
        entries
            .entry(agent_label(resolution.row(index)))
            .or_default()
            .push(index);
    }
    let explicit: HashSet<&str> = entries.keys().copied().collect();
    for (index, row) in graph.rows.iter().enumerate() {
        let parent_agent = graph
            .parent(index)
            .map(|parent| graph.rows[parent].agent.as_str());
        if !row.agent.is_empty()
            && !explicit.contains(row.agent.as_str())
            && parent_agent != Some(row.agent.as_str())
        {
            entries.entry(&row.agent).or_default().push(index);
        }
    }
    let calls: Vec<(&str, Option<Requests<'_>>)> = resolution
        .model_calls
        .iter()
        .map(|call| (resolution.owner(*call), resolution.call_requests(*call)))
        .collect();
    entries
        .into_iter()
        .map(|(name, spans)| {
            let parent_agent = graph.ancestors(spans[0]).into_iter().find_map(|ancestor| {
                let label = agent_label(resolution.row(ancestor));
                (resolution.is_agent(ancestor) && label != name).then(|| label.to_owned())
            });
            let owned_calls: Vec<Option<Requests<'_>>> = calls
                .iter()
                .filter(|(owner, _)| *owner == name)
                .map(|(_, requests)| requests.clone())
                .collect();
            let priced = total(&owned_calls);
            AgentNode {
                name: name.to_owned(),
                parent_agent,
                invocations: spans.len() as u64,
                llm_calls: owned_calls.len() as u64,
                tool_calls: tools
                    .iter()
                    .filter(|(index, _, _)| resolution.owner(*index) == name)
                    .count() as u64,
                duration_ms: spans
                    .iter()
                    .map(|span| graph.rows[*span].duration_ns)
                    .sum::<u64>() as f64
                    / NANOS_PER_MS,
                spend: priced.spend,
                priced_calls: priced.priced_calls,
            }
        })
        .collect()
}

pub fn iso_time(ms: i64) -> String {
    let instant = OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH);
    let fraction = match instant.millisecond() {
        0 => String::new(),
        millis => format!(".{millis:03}000"),
    };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{fraction}+00:00",
        instant.year(),
        u8::from(instant.month()),
        instant.day(),
        instant.hour(),
        instant.minute(),
        instant.second(),
    )
}

fn source(row: &TraceSpansRow) -> Option<RunSource> {
    row.source_url.starts_with("https://").then(|| RunSource {
        kind: serde_json::from_value(serde_json::Value::from(row.source_type.as_str()))
            .unwrap_or(RunSourceType::Custom),
        url: row.source_url.clone(),
        title: row.source_title.clone(),
        user: row.source_user.clone(),
    })
}

fn sorted_unique<'a>(values: impl Iterator<Item = &'a str>) -> Vec<String> {
    values
        .filter(|value| !value.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect()
}

fn prompt_cache(resolution: &Resolution<'_>) -> Option<TracePromptCache> {
    let mut usage = PromptCacheUsage::default();
    for call in &resolution.model_calls {
        let row = resolution.row(*call);
        if row.cache_read_tokens.is_none() && row.cache_write_tokens.is_none() {
            continue;
        }
        let read = row.cache_read_tokens.unwrap_or_default();
        let write = row.cache_write_tokens.unwrap_or_default();
        if row.input_tokens == 0 || u64::from(read) + u64::from(write) > u64::from(row.input_tokens)
        {
            continue;
        }
        usage.input_tokens += u64::from(row.input_tokens);
        usage.read_tokens += u64::from(read);
        usage.write_tokens += u64::from(write);
    }
    let grouped_session = resolution
        .graph
        .rows
        .iter()
        .any(|row| !row.original_trace_id.is_empty());
    let trace = (usage.input_tokens > 0).then_some(usage);
    (grouped_session || trace.is_some()).then_some(TracePromptCache {
        trace,
        session: None,
        has_session: grouped_session,
        grouped_session,
    })
}

pub fn resolve_trace(
    trace_id: &str,
    trace_ref: &str,
    rows: &[TraceSpansRow],
    spend: &[SpendRow],
) -> Option<Trace> {
    let first = rows.first()?;
    let resolution = Resolution::new(rows, spend);
    let trace_start_ns = rows.iter().map(|row| row.start_ns).min()?;
    let trace_end_ns = rows
        .iter()
        .map(|row| i128::from(row.start_ns) + i128::from(row.duration_ns))
        .max()?;
    let spans: Vec<Span> = (0..rows.len())
        .map(|index| span(&resolution, index, trace_start_ns))
        .collect();
    let root = (0..rows.len())
        .find(|index| resolution.graph.is_root(*index))
        .unwrap_or_default();
    let native = resolution.unique_tools();
    let mut ids: HashSet<&str> = native
        .iter()
        .map(|index| rows[*index].tool_call_id.as_str())
        .collect();
    let mut tools: Vec<_> = native
        .iter()
        .map(|index| {
            (
                *index,
                rows[*index].name.as_str(),
                rows[*index].input_preview.as_str(),
            )
        })
        .collect();
    for index in &resolution.model_calls {
        for (id, name, args) in &rows[*index].requested_tools {
            if !id.is_empty() && !name.is_empty() && ids.insert(id) {
                tools.push((*index, name, args));
            }
        }
    }
    let agents = agents(&resolution, &tools);
    let calls = &resolution.model_calls;
    let counted: Vec<&TraceSpansRow> = if calls.is_empty() {
        rows.iter().collect()
    } else {
        calls.iter().map(|call| &rows[*call]).collect()
    };
    let priced = total(
        &calls
            .iter()
            .map(|call| resolution.call_requests(*call))
            .collect::<Vec<_>>(),
    );
    let first_input = spans
        .iter()
        .zip(rows)
        .enumerate()
        .filter(|(_, (span, _))| {
            !span.input_preview.is_empty()
                && matches!(span.kind, ObservationType::Agent | ObservationType::Llm)
        })
        .min_by_key(|(index, (_, row))| (row.start_ns, *index))
        .map(|(_, (span, _))| span.input_preview.clone())
        .unwrap_or_default();
    let turns: Vec<usize> = (0..rows.len())
        .filter(|index| {
            rows[*index].parent_span_id.is_empty()
                && spans[*index].kind == ObservationType::Agent
                && spans[*index].framework == CLAUDE_CODE_FRAMEWORK
        })
        .collect();
    let turn_input = turns
        .iter()
        .min_by_key(|index| (rows[**index].start_ns, **index))
        .and_then(|index| optional(&spans[*index].input_preview));
    let last_reply = rows
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row.name == CLAUDE_CODE_REPLY
                && !row.reply_preview.is_empty()
                && turns
                    .iter()
                    .any(|turn| rows[*turn].span_id == row.parent_span_id)
        })
        .max_by_key(|(index, row)| (row.start_ns, *index))
        .or_else(|| {
            // A plugin that rebuilds turns from a transcript records the reply on the turn itself.
            rows.iter()
                .enumerate()
                .filter(|(index, row)| {
                    row.parent_span_id.is_empty()
                        && spans[*index].kind == ObservationType::Agent
                        && !row.reply_preview.is_empty()
                })
                .max_by_key(|(index, row)| (row.start_ns, *index))
        })
        .or_else(|| {
            // Claude Code sessions make side calls whose text is not the session's reply.
            turns
                .is_empty()
                .then(|| {
                    calls
                        .iter()
                        .map(|call| (*call, &rows[*call]))
                        .filter(|(_, row)| !row.reply_preview.is_empty())
                        .max_by_key(|(index, row)| (row.start_ns, *index))
                })
                .flatten()
        })
        .map(|(_, row)| row.reply_preview.clone())
        .unwrap_or_default();
    let summary = TraceSummary {
        resolution_limited: false,
        trace_id: trace_id.to_owned(),
        trace_ref: trace_ref.to_owned(),
        name: spans[root].name.clone(),
        service: first.service.clone(),
        owner: resolved_owner(rows),
        git: resolved_git(rows),
        agent_names: agents
            .iter()
            .map(|agent| agent.name.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect(),
        frameworks: sorted_unique(spans.iter().map(|span| span.framework.as_str())),
        prompt_configs: rows
            .iter()
            .filter_map(|row| {
                let version = row.config_version.parse::<u32>().ok()?;
                (!row.config_id.is_empty() && version > 0).then(|| TracePromptConfig {
                    id: row.config_id.clone(),
                    version,
                })
            })
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect(),
        input_preview: turn_input
            .or_else(|| optional(&spans[root].input_preview))
            .unwrap_or(first_input),
        output_preview: last_reply,
        outcomes: super::outcomes::detect(rows),
        task_types: super::task_types::detect(tools.iter().map(|(_, name, input)| (*name, *input))),
        start_time: iso_time(trace_start_ns.div_euclid(1_000_000)),
        last_activity_time: iso_time(trace_end_ns.div_euclid(1_000_000) as i64),
        duration_ms: (trace_end_ns - i128::from(trace_start_ns)) as f64 / NANOS_PER_MS,
        status: spans[root].status,
        span_count: spans.len() as u64,
        agent_count: agents.len() as u64,
        agent_invocations: agents.iter().map(|agent| agent.invocations).sum(),
        llm_calls: calls.len() as u64,
        tool_calls: tools.len() as u64,
        error_count: rows
            .iter()
            .filter(|span| span.status == SpanStatus::Error)
            .map(|span| {
                if span.framework == CLAUDE_CODE_FRAMEWORK && !span.tool_call_id.is_empty() {
                    ("claude-tool", span.tool_call_id.as_str())
                } else {
                    ("span", span.span_id.as_str())
                }
            })
            .collect::<BTreeSet<_>>()
            .len() as u64,
        input_tokens: counted.iter().map(|row| u64::from(row.input_tokens)).sum(),
        output_tokens: counted.iter().map(|row| u64::from(row.output_tokens)).sum(),
        models: sorted_unique(calls.iter().map(|call| model_label(&rows[*call]))),
        spend: priced.spend,
        priced_calls: priced.priced_calls,
        source: source(&rows[root]).or_else(|| {
            rows.iter()
                .filter_map(|row| Some((row.start_ns, source(row)?)))
                .min_by_key(|(start_ns, _)| *start_ns)
                .map(|(_, source)| source)
        }),
    };
    Some(Trace {
        gateway_spend_pending: resolution.gateway_spend_pending(),
        summary,
        agents,
        spans,
        prompt_cache: prompt_cache(&resolution),
        next_cursor: None,
    })
}

fn trace_owner(
    user_id: &str,
    user_email: &str,
    key_alias: &str,
    api_key_hash: &str,
    team_id: &str,
) -> Option<TraceOwner> {
    (!user_id.is_empty()
        || !user_email.is_empty()
        || !key_alias.is_empty()
        || !api_key_hash.is_empty()
        || !team_id.is_empty())
    .then(|| TraceOwner {
        user_id: user_id.to_owned(),
        user_email: user_email.to_owned(),
        key_alias: key_alias.to_owned(),
        api_key_hash: api_key_hash.to_owned(),
        team_id: team_id.to_owned(),
    })
}

fn resolved_owner(rows: &[TraceSpansRow]) -> Option<TraceOwner> {
    let first = rows.first()?;
    let same_key = |row: &TraceSpansRow| {
        row.api_key_hash == first.api_key_hash && row.team_id == first.team_id
    };
    if !rows.iter().all(same_key) {
        return None;
    }
    let same_user = rows.iter().all(|row| row.user_id == first.user_id);
    let key_alias = rows
        .iter()
        .filter(|row| !row.key_alias.is_empty())
        .max_by_key(|row| (row.start_ns, row.key_alias.as_str()))
        .map_or("", |row| row.key_alias.as_str());
    let user_email = rows
        .iter()
        .filter(|row| same_user && !first.user_id.is_empty() && !row.user_email.is_empty())
        .max_by_key(|row| (row.start_ns, row.user_email.as_str()))
        .map_or("", |row| row.user_email.as_str());
    trace_owner(
        if same_user { &first.user_id } else { "" },
        user_email,
        key_alias,
        &first.api_key_hash,
        &first.team_id,
    )
}

fn resolved_git(rows: &[TraceSpansRow]) -> Option<TraceGit> {
    let latest = |field: fn(&TraceSpansRow) -> &str| {
        rows.iter()
            .filter(|row| !field(row).is_empty())
            .max_by_key(|row| (row.start_ns, field(row)))
            .map_or_else(String::new, |row| field(row).to_owned())
    };
    let git = TraceGit {
        repo_url: latest(|row| &row.git_repo_url),
        branch: latest(|row| &row.git_branch),
        commit_sha: latest(|row| &row.git_commit_sha),
    };
    (!git.repo_url.is_empty() || !git.branch.is_empty() || !git.commit_sha.is_empty())
        .then_some(git)
}

pub fn listed_owner(row: &ListTracesRow) -> Option<TraceOwner> {
    trace_owner(
        &row.user_id,
        &row.user_email,
        &row.key_alias,
        &row.api_key_hash,
        &row.team_id,
    )
}

pub fn listed_summary(row: &ListTracesRow) -> TraceSummary {
    TraceSummary {
        resolution_limited: true,
        trace_id: row.trace_id.clone(),
        trace_ref: row.trace_ref.clone(),
        name: row.name.clone(),
        service: row.service.clone(),
        owner: listed_owner(row),
        git: None,
        agent_names: row.agent_names.clone(),
        frameworks: row.frameworks.clone(),
        prompt_configs: Vec::new(),
        input_preview: row.input_preview.clone(),
        output_preview: String::new(),
        outcomes: Vec::new(),
        task_types: Vec::new(),
        start_time: iso_time(row.start_ms),
        last_activity_time: iso_time(row.start_ms + row.duration_ms),
        duration_ms: row.duration_ms as f64,
        status: row.status,
        span_count: row.span_count,
        agent_count: row.agent_count,
        agent_invocations: if row.agent_invocations == 0 {
            row.agent_count
        } else {
            row.agent_invocations
        },
        llm_calls: row.llm_calls,
        tool_calls: row.tool_calls,
        error_count: row.error_count,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        models: row.models.clone(),
        spend: None,
        priced_calls: 0,
        source: None,
    }
}
