use std::collections::BTreeMap;

use serde_json::Value;

use crate::{TraceTaskKind, TraceTaskType, query::named::TraceSpansRow};

fn shell_task(input: &str) -> Option<TraceTaskKind> {
    let parsed = serde_json::from_str::<Value>(input).ok();
    let command = parsed
        .as_ref()
        .and_then(|data| data.get("command").or_else(|| data.get("cmd")))
        .and_then(Value::as_str)
        .unwrap_or(input);
    let mut words = command.split_whitespace();
    match (words.next()?, words.next(), words.next()) {
        ("gh", Some("pr"), Some("view" | "diff" | "review")) => Some(TraceTaskKind::CodeReview),
        ("gh", Some("pr"), Some("create")) => Some(TraceTaskKind::Implementation),
        ("cargo" | "npm" | "pnpm" | "yarn" | "go", Some("test"), _)
        | ("pytest" | "vitest" | "jest", _, _)
        | ("uv", Some("run"), Some("pytest")) => Some(TraceTaskKind::Testing),
        ("rg" | "grep" | "find", _, _) => Some(TraceTaskKind::Investigation),
        _ => None,
    }
}

fn task(row: &TraceSpansRow) -> Option<TraceTaskKind> {
    match row.name.as_str() {
        "Bash" | "exec_command" => shell_task(&row.input_preview),
        "Edit" | "MultiEdit" | "Write" | "apply_patch" => {
            let documentation = [".md", ".mdx", ".rst"].into_iter().any(|suffix| {
                row.input_preview
                    .split(['"', '\'', ' ', '\n', '\\'])
                    .any(|word| word.ends_with(suffix))
            });
            Some(if documentation {
                TraceTaskKind::Documentation
            } else {
                TraceTaskKind::Implementation
            })
        }
        "Grep" | "Glob" | "WebSearch" => Some(TraceTaskKind::Investigation),
        "TodoWrite" | "update_plan" => Some(TraceTaskKind::Planning),
        _ => None,
    }
}

pub(super) fn detect<'a>(tools: impl Iterator<Item = &'a TraceSpansRow>) -> Vec<TraceTaskType> {
    let mut counts = BTreeMap::new();
    for kind in tools.filter_map(task) {
        *counts.entry(kind).or_insert(0) += 1;
    }
    let mut types: Vec<_> = counts
        .into_iter()
        .map(|(kind, count)| TraceTaskType { kind, count })
        .collect();
    types.sort_by_key(|task| (std::cmp::Reverse(task.count), task.kind));
    types
}
