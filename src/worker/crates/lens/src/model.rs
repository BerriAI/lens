use crate::{Error, control::JobClient, journal::Journal, wire};
use lens_analysis::ResponseSchema;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, VecDeque},
    sync::OnceLock,
};

pub fn schema(name: &str) -> Result<Value, Error> {
    static CONTRACT: OnceLock<Value> = OnceLock::new();
    let contract = CONTRACT.get_or_init(lens_contract::schema::worker_contract);
    let definitions = contract["definitions"]
        .as_object()
        .ok_or(Error::InvalidRequest)?;
    let mut root = definitions
        .get(name)
        .cloned()
        .ok_or(Error::InvalidRequest)?;
    let mut pending = VecDeque::new();
    references(&root, &mut pending);
    let mut selected = serde_json::Map::new();
    let mut seen = BTreeSet::new();
    while let Some(name) = pending.pop_front() {
        if !seen.insert(name.clone()) {
            continue;
        }
        let definition = definitions.get(&name).ok_or(Error::InvalidRequest)?;
        references(definition, &mut pending);
        selected.insert(name, definition.clone());
    }
    root.as_object_mut()
        .ok_or(Error::InvalidRequest)?
        .insert("definitions".into(), selected.into());
    Ok(root)
}

fn references(value: &Value, found: &mut VecDeque<String>) {
    match value {
        Value::Object(object) => {
            if let Some(reference) = object
                .get("$ref")
                .and_then(Value::as_str)
                .and_then(|s| s.strip_prefix("#/definitions/"))
            {
                found.push_back(reference.into());
            }
            for value in object.values() {
                references(value, found);
            }
        }
        Value::Array(values) => {
            for value in values {
                references(value, found);
            }
        }
        _ => {}
    }
}

pub fn message(role: wire::ModelMessageRole, content: impl Into<String>) -> wire::ModelMessage {
    wire::ModelMessage {
        role,
        content: content.into(),
    }
}

pub fn request(
    purpose: wire::ModelRequestPurpose,
    prompt: Value,
) -> Result<wire::ModelRequest, Error> {
    Ok(wire::ModelRequest {
        purpose,
        messages: Vec::new(),
        prompt: serde_json::to_string(&prompt)?
            .try_into()
            .map_err(|_| Error::InvalidRequest)?,
    })
}

const STRUCTURED_ATTEMPTS: usize = 3;

fn document(content: &str) -> Result<Value, serde_json::Error> {
    let json = content.find('{').map_or(content, |start| &content[start..]);
    serde_json::Deserializer::from_str(json)
        .into_iter::<Value>()
        .next()
        .unwrap_or_else(|| serde_json::from_str(json))
}

pub async fn structured<T: DeserializeOwned>(
    client: &JobClient,
    request: wire::ModelRequest,
    schema_name: &'static str,
    validate: impl Fn(&T) -> Option<String>,
) -> Result<(T, Vec<wire::ModelMessage>), Error> {
    let contract = schema(schema_name)?;
    structured_schema(client, request, schema_name, &contract, validate, None).await
}

