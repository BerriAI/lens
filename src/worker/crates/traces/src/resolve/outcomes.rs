use indexmap::IndexMap;
use serde_json::Value;

use crate::{
    ObservationType, PullRequestState, SpanStatus, TraceOutcome, query::named::TraceSpansRow,
};

const PR_HOST: &str = "https://github.com/";

fn parse_pr(path: &str) -> Option<TraceOutcome> {
    let mut segments = path.splitn(4, '/');
    let (owner, repo) = (segments.next()?, segments.next()?);
    if [owner, repo].into_iter().any(|part| {
        part.is_empty()
            || matches!(part, "." | "..")
            || !part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    }) || segments.next()? != "pull"
    {
        return None;
    }
    let part = segments.next()?;
    let number_end = part.bytes().take_while(u8::is_ascii_digit).count();
    let (number, suffix) = part.split_at(number_end);
    if !suffix.is_empty()
        && !suffix.starts_with(['/', '?', '#', ')', ']', '>', '"', '\'', '\\', ',', ';', '.'])
    {
        return None;
    }
    let number: u32 = number.parse().ok().filter(|number| *number > 0)?;
    let repo = format!("{owner}/{repo}");
    Some(TraceOutcome::Pr {
        url: format!("{PR_HOST}{repo}/pull/{number}"),
        number,
        repo,
        state: None,
    })
}

fn links(output: &str) -> impl Iterator<Item = TraceOutcome> + '_ {
    output.match_indices(PR_HOST).filter_map(|(offset, _)| {
        if output[..offset].chars().next_back().is_some_and(|before| {
            !before.is_whitespace() && !matches!(before, '(' | '[' | '<' | '"' | '\'' | '`')
        }) {
            return None;
        }
        parse_pr(output[offset + PR_HOST.len()..].split_whitespace().next()?)
    })
}

fn reported_state(output: &str) -> Option<(TraceOutcome, PullRequestState)> {
    let value: Value = serde_json::from_str(output).ok()?;
    let outcome = parse_pr(value.get("url")?.as_str()?.strip_prefix(PR_HOST)?)?;
    let state = match value.get("state")?.as_str()? {
        "OPEN" if value.get("isDraft").and_then(Value::as_bool) == Some(true) => {
            PullRequestState::Draft
        }
        "OPEN" => PullRequestState::Open,
        "CLOSED" => PullRequestState::Closed,
        "MERGED" => PullRequestState::Merged,
        _ => return None,
    };
    Some((outcome, state))
}

pub(super) fn detect(rows: &[TraceSpansRow]) -> Vec<TraceOutcome> {
    let mut tools: Vec<_> = rows
        .iter()
        .filter(|row| {
            row.kind == ObservationType::Tool
                && row.status != SpanStatus::Error
                && !row.tool_output.is_empty()
        })
        .collect();
    tools.sort_by_key(|row| (row.start_ns, &row.span_id));
    let mut outcomes = IndexMap::new();
    for tool in tools {
        for outcome in links(&tool.tool_output) {
            let TraceOutcome::Pr { repo, number, .. } = &outcome;
            outcomes
                .entry((repo.to_ascii_lowercase(), *number))
                .or_insert(outcome);
        }
        if let Some((mut outcome, reported)) = reported_state(&tool.tool_output) {
            let TraceOutcome::Pr {
                repo,
                number,
                state,
                ..
            } = &mut outcome;
            *state = Some(reported);
            outcomes.insert((repo.to_ascii_lowercase(), *number), outcome);
        }
    }
    outcomes.into_values().collect()
}
