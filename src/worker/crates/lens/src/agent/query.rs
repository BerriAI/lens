use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Error, wire};

pub(super) const INSTRUCTIONS: &str = "If initial_evidence is nonempty, it contains the original spans from every selected trace. Inspect those spans, including any counterexamples, before answering. You can answer directly when the spans support an answer, without further tools. If initial_evidence is empty, start with a tool call and result=null. For a question about a specific incident, call catalog with a supplied execution_id to get its span IDs, then call read with that execution_id, the relevant span_ids, char_start=0 and char_end=4000 to inspect the exact text. Do not omit execution_id, span_ids, or char_end on read or search; the total requested range must be positive and at most 262144 characters per call. Use the original span content, not its catalog name, as a quote. For corpus-wide questions not answered by the supplied spans, use action=query and sql. Queries run under a read-only identity restricted to the selected traces and return bounded results. Start with DESCRIBE TABLE otel_traces to discover columns, then compute aggregates, filter failures, and locate relevant TraceId and SpanId values at the source. otel_traces and otel_logs are available; other tables and network access are unavailable. Read only the columns and text ranges needed to answer the question. Do not SELECT all raw payloads or collect an entire corpus with groupArray. Use pagination and narrower queries if a result exceeds limits. Python is for small, explicitly selected evidence: both execution_ids and span_ids are required and its total input is bounded to 8 MiB. Never request all sessions as Python input. Inspect exact original records and counterexamples before drawing conclusions, and cite recorded quotes with their execution_id and span_id.";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Query,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    action: Action,
    pub sql: String,
}

pub(super) fn schema(mut contract: Value) -> Result<Value, Error> {
    contract
        .pointer_mut("/properties/tools/items/anyOf")
        .and_then(Value::as_array_mut)
        .ok_or(Error::InvalidRequest)?
        .push(json!({
            "type": "object", "additionalProperties": false,
            "required": ["action", "sql"],
            "properties": {
                "action": {"type": "string", "const": "query"},
                "sql": {"type": "string", "minLength": 1}
            }
        }));
    Ok(contract)
}

pub(super) fn evidence_error(request: &wire::EvidenceRequest) -> Option<&'static str> {
    if !matches!(
        request.action,
        wire::EvidenceRequestAction::Read | wire::EvidenceRequestAction::Search
    ) {
        return None;
    }
    let range = request
        .char_end
        .and_then(|end| end.checked_sub(request.char_start));
    if request.execution_id.is_none()
        || request.span_ids.is_empty()
        || range.is_none_or(|characters| {
            characters == 0 || characters as usize > 262144 / request.span_ids.len()
        })
    {
        return Some(
            "Use query to locate evidence first. Read/search requires execution_id, explicit span_ids, and a positive char_start:char_end range totaling at most 262144 characters. Continue with adjacent ranges to read more.",
        );
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[rstest]
    #[case::whole_corpus(json!({"action":"read"}), false)]
    #[case::whole_session(json!({"action":"read","execution_id":"a","char_end":8000}), false)]
    #[case::unbounded_span(json!({"action":"read","execution_id":"a","span_ids":["span"]}), false)]
    #[case::oversized_range(json!({"action":"read","execution_id":"a","span_ids":["span"],"char_end":262145}), false)]
    #[case::bounded_evidence(json!({"action":"read","execution_id":"a","span_ids":["span"],"char_start":8000,"char_end":16000}), true)]
    #[case::metadata_catalog(json!({"action":"catalog"}), true)]
    fn corpus_loading_requires_a_database_query(#[case] request: Value, #[case] accepted: bool) {
        let request = serde_json::from_value(request).unwrap();
        assert_eq!(evidence_error(&request).is_none(), accepted);
    }
}