pub(crate) async fn structured_schema<T: DeserializeOwned>(
    client: &JobClient,
    mut request: wire::ModelRequest,
    schema_name: &'static str,
    contract: &Value,
    validate: impl Fn(&T) -> Option<String>,
    mut journal: Option<&mut Journal>,
) -> Result<(T, Vec<wire::ModelMessage>), Error> {
    let validator = jsonschema::validator_for(contract).map_err(|_| Error::InvalidRequest)?;
    let format = ResponseSchema {
        name: schema_name,
        schema: contract,
    };
    let mut detail = String::new();
    for attempt in 1..=STRUCTURED_ATTEMPTS {
        if let Some(journal) = journal.as_deref_mut() {
            journal.record(&json!({"model_request": request})).await?;
        }
        let response = client.structured_model(&request, Some(format)).await;
        if let Some(journal) = journal.as_deref_mut() {
            let entry = match &response {
                Ok(response) => json!({"model_response": response}),
                Err(error) => json!({"model_error": error.to_string()}),
            };
            journal.record(&entry).await?;
        }
        let response = response?;
        if response.context_exceeded {
            return Err(Error::Context(Box::new(request)));
        }
        let parsed = match response.finish_reason {
            Some(wire::ModelResultFinishReason::Length) => Err("The response reached the model output limit before the JSON object was complete. Return a shorter complete object: keep reasoning and notes brief and cite fewer, shorter quotes. If this keeps happening, raise the deployment output limit.".into()),
            Some(wire::ModelResultFinishReason::ContentFilter) => {
                return Err(Error::ModelRefused {
                    reason: response.refusal.map(|reason| {
                        crate::evidence::character_range(&reason, 0, Some(1000))
                    }),
                });
            }
            None => document(&response.content)
                .map_err(|error| error.to_string())
                .and_then(|value| {
                    let contract_error = validator.validate(&value).err().map(|error| error.to_string());
                    let parsed: T = serde_json::from_value(value).map_err(|error| error.to_string())?;
                    match contract_error.or_else(|| validate(&parsed)) {
                        Some(problem) => Err(problem),
                        None => Ok(parsed),
                    }
                }),
        };
        match parsed {
            Ok(parsed) => {
                request
                    .messages
                    .push(message(wire::ModelMessageRole::Assistant, response.content));
                return Ok((parsed, request.messages));
            }
            Err(problem) => detail = problem,
        }
        if attempt < STRUCTURED_ATTEMPTS {
            if request.messages.is_empty() {
                request.messages.push(message(
                    wire::ModelMessageRole::User,
                    request.prompt.to_string(),
                ));
            }
            request
                .messages
                .push(message(wire::ModelMessageRole::Assistant, response.content));
            request.messages.push(message(wire::ModelMessageRole::User, json!({
                "instruction": "Your previous response did not match the required response contract. Generate a new response from the original evidence, correcting the validation errors. Return only the JSON object, without Markdown fences or commentary. Follow the complete object structure in response_schema. If the schema allows tools, you may request them before finalizing.",
                "validation_errors": detail,
                "response_schema": contract,
            }).to_string()));
        }
    }
    Err(Error::ModelValidation {
        schema: schema_name,
        attempts: STRUCTURED_ATTEMPTS,
        detail,
    })
}

fn history_resume(messages: &[wire::ModelMessage]) -> Result<wire::EvidenceRequest, Error> {
    let positions: Vec<Value> = messages
        .iter()
        .filter(|m| m.role == wire::ModelMessageRole::User)
        .filter_map(|m| serde_json::from_str(&m.content).ok())
        .collect();
    let visible = positions
        .iter()
        .filter_map(|p| p["journal_turns"].as_u64())
        .max()
        .unwrap_or_default();
    let checkpoint = positions
        .iter()
        .rposition(|p| p["resume_history_from_turn"].is_u64());
    let Some(index) = checkpoint else {
        return Ok(serde_json::from_value(
            json!({"action":"history", "turn_start":visible, "include_initial":true}),
        )?);
    };
    let position = &positions[index];
    let archived = position["journal_turns"].as_u64().unwrap_or_default();
    let mut cursor: wire::EvidenceRequest = serde_json::from_value(position["resume_history_request"].clone())
        .or_else(|_| serde_json::from_value(json!({"action":"history", "turn_start":position["resume_history_from_turn"], "include_initial":position["initial_context_archived"].as_bool().unwrap_or(true)})))?;
    for position in &positions[index + 1..] {
        let Some(results) = position["tool_results"].as_array() else {
            continue;
        };
        for reply in results {
            let Ok(request) =
                serde_json::from_value::<wire::EvidenceRequest>(reply["request"].clone())
            else {
                continue;
            };
            if request.action != wire::EvidenceRequestAction::History
                || reply.get("error").is_some()
            {
                continue;
            }
            let end = request
                .turn_end
                .or_else(|| reply["total_turns"].as_u64())
                .unwrap_or_default();
            let continues = if cursor.char_start == 0 {
                request.char_start == 0
                    && request.turn_start <= cursor.turn_start
                    && end >= cursor.turn_start
                    && (!cursor.include_initial || request.include_initial)
            } else {
                request.turn_start == cursor.turn_start
                    && request.turn_end == cursor.turn_end
                    && request.include_initial == cursor.include_initial
                    && request.char_start <= cursor.char_start
                    && request.char_end.is_some_and(|end| end >= cursor.char_start)
            };
            if !continues {
                continue;
            }
            if let Ok(next) =
                serde_json::from_value::<wire::EvidenceRequest>(reply["next_request"].clone())
            {
                cursor = next;
            } else if request.char_end.is_none()
                || reply["characters"]
                    .as_u64()
                    .is_some_and(|total| request.char_end.is_some_and(|end| end >= total))
            {
                cursor.turn_start = end;
                cursor.turn_end = None;
                cursor.char_start = 0;
                cursor.char_end = None;
                cursor.include_initial &= !request.include_initial;
            } else if let Some(end) = request.char_end {
                cursor = request;
                cursor.char_start = end;
                cursor.char_end = None;
            }
        }
    }
    if !cursor.include_initial && cursor.char_start == 0 && cursor.turn_start >= archived {
        cursor.turn_start = cursor.turn_start.max(visible);
    }
    Ok(cursor)
}

