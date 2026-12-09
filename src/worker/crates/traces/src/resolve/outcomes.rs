use indexmap::IndexMap;
use serde_json::Value;

use crate::{
    ObservationType, PullRequestRelation, PullRequestState, SpanStatus, TraceOutcome,
    query::named::TraceSpansRow,
};

use super::task_types::shell_command;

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
        relation: PullRequestRelation::Referenced,
        state: None,
        merged_at: None,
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

fn reported_state(value: &Value) -> Option<PullRequestState> {
    Some(match value.get("state")?.as_str()? {
        "OPEN" if value.get("isDraft").and_then(Value::as_bool) == Some(true) => {
            PullRequestState::Draft
        }
        "OPEN" => PullRequestState::Open,
        "CLOSED" => PullRequestState::Closed,
        "MERGED" => PullRequestState::Merged,
        _ => return None,
    })
}

fn output_body(output: &str) -> std::borrow::Cow<'_, str> {
    if let Ok(value) = serde_json::from_str::<Value>(output)
        && let Some(body) = value
            .get("content")
            .or_else(|| value.get("output"))
            .and_then(Value::as_str)
    {
        return std::borrow::Cow::Owned(body.to_owned());
    }
    std::borrow::Cow::Borrowed(output)
}

fn explicit_pr(target: &str, args: &[&str]) -> Option<TraceOutcome> {
    let target = target.trim_matches(['\'', '"']);
    if let Some(path) = target.strip_prefix(PR_HOST) {
        return parse_pr(path);
    }
    let repo = args.windows(2).find_map(|pair| match pair {
        ["--repo" | "-R", repo] => Some(repo.trim_matches(['\'', '"'])),
        _ => None,
    })?;
    let number = target.parse::<u32>().ok()?;
    parse_pr(&format!("{repo}/pull/{number}"))
}

fn merge(outcomes: &mut IndexMap<(String, u32), TraceOutcome>, outcome: TraceOutcome) {
    let TraceOutcome::Pr {
        repo,
        number,
        relation,
        state,
        ..
    } = &outcome;
    outcomes
        .entry((repo.to_ascii_lowercase(), *number))
        .and_modify(|old| {
            let TraceOutcome::Pr {
                relation: old_relation,
                state: old_state,
                ..
            } = old;
            *old_relation = (*old_relation).max(*relation);
            if state.is_some() {
                *old_state = *state;
            }
        })
        .or_insert(outcome);
}

fn pushed_branches(output: &str) -> impl Iterator<Item = (&str, &str)> {
    let repo = output.lines().find_map(|line| {
        let remote = line.strip_prefix("To ")?;
        remote
            .strip_prefix(PR_HOST)
            .or_else(|| remote.strip_prefix("git@github.com:"))
            .map(|path| path.trim_end_matches(".git"))
    });
    output.lines().filter_map(move |line| {
        let (_, branch) = line.split_once(" -> ")?;
        let branch = branch.trim();
        (!branch.is_empty() && !line.trim_start().starts_with(['!', '-', '=']))
            .then_some((repo?, branch.trim_start_matches("refs/heads/")))
    })
}

pub(super) fn detect(rows: &[TraceSpansRow]) -> Vec<TraceOutcome> {
    let mut tools: Vec<_> = rows
        .iter()
        .filter(|row| row.kind == ObservationType::Tool && row.status != SpanStatus::Error)
        .collect();
    tools.sort_by_key(|row| (row.start_ns, &row.span_id));
    let mut outcomes = IndexMap::new();
    let mut heads = Vec::new();
    let mut pushes = Vec::new();
    for tool in tools {
        let output = output_body(&tool.tool_output);
        for outcome in links(&output) {
            merge(&mut outcomes, outcome);
        }
        if let Ok(value) = serde_json::from_str::<Value>(&output)
            && let Some(mut outcome) = value
                .get("url")
                .and_then(Value::as_str)
                .and_then(|url| parse_pr(url.strip_prefix(PR_HOST)?))
        {
            let TraceOutcome::Pr {
                repo,
                number,
                state,
                ..
            } = &mut outcome;
            *state = reported_state(&value);
            if let Some(head) = value.get("headRefName").and_then(Value::as_str) {
                heads.push((repo.to_ascii_lowercase(), *number, head.to_owned()));
            }
            merge(&mut outcomes, outcome);
        }
        if !matches!(tool.name.as_str(), "Bash" | "exec_command") || tool.status != SpanStatus::Ok {
            continue;
        }
        let command = shell_command(&tool.input_preview);
        if command.contains([';', '\n', '|', '&', '`']) {
            continue;
        }
        let args: Vec<_> = command.split_whitespace().collect();
        let (outcome, evidence) = match args.as_slice() {
            ["gh", "pr", "create", ..] => (
                output.lines().rev().find_map(|line| {
                    let line = line.trim();
                    let outcome = parse_pr(line.strip_prefix(PR_HOST)?)?;
                    let TraceOutcome::Pr { url, .. } = &outcome;
                    (line == url).then_some(outcome)
                }),
                PullRequestRelation::Created,
            ),
            ["gh", "pr", "review" | "diff" | "checkout", target, ..] => {
                (explicit_pr(target, &args), PullRequestRelation::Reviewed)
            }
            ["git", "push", ..] => {
                pushes.extend(
                    pushed_branches(&output)
                        .map(|(repo, branch)| (repo.to_ascii_lowercase(), branch.to_owned())),
                );
                continue;
            }
            _ => continue,
        };
        if let Some(mut outcome) = outcome {
            let TraceOutcome::Pr { relation, .. } = &mut outcome;
            *relation = evidence;
            merge(&mut outcomes, outcome);
        }
    }
    for (repo, number, head) in heads {
        if pushes.contains(&(repo.clone(), head))
            && let Some(TraceOutcome::Pr { relation, .. }) = outcomes.get_mut(&(repo, number))
        {
            *relation = (*relation).max(PullRequestRelation::Pushed);
        }
    }
    outcomes.into_values().collect()
}
