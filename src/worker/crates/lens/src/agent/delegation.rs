use futures_util::{StreamExt, future::BoxFuture, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    sync::atomic::{AtomicBool, Ordering},
};

use crate::{Error, activity::Tracker, evidence::Workspace, wire};

pub(super) const INSTRUCTIONS: &str = "You may investigate directly with the evidence and Python tools, or delegate focused work. Choose the division of work yourself. A delegate call contains tasks, each with a short, readable title for report progress, complete instructions, and optional execution_ids. Write the title as an action, such as 'Check setup costs and counterexamples'; keep the detailed directions in instructions. An empty execution_ids list gives that subagent the whole selected sample. Multiple tasks run concurrently within the shared worker and spending limits; there is no fixed number of subagents or one-reviewer-per-session rule. Delegate independent questions or bounded evidence sets when that helps, and avoid duplicating the same broad investigation across subagents. Each subagent can read, search, compute over original evidence, and return findings with verified quotations. Its full findings and a history reference return to you. The history preserves exact assignment/check instructions, model messages, working notes, tool outputs, final responses, and errors on disk. Findings are not the subagent's entire evidence: use action=subagent_history with its history_id to inspect underlying aggregates, counts, denominators, coverage, counterexamples, and reasoning needed for your synthesis. Use the returned history.turn_index to locate tool_results and model_response entries first, or history.request to read everything. Read a chosen entry with turn_start equal to its turn and turn_end equal to turn plus one. Set include_initial=true to recover the original instructions. Follow next_request until the needed context is recovered. Pages have stable turn and character offsets; narrow turn_start/turn_end to revisit a specific operation. Preserve population measurements and denominators in your final findings rather than reducing them to individual quoted examples. You remain responsible for comparing findings, checking competing explanations, and answering the original question. All model calls, including subagents, share the report's spending limit. Do not invent evidence coverage or assume every session was inspected because it was available.";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Delegate,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    action: Action,
    tasks: Vec<Task>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Task {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    instructions: String,
    #[serde(default)]
    execution_ids: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum HistoryAction {
    SubagentHistory,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct HistoryRequest {
    action: HistoryAction,
    history_id: String,
    #[serde(default)]
    turn_start: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn_end: Option<u64>,
    #[serde(default)]
    char_start: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    char_end: Option<u64>,
    #[serde(default)]
    include_initial: bool,
}

impl HistoryRequest {
    fn from_evidence(history_id: &str, request: &wire::EvidenceRequest) -> Self {
        Self {
            action: HistoryAction::SubagentHistory,
            history_id: history_id.into(),
            turn_start: request.turn_start,
            turn_end: request.turn_end,
            char_start: request.char_start,
            char_end: request.char_end,
            include_initial: request.include_initial,
        }
    }
}

pub(super) async fn history(
    report: &super::ReportState,
    request: &HistoryRequest,
    characters: u64,
) -> Result<Value, Error> {
    let journal = report
        .histories
        .lock()
        .map_err(|_| Error::Unavailable)?
        .get(&request.history_id)
        .cloned();
    let Some(journal) = journal else {
        return Ok(
            json!({"request": request, "error": "Unknown subagent history_id. Use the history reference returned by delegate."}),
        );
    };
    let evidence: wire::EvidenceRequest = serde_json::from_value(json!({
        "action": "history", "turn_start": request.turn_start, "turn_end": request.turn_end,
        "char_start": request.char_start, "char_end": request.char_end, "include_initial": request.include_initial,
    }))?;
    let mut reply = journal.page(&evidence, characters).await?;
    for key in ["request", "next_request"] {
        if let Some(value) = reply.get_mut(key).filter(|value| !value.is_null()) {
            let evidence = serde_json::from_value(value.clone())?;
            *value = serde_json::to_value(HistoryRequest::from_evidence(
                &request.history_id,
                &evidence,
            ))?;
        }
    }
    reply["history_id"] = json!(request.history_id);
    Ok(reply)
}

pub(super) fn schema(mut contract: Value, enabled: bool) -> Result<Value, Error> {
    if enabled {
        contract
            .pointer_mut("/properties/tools/items/anyOf")
            .and_then(Value::as_array_mut)
            .ok_or(Error::InvalidRequest)?
            .extend([json!({
                "type": "object", "additionalProperties": false,
                "required": ["action", "tasks"],
                "properties": {
                    "action": {"type": "string", "const": "delegate"},
                    "tasks": {"type": "array", "minItems": 1, "items": {
                        "type": "object", "additionalProperties": false,
                        "required": ["instructions", "execution_ids"],
                        "properties": {
                            "title": {"type": "string", "minLength": 1, "description": "Short action title shown in report progress. Keep detailed directions in instructions."},
                            "instructions": {"type": "string", "minLength": 1},
                            "execution_ids": {"type": "array", "items": {"type": "string"}}
                        }
                    }}
                }
            }), json!({
                "type": "object", "additionalProperties": false,
                "required": ["action", "history_id"],
                "description": "Read a retained subagent history, including exact instructions, tool outputs, working notes, and final response. Follow next_request for complete context; offsets remain stable. Use it to recover aggregates, denominators and counterexamples omitted from findings.",
                "properties": {
                    "action": {"type": "string", "const": "subagent_history"},
                    "history_id": {"type": "string", "minLength": 1},
                    "turn_start": {"type": "integer", "minimum": 0},
                    "turn_end": {"type": "integer", "minimum": 0},
                    "char_start": {"type": "integer", "minimum": 0},
                    "char_end": {"type": "integer", "minimum": 0},
                    "include_initial": {"type": "boolean"}
                }
            })]);
    }
    Ok(contract)
}

fn selected(workspace: &Workspace, task: &Task) -> Result<Vec<wire::Execution>, Error> {
    if task.instructions.trim().is_empty() {
        return Err(Error::InvalidRequest);
    }
    let selected: BTreeSet<_> = task.execution_ids.iter().collect();
    if selected.iter().any(|id| {
        !workspace
            .executions
            .iter()
            .any(|execution| &execution.id == *id)
    }) {
        return Err(Error::InvalidRequest);
    }
    Ok(workspace
        .executions
        .iter()
        .filter(|execution| selected.is_empty() || selected.contains(&execution.id))
        .cloned()
        .collect())
}

pub(super) fn run<'a>(
    claim: &'a wire::Claim,
    workspace: &'a Workspace,
    request: &'a Request,
    report: Option<&'a super::ReportState>,
) -> BoxFuture<'a, Result<Value, Error>> {
    Box::pin(async move {
        if request.tasks.is_empty() {
            return Err(Error::InvalidRequest);
        }
        let assignments = request
            .tasks
            .iter()
            .map(|task| selected(workspace, task))
            .collect::<Result<Vec<_>, _>>()?;
        let concurrency = (claim.job.settings.concurrency.get() as usize).clamp(1, 16);
        let stopping = AtomicBool::new(false);
        let stopping = &stopping;
        let outcomes: Vec<Result<(usize, Value), Error>> = stream::iter(
            request.tasks.iter().cloned().zip(assignments).enumerate().map(
                |(index, (task, executions))| async move {
                    if stopping.load(Ordering::SeqCst) {
                        return Err(Error::ReportBudgetExceeded);
                    }
                    let mut child_workspace = workspace.clone();
                    child_workspace.executions = executions;
                    child_workspace.reviews.retain(|review| {
                        child_workspace
                            .executions
                            .iter()
                            .any(|execution| execution.id == review.execution_id)
                    });
                    let ids: Vec<_> = child_workspace
                        .executions
                        .iter()
                        .map(|execution| execution.id.clone())
                        .collect();
                    let history_id = format!("delegate:{}", uuid::Uuid::new_v4());
                    let tracker = Tracker::start(
                        &workspace.client,
                        history_id.clone(),
                        wire::ActivityPhase::Investigate,
                        task.title
                            .as_deref()
                            .map(str::trim)
                            .filter(|title| !title.is_empty())
                            .unwrap_or(&task.instructions)
                            .to_owned(),
                        ids.clone(),
                    )
                    .await?;
                    let result = super::run_inner::<wire::Findings>(
                        claim,
                        &child_workspace,
                        super::Assignment {
                            stage: "report_subagent",
                            task: task.instructions.clone(),
                            purpose: wire::ModelRequestPurpose::Investigate,
                            supplied: json!({"assignment": task.instructions, "execution_ids": ids}),
                        },
                        &tracker,
                        false,
                        report,
                        Some(&history_id),
                    )
                    .await;
                    let finished = if result.is_ok() {
                        tracker.finish().await
                    } else {
                        tracker.stop().await
                    };
                    let mut value = match result {
                        Ok(findings) => json!({"task": index, "execution_ids": ids, "result": findings}),
                        Err(Error::ReportBudgetExceeded) => {
                            stopping.store(true, Ordering::SeqCst);
                            return Err(Error::ReportBudgetExceeded);
                        }
                        Err(error) if error.is_control_failure() => return Err(error),
                        Err(error) => json!({"task": index, "execution_ids": ids, "error": error.to_string()}),
                    };
                    if let Some(report) = report {
                        let histories = report.histories.lock().map_err(|_| Error::Unavailable)?;
                        if let Some(journal) = histories.get(&history_id) {
                            value["history"] = json!({
                                "history_id": history_id, "total_turns": journal.turns.len(),
                                "turn_index": journal.entry_kinds.iter().zip(&journal.turns).enumerate().map(|(turn, (kind, characters))| json!({"turn": turn, "kind": kind, "characters": characters})).collect::<Vec<_>>(),
                                "request": {"action": "subagent_history", "history_id": history_id, "include_initial": true},
                            });
                        }
                    }
                    finished?;
                    Ok((index, value))
                },
            ),
        )
        .buffer_unordered(concurrency)
        .collect()
        .await;
        let mut results = outcomes.into_iter().collect::<Result<Vec<_>, _>>()?;
        results.sort_unstable_by_key(|(index, _)| *index);
        let inspected = results
            .iter()
            .any(|(_, value)| value.get("result").is_some());
        let mut reply = json!({"request": request, "subagents": results.into_iter().map(|(_, value)| value).collect::<Vec<_>>()});
        if !inspected {
            reply["error"] = json!(
                "No subagent completed an evidence-backed analysis. Inspect the returned errors and continue with the original evidence tools."
            );
        }
        Ok(reply)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::{JobBackend, JobClient};
    use lens_analysis::ResponseSchema;
    use rstest::{fixture, rstest};
    use std::{
        collections::BTreeMap,
        sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };
    use tokio::sync::Semaphore;

    #[derive(Clone, Copy, Default)]
    enum Preload {
        #[default]
        Complete,
        Truncated,
        Unavailable,
    }

    struct Backend {
        sample: wire::Sample,
        models: AtomicUsize,
        reads: AtomicUsize,
        budget_after: AtomicUsize,
        labels: Mutex<BTreeMap<String, String>>,
        instructions: Mutex<BTreeMap<String, String>>,
        population_guidance: Mutex<BTreeSet<String>>,
        history_test: AtomicBool,
        provisional_tool_result: AtomicBool,
        direct_report: AtomicBool,
        preload: Preload,
        child_failure: AtomicUsize,
        history_pages: AtomicUsize,
        history_text: Mutex<String>,
        delegated_findings: Mutex<Value>,
    }

    const TASK_TITLE: &str = "Check setup costs and counterexamples";
    const TASK_INSTRUCTIONS: &str = "Compare repeated setup across the selected sessions, inspect the commands that prepared local dependencies, verify the outcome, and check counterexamples before proposing a change.";

    fn execution(id: &str) -> wire::Execution {
        serde_json::from_value(json!({"id": id, "trace_id": id, "trace_ref": id,
            "team_id": "", "source": "traces", "name": id, "service": "coding",
            "start_time": "2026-11-30T00:00:00Z", "span_count": 1,
            "root_seen": true, "metadata": []}))
        .unwrap()
    }

    fn findings(id: &str) -> Value {
        json!({"findings": [{"kind": "pattern", "title": "Inspect the failed command",
            "description": "The recorded command failed before recovery.",
            "limitation": "", "priority": "medium",
            "check_id": "report", "suggestion": "Inspect the command before retrying.",
            "evidence": [{"execution_id": id, "span_id": "span", "quote": "Command failed before recovery.", "role": "support"}]}]})
    }

    impl JobBackend for Backend {
        fn query<'a>(
            &'a self,
            _ids: &'a [String],
            sql: &'a str,
        ) -> BoxFuture<'a, Result<Value, Error>> {
            Box::pin(async move {
                if sql == "interrupt" {
                    return Err(Error::ReportBudgetExceeded);
                }
                Ok(
                    json!({"rows": [{"matched": 37, "denominator": 100, "aggregate_sentinel": "child-only aggregate"}]}),
                )
            })
        }

        fn sample(&self) -> BoxFuture<'_, Result<wire::Sample, Error>> {
            Box::pin(async { Ok(self.sample.clone()) })
        }
        fn reviews(&self) -> BoxFuture<'_, Result<Vec<wire::Review>, Error>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn content<'a>(
            &'a self,
            id: &'a str,
            _cursor: &'a str,
            offset: usize,
        ) -> BoxFuture<'a, Result<wire::ExecutionContent, Error>> {
            Box::pin(async move {
                let read = self.reads.fetch_add(1, Ordering::SeqCst);
                if matches!(self.preload, Preload::Unavailable) && id == "b" && read == 1 {
                    return Err(Error::EvidenceUnavailable);
                }
                let truncated =
                    matches!(self.preload, Preload::Truncated) && id == "b" && offset == 1;
                let quote = "Command failed before recovery.";
                let content = if truncated {
                    format!("{quote:8000}")
                } else {
                    quote.into()
                };
                let execution = self
                    .sample
                    .executions
                    .iter()
                    .find(|execution| execution.id == id)
                    .unwrap()
                    .clone();
                Ok(wire::ExecutionContent {
                    execution,
                    next_cursor: None,
                    partial: false,
                    parts: vec![wire::TracePart {
                        execution_id: id.into(),
                        span_id: "span".into(),
                        parent_span_id: String::new(),
                        name: "command".into(),
                        kind: "tool".into(),
                        start_time: String::new(),
                        end_time: String::new(),
                        content,
                        truncated,
                    }],
                })
            })
        }
        fn model<'a>(
            &'a self,
            request: &'a wire::ModelRequest,
            schema: Option<ResponseSchema<'a>>,
        ) -> BoxFuture<'a, Result<wire::ModelResult, Error>> {
            Box::pin(async move {
                let call = self.models.fetch_add(1, Ordering::SeqCst);
                if call >= self.budget_after.load(Ordering::SeqCst) {
                    return Err(Error::ReportBudgetExceeded);
                }
                if schema.is_some_and(|schema| schema.name == "Checkpoint") {
                    return Ok(wire::ModelResult {
                        content: json!({"working_notes": "compacted notes"}).to_string(),
                        context_exceeded: false,
                        cost: 0.01,
                        finish_reason: None,
                        refusal: None,
                    });
                }
                let prompt: Value = serde_json::from_str(&request.prompt).unwrap();
                let latest: Value =
                    serde_json::from_str(&request.messages.last().unwrap().content).unwrap();
                let turn = if self.child_failure.load(Ordering::SeqCst) == 3
                    && prompt["stage"] == "report_subagent"
                    && request
                        .messages
                        .iter()
                        .any(|message| message.content.contains("tool_results"))
                {
                    json!({"malformed": "repair sentinel"})
                } else if self.direct_report.load(Ordering::SeqCst) {
                    let parts: Vec<wire::TracePart> =
                        serde_json::from_value(latest["initial_evidence"].clone()).unwrap();
                    let executions: BTreeSet<_> = parts
                        .iter()
                        .map(|part| part.execution_id.as_str())
                        .collect();
                    assert_eq!(executions, BTreeSet::from(["a", "b"]));
                    let mut result = findings("a");
                    result["findings"][0]["evidence"] =
                        json!(parts.iter().map(|part| {
                        json!({"execution_id": part.execution_id, "span_id": part.span_id,
                            "quote": part.content, "role": "support"})
                    }).collect::<Vec<_>>());
                    json!({"tools": [], "checkpoint": null, "result": result})
                } else if self.history_test.load(Ordering::SeqCst) {
                    self.history_turn(&prompt, &latest)?
                } else if prompt["stage"] == "report_subagent" {
                    let id = prompt["execution_ids"][0].as_str().unwrap();
                    let system: Value = serde_json::from_str(&request.messages[0].content).unwrap();
                    if system["checks"][0]["instruction"]
                        .as_str()
                        .is_some_and(|instruction| {
                            instruction.contains(include_str!("../reports/scope.md"))
                        })
                    {
                        self.population_guidance.lock().unwrap().insert(id.into());
                    }
                    self.instructions
                        .lock()
                        .unwrap()
                        .insert(id.into(), system["task"].as_str().unwrap().into());
                    if latest.get("tool_results").is_none() {
                        json!({"tools": [{"action": "read", "execution_id": id, "span_ids": ["span"], "char_end": 8000}], "checkpoint": null, "result": null})
                    } else {
                        json!({"tools": [], "checkpoint": null, "result": findings(id)})
                    }
                } else if latest.get("tool_results").is_none() {
                    if !matches!(self.preload, Preload::Complete) {
                        assert_eq!(latest["initial_evidence"], json!([]));
                    }
                    let result = if self.provisional_tool_result.load(Ordering::SeqCst) {
                        findings("b")
                    } else {
                        Value::Null
                    };
                    json!({"tools": [{"action": "delegate", "tasks": [
                        {"title": TASK_TITLE, "instructions": TASK_INSTRUCTIONS, "execution_ids": ["a"]},
                        {"instructions": TASK_INSTRUCTIONS, "execution_ids": ["b"]}
                    ]}], "checkpoint": null, "result": result})
                } else {
                    let findings: Vec<_> = latest["tool_results"][0]["subagents"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .flat_map(|child| child["result"]["findings"].as_array().unwrap().clone())
                        .collect();
                    json!({"tools": [], "checkpoint": null, "result": {"findings": findings}})
                };
                Ok(wire::ModelResult {
                    content: turn.to_string(),
                    context_exceeded: false,
                    cost: 0.01,
                    finish_reason: None,
                    refusal: None,
                })
            })
        }
        fn progress<'a>(
            &'a self,
            progress: &'a wire::Progress,
        ) -> BoxFuture<'a, Result<(), Error>> {
            Box::pin(async move {
                if let Some(activity) = &progress.activity
                    && activity.id.starts_with("delegate:")
                {
                    self.labels
                        .lock()
                        .unwrap()
                        .insert(activity.execution_ids[0].clone(), activity.label.clone());
                }
                Ok(())
            })
        }
        fn finish<'a>(&'a self, _result: &'a wire::Result) -> BoxFuture<'a, Result<(), Error>> {
            Box::pin(async { Ok(()) })
        }
    }

    impl Backend {
        fn history_turn(&self, prompt: &Value, latest: &Value) -> Result<Value, Error> {
            if prompt["stage"] == "report_subagent" {
                if latest.get("tool_results").is_none() {
                    let mut tools = vec![json!({"action": "query", "sql": "SELECT aggregates"})];
                    if self.child_failure.load(Ordering::SeqCst) == 2 {
                        tools.push(json!({"action": "query", "sql": "interrupt"}));
                    }
                    tools.push(json!({"action": "read", "execution_id": "a", "span_ids": ["span"], "char_end": 8000}));
                    return Ok(
                        json!({"tools": tools, "checkpoint": "child-only working notes: retain the 100-session denominator and counterexamples", "result": null}),
                    );
                }
                if self.child_failure.load(Ordering::SeqCst) == 1 {
                    return Err(Error::TaskContext);
                }
                return Ok(json!({"tools": [], "checkpoint": null, "result": findings("a")}));
            }
            let Some(results) = latest["tool_results"].as_array() else {
                assert!(
                    prompt["delegation_instructions"]
                        .as_str()
                        .unwrap()
                        .contains("Findings are not the subagent's entire evidence")
                );
                return Ok(
                    json!({"tools": [{"action": "delegate", "tasks": [{"instructions": TASK_INSTRUCTIONS, "execution_ids": ["a"]}]}], "checkpoint": null, "result": null}),
                );
            };
            let reply = &results[0];
            if let Some(child) = reply["subagents"]
                .as_array()
                .and_then(|children| children.first())
            {
                assert_eq!(child["result"], findings("a"));
                assert!(!child["result"].to_string().contains("aggregate_sentinel"));
                *self.delegated_findings.lock().unwrap() = child["result"].clone();
                return Ok(
                    json!({"tools": [child["history"]["request"]], "checkpoint": null, "result": null}),
                );
            }
            assert_eq!(reply["request"]["action"], "subagent_history");
            assert!(reply.get("error").is_none());
            self.history_pages.fetch_add(1, Ordering::SeqCst);
            self.history_text
                .lock()
                .unwrap()
                .push_str(reply["excerpt"].as_str().unwrap());
            if !reply["next_request"].is_null() {
                return Ok(
                    json!({"tools": [reply["next_request"]], "checkpoint": null, "result": null}),
                );
            }
            Ok(
                json!({"tools": [], "checkpoint": null, "result": *self.delegated_findings.lock().unwrap()}),
            )
        }
    }

    #[fixture]
    fn backend() -> Arc<Backend> {
        Arc::new(Backend {
            sample: wire::Sample {
                eligible: 2,
                selected: 2,
                executions: vec![execution("a"), execution("b")],
                next_cursor: None,
                next_offset: None,
            },
            models: AtomicUsize::new(0),
            reads: AtomicUsize::new(0),
            budget_after: AtomicUsize::new(usize::MAX),
            labels: Mutex::default(),
            instructions: Mutex::default(),
            population_guidance: Mutex::default(),
            history_test: AtomicBool::new(false),
            provisional_tool_result: AtomicBool::new(false),
            direct_report: AtomicBool::new(false),
            preload: Preload::default(),
            child_failure: AtomicUsize::new(0),
            history_pages: AtomicUsize::new(0),
            history_text: Mutex::default(),
            delegated_findings: Mutex::new(Value::Null),
        })
    }

    #[fixture]
    fn workspace(backend: Arc<Backend>) -> Workspace {
        Workspace::new(
            backend.sample.executions.clone(),
            JobClient::local(backend, 2, Arc::new(Semaphore::new(2))),
        )
    }

    #[fixture]
    fn claim() -> wire::Claim {
        serde_json::from_value(json!({"lens_id":"report", "findings":[], "job":{
            "id":"report", "created_at":"2026-11-30T00:00:00Z", "start":"2026-11-29T00:00:00Z",
            "end":"2026-11-30T00:00:00Z", "revision":0,
            "settings":{"name":"Report", "model":"fixture", "concurrency":2,
                "checks":[{"id":"report", "instruction":include_str!("../reports/scope.md")}]}
        }}))
        .unwrap()
    }

    async fn tracker(workspace: &Workspace) -> Arc<Tracker> {
        Tracker::start(
            &workspace.client,
            "parent".into(),
            wire::ActivityPhase::Investigate,
            "Report".into(),
            vec!["a".into(), "b".into()],
        )
        .await
        .unwrap()
    }

    #[rstest]
    #[tokio::test]
    async fn parent_recovers_complete_child_context_through_model_tool_calls(
        backend: Arc<Backend>,
        claim: wire::Claim,
    ) {
        backend.history_test.store(true, Ordering::SeqCst);
        let workspace = workspace(backend.clone());
        let outcome = super::super::run_delegating(
            &claim,
            &workspace,
            super::super::Assignment {
                stage: "report",
                task: "Compare the population and preserve measurements.".into(),
                purpose: wire::ModelRequestPurpose::Investigate,
                supplied: json!({}),
            },
            tracker(&workspace).await.as_ref(),
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::to_value(outcome.findings).unwrap(),
            findings("a")
        );
        assert_eq!(outcome._histories.len(), 1);
        assert!(backend.history_pages.load(Ordering::SeqCst) > 1);
        let history: Value = serde_json::from_str(&backend.history_text.lock().unwrap()).unwrap();
        assert_eq!(
            history["initial_context"]["instructions"]["task"],
            TASK_INSTRUCTIONS
        );
        assert_eq!(
            history["initial_context"]["instructions"]["checks"][0]["instruction"],
            include_str!("../reports/scope.md")
        );
        let turns = history["turns"].as_array().unwrap();
        let aggregate = turns
            .iter()
            .flat_map(|turn| turn["tool_results"].as_array().into_iter().flatten())
            .filter_map(|result| serde_json::from_str::<Value>(result.as_str()?).ok())
            .find(|result| {
                result["output"]["rows"][0]["aggregate_sentinel"] == "child-only aggregate"
            })
            .unwrap();
        assert_eq!(aggregate["output"]["rows"][0]["matched"], 37);
        assert_eq!(aggregate["output"]["rows"][0]["denominator"], 100);
        let responses: Vec<Value> = turns
            .iter()
            .filter_map(|turn| turn["model_response"]["content"].as_str())
            .map(|content| serde_json::from_str(content).unwrap())
            .collect();
        assert_eq!(
            responses[0]["checkpoint"],
            "child-only working notes: retain the 100-session denominator and counterexamples"
        );
        assert_eq!(responses.last().unwrap()["result"], findings("a"));
    }

    #[rstest]
    #[case::model_error(1, "agent_error")]
    #[case::mid_batch_budget_stop(2, "analysis budget")]
    #[case::invalid_response_repairs(3, "repair sentinel")]
    #[tokio::test]
    async fn child_histories_survive_errors_and_mid_batch_stops(
        backend: Arc<Backend>,
        claim: wire::Claim,
        #[case] failure: usize,
        #[case] expected: &str,
    ) {
        backend.history_test.store(true, Ordering::SeqCst);
        backend.child_failure.store(failure, Ordering::SeqCst);
        let workspace = workspace(backend);
        let state = super::super::ReportState::default();
        let result = super::super::run_inner::<wire::Findings>(
            &claim,
            &workspace,
            super::super::Assignment {
                stage: "report_subagent",
                task: TASK_INSTRUCTIONS.into(),
                purpose: wire::ModelRequestPurpose::Investigate,
                supplied: json!({}),
            },
            tracker(&workspace).await.as_ref(),
            false,
            Some(&state),
            Some("child"),
        )
        .await;
        assert!(result.is_err());
        let request = serde_json::from_value(
            json!({"action": "subagent_history", "history_id": "child", "include_initial": true}),
        )
        .unwrap();
        let reply = history(&state, &request, 1024 * 1024).await.unwrap();
        assert_eq!(
            reply["initial_context"]["instructions"]["task"],
            TASK_INSTRUCTIONS
        );
        assert!(reply.to_string().contains("child-only aggregate"));
        assert!(reply.to_string().contains("child-only working notes"));
        assert!(reply.to_string().contains(expected));
        if failure == 3 {
            assert!(reply.to_string().contains("validation_errors"));
        }
    }

    #[rstest]
    #[tokio::test]
    async fn recorded_compaction_marker_includes_its_new_model_entries(workspace: Workspace) {
        let mut journal = crate::journal::Journal::new(&json!({"assignment": TASK_INSTRUCTIONS}))
            .await
            .unwrap();
        journal
            .record(&json!({"tool_results": ["original aggregate"]}))
            .await
            .unwrap();
        let mut request = crate::model::request(
            wire::ModelRequestPurpose::Investigate,
            json!({"stage": "report_subagent"}),
        )
        .unwrap();
        request.messages = vec![
            crate::model::message(wire::ModelMessageRole::System, "Original instructions"),
            crate::model::message(
                wire::ModelMessageRole::User,
                json!({"journal_turns": 1, "working_notes": "Original notes"}).to_string(),
            ),
        ];
        let messages = crate::model::compact_recorded(
            &workspace.client,
            request,
            journal.turns.len() + 1,
            Some(&mut journal),
        )
        .await
        .unwrap();
        let checkpoint: Value = serde_json::from_str(&messages[1].content).unwrap();
        journal.record(&checkpoint).await.unwrap();
        assert_eq!(checkpoint["journal_turns"], journal.turns.len());
        assert_eq!(checkpoint["resume_history_request"]["turn_start"], 1);
        let page = journal
            .page(
                &serde_json::from_value(json!({"action": "history", "include_initial": true}))
                    .unwrap(),
                16384,
            )
            .await
            .unwrap();
        assert_eq!(page["turns"][0]["tool_results"][0], "original aggregate");
        assert_eq!(
            page["turns"][1]["model_request"]["messages"][0]["content"],
            "Original instructions"
        );
        assert_eq!(
            page["turns"][2]["model_response"]["content"],
            json!({"working_notes": "compacted notes"}).to_string()
        );
        assert_eq!(page["initial_context"]["assignment"], TASK_INSTRUCTIONS);
    }

    fn delegate_turn(count: usize) -> Value {
        json!({"tools": [{"action": "delegate", "tasks": (0..count).map(|_| json!({
            "instructions": "Inspect the selected evidence.", "execution_ids": []
        })).collect::<Vec<_>>()}], "checkpoint": null, "result": null})
    }

    #[rstest]
    #[case::disabled(false, 1, false)]
    #[case::one(true, 1, true)]
    #[case::hundreds(true, 200, true)]
    #[case::empty(true, 0, false)]
    fn delegation_is_optional_without_a_fixed_task_count(
        #[case] enabled: bool,
        #[case] count: usize,
        #[case] valid: bool,
    ) {
        let contract = schema(
            crate::model::schema("PythonAgentTurn[Findings]").unwrap(),
            enabled,
        )
        .unwrap();
        assert_eq!(
            jsonschema::validator_for(&contract)
                .unwrap()
                .is_valid(&delegate_turn(count)),
            valid
        );
    }

    #[rstest]
    #[case::all(vec![], Some(2))]
    #[case::subset(vec!["a"], Some(1))]
    #[case::outside(vec!["outside"], None)]
    fn subagents_cannot_expand_the_selected_scope(
        workspace: Workspace,
        #[case] ids: Vec<&str>,
        #[case] count: Option<usize>,
    ) {
        let task = Task {
            title: None,
            instructions: "Inspect evidence".into(),
            execution_ids: ids.into_iter().map(String::from).collect(),
        };
        assert_eq!(
            selected(&workspace, &task)
                .ok()
                .map(|executions| executions.len()),
            count
        );
    }

    #[rstest]
    #[tokio::test]
    async fn compact_report_can_finish_with_verified_citations_from_both_traces(
        backend: Arc<Backend>,
    ) {
        backend.direct_report.store(true, Ordering::SeqCst);
        let workspace = workspace(backend.clone());
        let claim: wire::Claim = serde_json::from_value(json!({"lens_id":"report", "findings":[], "job":{
            "id":"report", "created_at":"2026-11-30T00:00:00Z", "start":"2026-11-29T00:00:00Z",
            "end":"2026-11-30T00:00:00Z", "revision":0, "settings":{"name":"Report", "model":"fixture",
                "checks":[{"id":"report", "instruction":"Review the selected traces."}]}
        }})).unwrap();
        let tracker = Tracker::start(
            &workspace.client,
            "parent".into(),
            wire::ActivityPhase::Investigate,
            "Report".into(),
            vec!["a".into(), "b".into()],
        )
        .await
        .unwrap();
        let result = super::super::run_delegating(
            &claim,
            &workspace,
            super::super::Assignment {
                stage: "report",
                task: "Review both traces and quote the original evidence.".into(),
                purpose: wire::ModelRequestPurpose::Investigate,
                supplied: json!({}),
            },
            &tracker,
        )
        .await
        .unwrap();
        assert!(result.incomplete_reason.is_none());
        assert_eq!(backend.models.load(Ordering::SeqCst), 1);
        let cited: BTreeSet<_> = result.findings.findings[0]
            .evidence
            .iter()
            .map(|quote| quote.execution_id.as_str())
            .collect();
        assert_eq!(cited, BTreeSet::from(["a", "b"]));
    }

    #[rstest]
    #[case::complete(usize::MAX, false, 2, false, Preload::Complete)]
    #[case::provisional_tool_result(usize::MAX, false, 2, true, Preload::Complete)]
    #[case::budget_after_children(5, true, 2, false, Preload::Complete)]
    #[case::budget_before_findings(0, true, 0, false, Preload::Complete)]
    #[case::truncated_preload(usize::MAX, false, 2, false, Preload::Truncated)]
    #[case::unavailable_preload(usize::MAX, false, 2, false, Preload::Unavailable)]
    #[tokio::test]
    async fn parent_receives_verified_results_from_independently_instructed_subagents(
        mut backend: Arc<Backend>,
        #[case] budget_after: usize,
        #[case] incomplete: bool,
        #[case] expected: usize,
        #[case] provisional_tool_result: bool,
        #[case] preload: Preload,
    ) {
        Arc::get_mut(&mut backend).unwrap().preload = preload;
        backend.budget_after.store(budget_after, Ordering::SeqCst);
        backend
            .provisional_tool_result
            .store(provisional_tool_result, Ordering::SeqCst);
        let workspace = workspace(backend.clone());
        let claim: wire::Claim =
            serde_json::from_value(json!({"lens_id":"report", "findings":[], "job":{
                "id":"report", "created_at":"2026-11-30T00:00:00Z", "start":"2026-11-29T00:00:00Z",
                "end":"2026-11-30T00:00:00Z", "revision":0,
                "settings":{"name":"Report", "model":"fixture", "concurrency":2,
                    "checks":[{"id":"report", "instruction":include_str!("../reports/scope.md")}]}
            }}))
            .unwrap();
        let tracker = Tracker::start(
            &workspace.client,
            "parent".into(),
            wire::ActivityPhase::Investigate,
            "Report".into(),
            vec!["a".into(), "b".into()],
        )
        .await
        .unwrap();
        let result = super::super::run_delegating(
            &claim,
            &workspace,
            super::super::Assignment {
                stage: "report",
                task: "Find supported workflow changes.".into(),
                purpose: wire::ModelRequestPurpose::Investigate,
                supplied: json!({}),
            },
            &tracker,
        )
        .await
        .unwrap();
        assert_eq!(result.findings.findings.len(), expected);
        assert!(workspace.errors().is_empty());
        assert_eq!(result.incomplete_reason.is_some(), incomplete);
        let references: BTreeSet<_> = result
            .findings
            .findings
            .iter()
            .map(|finding| finding.evidence[0].execution_id.as_str())
            .collect();
        assert_eq!(
            references,
            if expected == 0 {
                BTreeSet::new()
            } else {
                BTreeSet::from(["a", "b"])
            }
        );
        assert_eq!(
            backend.models.load(Ordering::SeqCst),
            if expected == 0 { 1 } else { 6 }
        );
        assert_eq!(
            *backend.population_guidance.lock().unwrap(),
            if expected == 0 {
                BTreeSet::new()
            } else {
                BTreeSet::from(["a".into(), "b".into()])
            }
        );
        assert!(backend.reads.load(Ordering::SeqCst) >= expected * 2);
        assert_eq!(
            *backend.labels.lock().unwrap(),
            if expected == 0 {
                BTreeMap::new()
            } else {
                BTreeMap::from([
                    ("a".into(), TASK_TITLE.into()),
                    ("b".into(), TASK_INSTRUCTIONS.into()),
                ])
            }
        );
        assert_eq!(
            *backend.instructions.lock().unwrap(),
            if expected == 0 {
                BTreeMap::new()
            } else {
                BTreeMap::from([
                    ("a".into(), TASK_INSTRUCTIONS.into()),
                    ("b".into(), TASK_INSTRUCTIONS.into()),
                ])
            }
        );
    }
}