pub async fn compact(
    client: &JobClient,
    request: wire::ModelRequest,
    journal_turns: usize,
) -> Result<Vec<wire::ModelMessage>, Error> {
    compact_recorded(client, request, journal_turns, None).await
}

pub(crate) async fn compact_recorded(
    client: &JobClient,
    mut request: wire::ModelRequest,
    journal_turns: usize,
    mut journal: Option<&mut Journal>,
) -> Result<Vec<wire::ModelMessage>, Error> {
    let pending_turns = journal.as_ref().map_or(0, |journal| {
        journal_turns.saturating_sub(journal.turns.len())
    });
    let instruction = message(wire::ModelMessageRole::User, json!({ "task": include_str!("../prompts/compact.md"), "response_schema": schema("Checkpoint")? }).to_string());
    if request.messages.is_empty() {
        request.messages.push(message(
            wire::ModelMessageRole::System,
            request.prompt.to_string(),
        ));
    }
    loop {
        let mut summarize = request.clone();
        summarize.messages.push(instruction.clone());
        match structured_schema::<wire::Checkpoint>(
            client,
            summarize,
            "Checkpoint",
            &schema("Checkpoint")?,
            |_| None,
            journal.as_deref_mut(),
        )
        .await
        {
            Ok((notes, _)) => {
                let resume = history_resume(&request.messages)?;
                let journal_turns = journal
                    .as_ref()
                    .map_or(journal_turns, |journal| journal.turns.len() + pending_turns);
                return Ok(vec![
                    request.messages[0].clone(),
                    message(
                        wire::ModelMessageRole::User,
                        json!({
                            "working_notes": notes.working_notes,
                            "journal_turns": journal_turns,
                            "resume_history_from_turn": resume.turn_start,
                            "initial_context_archived": resume.include_initial,
                            "resume_history_request": resume,
                        })
                        .to_string(),
                    ),
                ]);
            }
            Err(Error::Context(_)) if request.messages.len() > 1 => {
                request
                    .messages
                    .truncate((request.messages.len() / 2).max(1));
                if request.messages.len() > 1
                    && request
                        .messages
                        .last()
                        .is_some_and(|m| m.role == wire::ModelMessageRole::Assistant)
                {
                    request.messages.pop();
                }
            }
            Err(Error::Context(_)) => {
                return Err(Error::TaskContext);
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::document;
    use rstest::rstest;
    use serde_json::json;

    #[rstest]
    #[case::plain(r#"{"result":null,"tools":[]}"#)]
    #[case::fenced("```json\n{\"result\":null,\"tools\":[]}\n```")]
    #[case::bare_fence("```\n{\"result\":null,\"tools\":[]}\n```\n")]
    #[case::leading_prose("Here is the result:\n{\"result\":null,\"tools\":[]}")]
    #[case::trailing_commentary("{\"result\":null,\"tools\":[]}\n\nLet me know if you need more.")]
    #[case::second_object("{\"result\":null,\"tools\":[]}{\"ignored\":true}")]
    fn first_json_object_is_read_from_a_decorated_response(#[case] content: &str) {
        assert_eq!(
            document(content).unwrap(),
            json!({"result": null, "tools": []})
        );
    }

    #[rstest]
    #[case::empty("")]
    #[case::prose("I could not review this run.")]
    #[case::truncated(r#"{"result":{"observations":[{"check_id":"refu"#)]
    fn responses_without_a_complete_object_are_rejected(#[case] content: &str) {
        assert!(document(content).is_err());
    }
}
