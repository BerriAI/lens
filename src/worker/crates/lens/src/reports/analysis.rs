use std::{collections::BTreeSet, sync::Arc};

use futures_util::future::join_all;
use lens_analysis::{AnalysisModels, PrepareOptions, PreparedAnalysis, ResponseSchema};
use lens_contract::{
    investigations::Scope,
    worker::{ModelMessage, ModelMessageRole, ModelRequest, ModelRequestPurpose, Sample},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Request, Template};
use crate::{SourceReader, storage::ReportMetrics};

pub(super) const SAMPLE_SIZE: u32 = 100;
const SYSTEM: &str = include_str!("prompt.md");
const INVALID_REPLY: &str =
    "The analysis model returned an incomplete or invalid report. Run it again.";

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct Citation {
    pub trace_id: String,
    pub trace_ref: String,
    pub name: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Section {
    heading: String,
    observation: String,
    recommendation: String,
    #[serde(default)]
    verification: String,
    citations: Vec<usize>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Document {
    summary: String,
    sections: Vec<Section>,
}

pub(super) struct Prepared {
    models: Arc<AnalysisModels>,
    request: PreparedAnalysis,
    pub citations: Vec<Citation>,
}

impl Prepared {
    pub fn estimate(&self) -> f64 {
        self.request.estimate
    }
}

fn schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["summary", "sections"],
        "properties": {
            "summary": {"type": "string"},
            "sections": {
                "type": "array", "items": {
                    "type": "object", "additionalProperties": false,
                    "required": ["heading", "observation", "recommendation", "verification", "citations"],
                    "properties": {
                        "heading": {"type": "string"},
                        "observation": {"type": "string"},
                        "recommendation": {"type": "string"},
                        "verification": {"type": "string"},
                        "citations": {"type": "array", "items": {"type": "integer"}}
                    }
                }
            }
        }
    })
}

pub(super) async fn prepare(
    source: &SourceReader,
    scope: &Scope,
    models: Arc<AnalysisModels>,
    model: &str,
    request: &Request,
    metrics: &ReportMetrics,
    sample: Sample,
) -> Result<Prepared, &'static str> {
    let evidence = join_all(
        sample
            .executions
            .iter()
            .map(|execution| source.content(scope, execution, "", Some(0))),
    )
    .await
    .into_iter()
    .collect::<Result<Vec<_>, _>>()
    .map_err(|_| "Could not read the sampled traces. Try again.")?;

    let mut citations = Vec::new();
    let mut readings = Vec::new();
    for trace in evidence {
        let mut parts = trace.parts;
        parts.sort_by(|left, right| left.start_time.cmp(&right.start_time));
        let total_parts = parts.len();
        let excerpts: Vec<_> = parts
            .into_iter()
            .enumerate()
            .filter(|(index, _)| *index < 2 || *index >= total_parts.saturating_sub(3))
            .map(|(index, part)| {
                let excerpt = part.content.chars().take(520).collect::<String>();
                json!({
                    "step": index,
                    "name": part.name.chars().take(120).collect::<String>(),
                    "kind": part.kind,
                    "truncated": part.truncated || excerpt.len() < part.content.len(),
                    "excerpt": excerpt
                })
            })
            .collect();
        if excerpts.is_empty() {
            continue;
        }
        readings.push(json!({
            "citation": citations.len(),
            "partial": trace.partial || trace.next_cursor.is_some() || excerpts.len() < total_parts,
            "excerpted_steps": excerpts
        }));
        citations.push(Citation {
            trace_id: trace.execution.trace_id,
            trace_ref: trace.execution.trace_ref,
            name: trace.execution.name,
        });
    }
    if readings.is_empty() {
        return Err("The matching traces have no readable content to cite.");
    }
    let instruction = match request.template {
        Template::Cost => {
            "Look for repeated tool failures or workarounds, context growth or low cache reuse, and repetitive tasks running on expensive models. Recommend concrete changes without predicting dollar or token savings."
        }
        Template::Misuse => {
            "Look for use that diverges from the agent's apparent purpose. Distinguish observed behavior from your interpretation. Recommend safeguards or onboarding changes."
        }
        Template::Questions => {
            "Identify repeated workflows that a shared instruction, tool, or script could support. Name the repeated work and the proposed change. Do not infer population frequency or productivity from the sample."
        }
        Template::Custom => {
            "Answer the custom question using only relevant evidence. Explain when the sample cannot answer the question."
        }
    };
    let body = json!({
        "template_focus": instruction,
        "question": request.question(),
        "focus_instructions": request.instructions,
        "measured_metrics": metrics,
        "sample": readings
    });
    let prompt = ModelRequest {
        purpose: ModelRequestPurpose::Investigate,
        prompt: body.to_string().try_into().map_err(|_| INVALID_REPLY)?,
        messages: vec![
            ModelMessage {
                role: ModelMessageRole::System,
                content: SYSTEM.into(),
            },
            ModelMessage {
                role: ModelMessageRole::User,
                content: body.to_string(),
            },
        ],
    };
    let schema = schema();
    let prepared = models
        .prepare_with(
            model,
            &prompt,
            PrepareOptions {
                response_schema: Some(ResponseSchema {
                    name: "LensReport",
                    schema: &schema,
                }),
                minimum_output_tokens: None,
            },
        )
        .await
        .map_err(|_| "Could not prepare the analysis model. Check its configuration.")?;
    if prepared.context_exceeded {
        return Err("The sampled traces exceed the analysis model's context window.");
    }
    Ok(Prepared {
        models,
        request: prepared,
        citations,
    })
}

