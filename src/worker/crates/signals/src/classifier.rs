use std::{
    collections::BTreeMap,
    future::Future,
    ops::Range,
    time::{Duration, Instant},
};

use futures_util::future::join_all;
use lens_contract::{
    investigations::Scope,
    signals::{
        NoulAnswer, Signal, SignalAnswer, SignalAttempt, SignalAttemptStatus, SignalConfig,
        SignalEvidence, SignalFailure, SignalModelFailure, SignalStep, TypedAnswer,
    },
    worker::Execution,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{DecisionsError, Error, SignalReader};

const PASSAGE_CHARACTERS: usize = 600;
// Choice supports 255 options including none: https://docs.typesafe.ai/primitives/choice (2026-11-06).
const EVIDENCE_OPTIONS: usize = 254;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SignalState {
    pub task: &'static str,
    pub steps: Vec<SignalStep>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Question {
    Noul {
        instructions: String,
    },
    Choice {
        instructions: String,
        criteria: BTreeMap<String, Option<String>>,
    },
    Score {
        instructions: String,
        #[serde(rename = "criteria")]
        levels: Vec<String>,
    },
}

pub fn is_evidence_question(id: &str) -> bool {
    id.starts_with("__evidence_")
}

#[derive(Clone, Debug)]
pub struct DecisionRequest {
    pub model: String,
    pub state: SignalState,
    pub questions: BTreeMap<String, Question>,
    pub timeout: Duration,
    pub tags: Vec<&'static str>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DecisionLimits {
    pub choices: usize,
    pub deadline: Duration,
}

impl Default for DecisionLimits {
    fn default() -> Self {
        Self {
            choices: EVIDENCE_OPTIONS,
            deadline: Duration::from_secs(60),
        }
    }
}

pub trait Decisions: Send + Sync {
    fn limits(&self, _model: &str) -> DecisionLimits {
        DecisionLimits::default()
    }
    fn complete(
        &self,
        request: &DecisionRequest,
    ) -> impl Future<Output = Result<Value, DecisionsError>> + Send;
}

struct SourceStep {
    step: SignalStep,
    span_id: String,
    started: String,
}

struct EvidenceState {
    state: SignalState,
    candidates: BTreeMap<String, SignalEvidence>,
}

async fn source_steps(
    reader: &impl SignalReader,
    scope: &Scope,
    execution: &Execution,
) -> Result<Vec<SourceStep>, Error> {
    let mut steps = Vec::new();
    let mut cursor = String::new();
    loop {
        let content = reader.content(scope, execution, &cursor).await?;
        steps.extend(content.parts.into_iter().map(|part| SourceStep {
            step: SignalStep {
                kind: part.kind,
                name: part.name,
                content: part.content,
            },
            span_id: part.span_id,
            started: part.start_time,
        }));
        let Some(next) = content.next_cursor else {
            break;
        };
        cursor = next;
    }
    steps.sort_by(|earlier, later| earlier.started.cmp(&later.started));
    Ok(steps)
}

fn state(steps: Vec<SignalStep>) -> SignalState {
    SignalState {
        task: "An AI agent run recorded as a trace. Judge only what the user and the agent said and did in these steps.",
        steps,
    }
}

pub async fn signal_state(
    reader: &impl SignalReader,
    scope: &Scope,
    execution: &Execution,
) -> Result<SignalState, Error> {
    Ok(state(
        source_steps(reader, scope, execution)
            .await?
            .into_iter()
            .map(|source| source.step)
            .collect(),
    ))
}

fn passages(content: &str) -> Vec<String> {
    let mut passages = Vec::new();
    let mut current = String::new();
    let mut length = 0;
    for line in content.split_inclusive('\n') {
        let characters = line.chars().count();
        let omitted = line.trim_start().starts_with("[...");
        if length + characters > PASSAGE_CHARACTERS || omitted {
            if !current.is_empty() {
                passages.push(std::mem::take(&mut current));
            }
            length = 0;
        }
        if characters > PASSAGE_CHARACTERS {
            passages.extend(
                line.chars()
                    .collect::<Vec<_>>()
                    .chunks(PASSAGE_CHARACTERS)
                    .map(|chunk| chunk.iter().collect()),
            );
        } else if omitted {
            passages.push(line.into());
        } else {
            current.push_str(line);
            length += characters;
        }
    }
    if !current.is_empty() {
        passages.push(current);
    }
    passages
}

fn quotable(quote: &str) -> bool {
    !quote.starts_with("[...")
        && quote.lines().any(|line| {
            !matches!(
                line.trim(),
                "" | "Input:" | "Output:" | "Status:" | "Status: OK" | "Error:"
            )
        })
}

fn evidence_state(steps: Vec<SourceStep>) -> EvidenceState {
    let mut candidates = BTreeMap::new();
    let mut annotated = Vec::new();
    for source in steps {
        let content = passages(&source.step.content)
            .into_iter()
            .map(|passage| {
                let quote = passage.trim();
                if !source.span_id.is_empty() && quotable(quote) {
                    let id = format!("L{:03}", candidates.len());
                    candidates.insert(
                        id.clone(),
                        SignalEvidence {
                            span_id: source.span_id.clone(),
                            quote: quote.into(),
                        },
                    );
                    format!("[{id}] {quote}")
                } else {
                    quote.into()
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        annotated.push(SignalStep {
            content,
            ..source.step
        });
    }
    EvidenceState {
        state: state(annotated),
        candidates,
    }
}

fn evidence_question_id(index: usize) -> String {
    format!("__evidence_{index}")
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum EvidenceAnswer {
    Choice { choice: String, confidence: f64 },
}

fn selected_choice(value: &Value) -> Option<String> {
    let EvidenceAnswer::Choice { choice, confidence } =
        serde_json::from_value(value.clone()).ok()?;
    if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
        return None;
    }
    Some(choice)
}

fn evidence_choices(range: Range<usize>, limit: usize) -> BTreeMap<String, Range<usize>> {
    let width = range.len().div_ceil(limit.max(1)).max(1);
    range
        .clone()
        .step_by(width)
        .map(|start| {
            let end = start.saturating_add(width).min(range.end);
            let name = if end == start + 1 {
                format!("L{start:03}")
            } else {
                format!("L{start:03}..L{:03}", end - 1)
            };
            (name, start..end)
        })
        .collect()
}

fn evidence_question(question: &str, choices: &BTreeMap<String, Range<usize>>) -> Question {
    let criteria = choices
        .iter()
        .map(|(name, range)| {
            (
                name.clone(),
                (range.len() > 1).then(|| {
                    format!(
                        "All excerpts from [L{:03}] through [L{:03}], inclusive",
                        range.start,
                        range.end - 1
                    )
                }),
            )
        })
        .chain([(
            "none".into(),
            Some("No excerpt directly supports a yes answer".into()),
        )])
        .collect();
    Question::Choice {
        instructions: format!(
            "Which labeled excerpt or range contains the clearest direct evidence for a yes answer to this question? {question} Select none if no excerpt directly supports a yes answer. Judge the recorded text, not the labels or omission notices."
        ),
        criteria,
    }
}

fn score(value: &Value) -> Option<f64> {
    serde_json::from_value::<NoulAnswer>(value.clone())
        .ok()
        .map(|NoulAnswer::Noul { noul }| noul)
}

pub fn primary_question(question: &str, answer: &SignalAnswer) -> Question {
    let instructions = question.to_owned();
    match answer {
        SignalAnswer::YesNo => Question::Noul { instructions },
        SignalAnswer::Choice { options, .. } => Question::Choice {
            instructions,
            criteria: options
                .iter()
                .cloned()
                .map(|option| (option, None))
                .collect(),
        },
        SignalAnswer::Score { levels, .. } => Question::Score {
            instructions,
            levels: levels.clone(),
        },
    }
}

pub fn typed_answer(value: &Value, definition: &SignalAnswer) -> Option<TypedAnswer> {
    let answer: TypedAnswer = serde_json::from_value(value.clone()).ok()?;
    match (&answer, definition) {
        (TypedAnswer::Choice { choice, confidence }, SignalAnswer::Choice { options, .. })
            if options.contains(choice) && (0.0..=1.0).contains(confidence) =>
        {
            Some(answer)
        }
        (
            TypedAnswer::Score {
                score,
                confidence,
                probabilities,
            },
            SignalAnswer::Score { levels, .. },
        ) => TypedAnswer::from_distribution(
            probabilities.clone(),
            levels.len(),
            Some(*confidence),
            Some(*score),
        ),
        _ => None,
    }
}

#[derive(Deserialize)]
struct Output {
    answers: BTreeMap<String, Value>,
}

fn output(value: Value) -> Result<Output, Error> {
    let object: serde_json::Map<String, Value> =
        serde_json::from_value(value).map_err(Error::Response)?;
    serde_json::from_value(Value::Object(object)).map_err(Error::Response)
}

fn shrink_state(state: &mut SignalState) -> bool {
    let previous = state.steps.clone();
    let characters: usize = state
        .steps
        .iter()
        .map(|step| {
            step.content.chars().count() + step.name.chars().count() + step.kind.chars().count()
        })
        .sum();
    if characters > state.steps.len() * 64 {
        for step in &mut state.steps {
            for text in [&mut step.content, &mut step.name, &mut step.kind] {
                let count = text.chars().count();
                if count > 64 {
                    let head = text.chars().take(count / 4).collect::<String>();
                    let tail = text.chars().skip(count - count / 4).collect::<String>();
                    *text = format!("{head}\n[... omitted ...]\n{tail}");
                }
            }
        }
    }
    if state.steps == previous && state.steps.len() > 1 {
        let keep = state.steps.len().div_ceil(2);
        let last = state.steps.pop().expect("nonempty steps");
        state.steps = state.steps.drain(..).step_by(2).take(keep - 1).collect();
        state.steps.push(last);
    }
    let changed = state.steps != previous;
    if changed {
        state.task = "Partial AI agent trace: content or steps were omitted to fit the model context. Judge only the supplied text; missing evidence does not demonstrate absence of a problem.";
    }
    changed
}

async fn score_response(
    completion: &impl Decisions,
    request: &mut DecisionRequest,
    started: Instant,
    deadline: Duration,
) -> Result<(Output, bool, bool), Error> {
    let mut scores_only = false;
    let mut partial = false;
    loop {
        match completion.complete(request).await {
            Ok(value) => return Ok((output(value)?, scores_only, partial)),
            Err(DecisionsError::Context) => {
                if !scores_only && request.questions.keys().any(|id| is_evidence_question(id)) {
                    request.questions.retain(|id, _| !is_evidence_question(id));
                    scores_only = true;
                } else if shrink_state(&mut request.state) {
                    partial = true;
                } else {
                    return Err(DecisionsError::Context.into());
                }
                request.timeout = deadline
                    .checked_sub(started.elapsed())
                    .filter(|remaining| !remaining.is_zero())
                    .ok_or(DecisionsError::Timeout)?;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

async fn attempt(
    completion: &impl Decisions,
    prepared: &EvidenceState,
    model: &str,
    signals: &[&Signal],
) -> Result<SignalAttempt, Error> {
    let limits = completion.limits(model);
    let choices = evidence_choices(0..prepared.candidates.len(), limits.choices);
    let mut pending = signals
        .iter()
        .enumerate()
        .filter(|(_, signal)| signal.answer.is_yes_no() && !choices.is_empty())
        .map(|(index, _)| (index, choices.clone()))
        .collect::<BTreeMap<_, _>>();
    let mut request = DecisionRequest {
        model: model.into(),
        state: prepared.state.clone(),
        questions: signals
            .iter()
            .enumerate()
            .flat_map(|(index, signal)| {
                let score = (
                    signal.id.clone(),
                    primary_question(&signal.question, &signal.answer),
                );
                let evidence = pending.get(&index).map(|choices| {
                    (
                        evidence_question_id(index),
                        evidence_question(&signal.question, choices),
                    )
                });
                std::iter::once(score).chain(evidence)
            })
            .collect(),
        timeout: limits.deadline,
        tags: vec!["litellm-lens-signals"],
    };
    let started = Instant::now();
    let (mut response, scores_only, partial) =
        score_response(completion, &mut request, started, limits.deadline).await?;
    if scores_only {
        pending.clear();
    }
    let scores = signals
        .iter()
        .filter(|signal| signal.answer.is_yes_no())
        .filter_map(|signal| {
            response
                .answers
                .get(&signal.id)
                .and_then(score)
                .map(|score| (signal.id.clone(), score))
        })
        .collect::<BTreeMap<_, _>>();
    let answers = signals
        .iter()
        .filter_map(|signal| {
            let value = response.answers.get(&signal.id)?;
            typed_answer(value, &signal.answer).map(|answer| (signal.id.clone(), answer))
        })
        .collect::<BTreeMap<_, _>>();
    let complete = scores.len() + answers.len() == signals.len();
    let mut evidence = BTreeMap::new();
    let mut evidence_error = None;
    while !pending.is_empty() {
        let mut next = BTreeMap::new();
        for (index, choices) in pending {
            let Some(range) = response
                .answers
                .get(&evidence_question_id(index))
                .and_then(selected_choice)
                .and_then(|choice| choices.get(&choice).cloned())
            else {
                continue;
            };
            if range.len() == 1 {
                if let Some(selected) = prepared.candidates.get(&format!("L{:03}", range.start)) {
                    evidence.insert(signals[index].id.clone(), selected.clone());
                }
            } else {
                next.insert(index, evidence_choices(range, limits.choices));
            }
        }
        pending = next;
        if pending.is_empty() || !complete {
            break;
        }
        request.questions = pending
            .iter()
            .map(|(index, choices)| {
                (
                    evidence_question_id(*index),
                    evidence_question(&signals[*index].question, choices),
                )
            })
            .collect();
        let followup = async {
            request.timeout = limits
                .deadline
                .checked_sub(started.elapsed())
                .filter(|remaining| !remaining.is_zero())
                .ok_or(DecisionsError::Timeout)?;
            output(completion.complete(&request).await?)
        }
        .await;
        match followup {
            Ok(next) => response = next,
            Err(error) => {
                tracing::warn!(reason = %error, "Lens signal evidence lookup failed");
                evidence_error = Some(error);
                break;
            }
        }
    }
    Ok(SignalAttempt {
        partial,
        status: if complete {
            SignalAttemptStatus::Classified
        } else {
            SignalAttemptStatus::Failed
        },
        scores,
        answers,
        evidence,
        model: model.into(),
        error: if complete {
            String::new()
        } else if signals.iter().all(|signal| signal.answer.is_yes_no()) {
            "Decisions response omitted a configured noul answer".into()
        } else {
            "Decisions response omitted a valid configured signal answer".into()
        },
        failure: evidence_error
            .as_ref()
            .and_then(provider_failure)
            .filter(|failure| matches!(failure, SignalFailure::Transient { .. })),
        model_failures: BTreeMap::new(),
    })
}

fn provider_failure(error: &Error) -> Option<SignalFailure> {
    match error {
        Error::Decisions(
            DecisionsError::Provider {
                status: 400 | 413 | 422,
                ..
            }
            | DecisionsError::Answer,
        ) => Some(SignalFailure::Permanent),
        Error::Decisions(DecisionsError::Provider {
            retry_after_seconds,
            ..
        }) => Some(SignalFailure::Transient {
            retry_after_seconds: *retry_after_seconds,
        }),
        Error::Decisions(DecisionsError::Timeout | DecisionsError::Unavailable(_)) => {
            Some(SignalFailure::Transient {
                retry_after_seconds: None,
            })
        }
        _ => None,
    }
}

pub async fn classify(
    reader: &impl SignalReader,
    completion: &impl Decisions,
    scope: &Scope,
    execution: &Execution,
    config: &SignalConfig,
) -> SignalAttempt {
    classify_with_previous(reader, completion, scope, execution, config, None).await
}

fn failed_attempt(model: &str, error: &Error) -> SignalAttempt {
    SignalAttempt {
        partial: false,
        status: SignalAttemptStatus::Failed,
        scores: BTreeMap::new(),
        answers: BTreeMap::new(),
        evidence: BTreeMap::new(),
        model: model.into(),
        error: error.to_string(),
        failure: provider_failure(error),
        model_failures: BTreeMap::new(),
    }
}

fn retry_after(failure: Option<&SignalFailure>) -> Option<Option<u64>> {
    match failure {
        Some(SignalFailure::Transient {
            retry_after_seconds,
        }) => Some(*retry_after_seconds),
        _ => None,
    }
}

pub(crate) async fn classify_with_previous(
    reader: &impl SignalReader,
    completion: &impl Decisions,
    scope: &Scope,
    execution: &Execution,
    config: &SignalConfig,
    previous: Option<SignalAttempt>,
) -> SignalAttempt {
    let mut groups = BTreeMap::<&str, Vec<&Signal>>::new();
    for signal in config.enabled_signals() {
        let model = signal.effective_model(config);
        if !model.is_empty() {
            groups.entry(model).or_default().push(signal);
        }
    }
    let model = config.shared_active_model().unwrap_or_default();
    let prepared = source_steps(reader, scope, execution)
        .await
        .map(evidence_state);
    if groups.len() <= 1 {
        return match prepared {
            Ok(prepared) => match groups.get(model) {
                Some(signals) => attempt(completion, &prepared, model, signals)
                    .await
                    .unwrap_or_else(|error| failed_attempt(model, &error)),
                None => SignalAttempt {
                    partial: false,
                    status: SignalAttemptStatus::Classified,
                    scores: BTreeMap::new(),
                    answers: BTreeMap::new(),
                    evidence: BTreeMap::new(),
                    model: model.into(),
                    error: String::new(),
                    failure: None,
                    model_failures: BTreeMap::new(),
                },
            },
            Err(error) => failed_attempt(model, &error),
        };
    }

    let mut combined = previous.unwrap_or_else(|| SignalAttempt {
        partial: false,
        status: SignalAttemptStatus::Failed,
        scores: BTreeMap::new(),
        answers: BTreeMap::new(),
        evidence: BTreeMap::new(),
        model: model.into(),
        error: String::new(),
        failure: None,
        model_failures: BTreeMap::new(),
    });
    let retrying = !combined.model_failures.is_empty();
    let results = join_all(groups.iter().filter_map(|(&model, signals)| {
        let should_attempt = !retrying
            || combined
                .model_failures
                .get(model)
                .is_some_and(|failure| failure.failure != Some(SignalFailure::Permanent));
        let prepared = &prepared;
        should_attempt.then_some(async move {
            let result = match prepared {
                Ok(prepared) => attempt(completion, prepared, model, signals)
                    .await
                    .unwrap_or_else(|error| failed_attempt(model, &error)),
                Err(error) => failed_attempt(model, error),
            };
            (model, result)
        })
    }))
    .await;
    let mut cooldown = None;
    for (model, result) in results {
        cooldown = cooldown.max(retry_after(result.failure.as_ref()));
        if result.status == SignalAttemptStatus::Classified {
            combined.model_failures.remove(model);
            combined.partial |= result.partial;
            combined.scores.extend(result.scores);
            combined.answers.extend(result.answers);
            combined.evidence.extend(result.evidence);
        } else {
            tracing::warn!(model, reason = %result.error, "Lens signal model group failed");
            combined.model_failures.insert(
                model.into(),
                SignalModelFailure {
                    error: result.error,
                    failure: result.failure,
                },
            );
        }
    }
    combined.status = if combined.scores.is_empty() && combined.answers.is_empty() {
        SignalAttemptStatus::Failed
    } else {
        SignalAttemptStatus::Classified
    };
    combined.error = if combined.status == SignalAttemptStatus::Failed {
        "No signal model group completed".into()
    } else {
        String::new()
    };
    combined.failure = cooldown.map(|retry_after_seconds| SignalFailure::Transient {
        retry_after_seconds,
    });
    combined
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[rstest]
    #[case::empty("")]
    #[case::headers("Input:\nOutput:\nStatus: OK\nError:")]
    #[case::source_omission("[... content omitted ...]")]
    fn unavailable_source_content_never_becomes_an_evidence_choice(#[case] content: &str) {
        let prepared = evidence_state(vec![SourceStep {
            step: SignalStep {
                kind: "llm".into(),
                name: "model".into(),
                content: content.into(),
            },
            span_id: "span".into(),
            started: String::new(),
        }]);
        assert!(prepared.candidates.is_empty());
    }

    #[rstest]
    #[case::unicode_and_source_omission(120, format!("Input: {}\n[... content omitted ...]\nOutput: {}\nStatus: OK", "🗿".repeat(5000), "雪".repeat(2000)))]
    #[case::many_lines(120, "Useful evidence\n".repeat(100))]
    #[case::many_candidates(400, "Useful evidence".into())]
    fn selectable_passages_are_visible_literal_source_text(
        #[case] count: usize,
        #[case] content: String,
    ) {
        let prepared = evidence_state(
            (0..count)
                .map(|index| SourceStep {
                    step: SignalStep {
                        kind: "user".into(),
                        name: "message".into(),
                        content: content.clone(),
                    },
                    span_id: format!("span-{index}"),
                    started: String::new(),
                })
                .collect(),
        );
        assert!(!prepared.candidates.is_empty());
        assert_eq!(prepared.state.steps.len(), count);
        let sent = prepared
            .state
            .steps
            .iter()
            .map(|step| step.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let invalid = prepared
            .candidates
            .iter()
            .filter(|(id, evidence)| {
                !content.contains(&evidence.quote)
                    || evidence.quote.contains("[...")
                    || evidence.quote.chars().count() > PASSAGE_CHARACTERS
                    || !sent.contains(&format!("[{id}] {}", evidence.quote))
                    || !evidence.span_id.starts_with("span-")
            })
            .collect::<Vec<_>>();
        assert!(invalid.is_empty(), "Invalid evidence: {invalid:?}");
    }
}
