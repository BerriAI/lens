mod called_before;
mod judge;
mod task_completed;

pub use called_before::called_before;
pub use judge::{JUDGE_PASS_THRESHOLD, Judge, JudgeRequest};
pub use task_completed::{root, task_completed};

use lens_contract::eval::{CalledBefore, Judge as JudgeScorer, Scorer, ScorerCheck};
use serde::{Deserialize, Serialize};

use crate::Result;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpanStatus {
    #[serde(alias = "STATUS_CODE_OK")]
    Ok,
    #[serde(alias = "STATUS_CODE_ERROR")]
    Error,
    #[serde(alias = "STATUS_CODE_UNSET")]
    Unset,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvalSpan {
    pub span_id: String,
    pub parent_span_id: String,
    pub name: String,
    pub start_ns: i64,
    pub status: SpanStatus,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub input: String,
    #[serde(default)]
    pub output: String,
}

pub async fn passes<J: Judge>(
    scorer: &Scorer,
    case_id: &str,
    spans: &[EvalSpan],
    judge: &J,
) -> Result<bool> {
    Ok(check(
        scorer,
        scorer.kind().to_owned(),
        case_id,
        spans,
        None,
        judge,
    )
    .await?
    .passed)
}

pub async fn passes_output<J: Judge>(
    scorer: &Scorer,
    case_id: &str,
    output: &str,
    judge: &J,
) -> Result<bool> {
    Ok(check(
        scorer,
        scorer.kind().to_owned(),
        case_id,
        &[],
        Some(output),
        judge,
    )
    .await?
    .passed)
}

pub(crate) async fn check<J: Judge>(
    scorer: &Scorer,
    name: String,
    case_id: &str,
    spans: &[EvalSpan],
    output: Option<&str>,
    judge: &J,
) -> Result<ScorerCheck> {
    let (passed, judge) = match scorer {
        Scorer::TaskCompleted(_) => (task_completed(spans), None),
        Scorer::CalledBefore(CalledBefore { first, then }) => {
            (!spans.is_empty() && called_before(spans, first, then), None)
        }
        Scorer::Judge(JudgeScorer { prompt, model }) => {
            let result = judge::score(
                judge,
                JudgeRequest {
                    case_id,
                    prompt,
                    model,
                    spans,
                    output,
                },
            )
            .await?;
            (result.score >= JUDGE_PASS_THRESHOLD, Some(result))
        }
    };
    Ok(ScorerCheck {
        scorer: name,
        passed,
        judge,
    })
}