fn decode(reply: &str, citations: usize) -> Result<Document, &'static str> {
    fn prose(text: &str, limit: usize) -> bool {
        !text.trim().is_empty()
            && text.chars().count() <= limit
            && !text
                .chars()
                .any(|character| character.is_numeric() || character == '%')
    }

    let mut document: Document = serde_json::from_str(reply).map_err(|_| INVALID_REPLY)?;
    if !prose(&document.summary, 800) || document.sections.len() > 3 {
        return Err(INVALID_REPLY);
    }
    for section in &mut document.sections {
        if !prose(&section.heading, 140)
            || !prose(&section.observation, 1400)
            || !prose(&section.recommendation, 900)
            || !prose(&section.verification, 900)
            || section.citations.is_empty()
            || section.citations.iter().any(|&index| index >= citations)
        {
            return Err(INVALID_REPLY);
        }
        let unique: BTreeSet<_> = section.citations.iter().copied().collect();
        section.citations = unique.into_iter().collect();
    }
    Ok(document)
}

pub(super) async fn complete(
    prepared: Prepared,
) -> Result<(Document, Vec<Citation>), &'static str> {
    let result = prepared.models.complete(&prepared.request).await
        .map_err(|_| "The analysis provider could not complete this report. Check the model connection and retry.")?
        .result;
    if result.context_exceeded || result.finish_reason.is_some() || result.refusal.is_some() {
        return Err(INVALID_REPLY);
    }
    let document = decode(&result.content, prepared.citations.len())?;
    Ok((document, prepared.citations))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[rstest]
    #[case::valid("The trace shows a failed tool.", vec![0], true)]
    #[case::invented_number("Tools failed 47 times.", vec![0], false)]
    #[case::out_of_scope("The trace shows a failed tool.", vec![1], false)]
    #[case::missing_citation("The trace shows a failed tool.", vec![], false)]
    fn report_narrative_requires_scoped_citations_and_no_model_numbers(
        #[case] observation: &str,
        #[case] citations: Vec<usize>,
        #[case] valid: bool,
    ) {
        let reply = json!({
            "summary": "Tool reliability is worth looking at.",
            "sections": [{
                "heading": "Tool retries",
                "observation": observation,
                "recommendation": "Add a bounded retry for the lookup timeout.",
                "verification": "Replay the timeout case and verify that the agent resolves the request without repeating the lookup.",
                "citations": citations,
            }]
        });
        assert_eq!(decode(&reply.to_string(), 1).is_ok(), valid);
    }
    #[rstest]
    fn insufficient_evidence_can_produce_no_findings() {
        let reply = json!({"summary": "The excerpts stop before the customer confirms an outcome. Capture the handoff result before changing the escalation policy.", "sections": []});
        assert!(decode(&reply.to_string(), 1).is_ok());
    }

    #[rstest]
    fn findings_require_a_verifiable_next_step() {
        let reply = json!({"summary": "Stop repeated denied lookups.", "sections": [{
            "heading": "Escalate a denied lookup", "observation": "The agent repeated a denied request.",
            "recommendation": "Route permission failures to a human.", "citations": [0]
        }]});
        assert!(decode(&reply.to_string(), 1).is_err());
        assert!(
            serde_json::from_value::<Document>(reply).is_ok(),
            "Previously saved reports still load"
        );
    }
}
