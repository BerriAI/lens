use super::{Definition, Failure, rate_limited, written_question};
use axum::http::StatusCode;
use lens_analysis::{AnalysisModels, Error, ProviderFailureKind};
use lens_contract::{
    signals::{SignalAnswer, SignalStep},
    worker::{ModelMessage, ModelMessageRole, ModelRequest, ModelRequestPurpose},
};
use serde::Serialize;
use serde_json::json;

const WRITER: &str = include_str!("../tuning_prompt.md");

#[derive(Serialize)]
pub(super) struct LabeledTrace<'a> {
    pub(super) example: usize,
    pub(super) expected: &'a str,
    pub(super) previous_prediction: Option<&'a str>,
    pub(super) partial: bool,
    pub(super) trace: Vec<SignalStep>,
}

fn split_batch<'a>(mut batch: Vec<LabeledTrace<'a>>) -> Option<[Vec<LabeledTrace<'a>>; 2]> {
    if batch.len() > 1 {
        let rest = batch.split_off(batch.len().div_ceil(2));
        return Some([batch, rest]);
    }

    let example = batch.first_mut()?;
    let tail = if example.trace.len() > 1 {
        example.trace.split_off(example.trace.len().div_ceil(2))
    } else {
        let step = example.trace.first_mut()?;
        let midpoint = step.content.chars().count().div_ceil(2);
        let (offset, _) = step.content.char_indices().nth(midpoint)?;
        let content = step.content.split_off(offset);
        vec![SignalStep {
            kind: step.kind.clone(),
            name: step.name.clone(),
            content,
        }]
    };
    example.partial = true;
    let rest = LabeledTrace {
        trace: tail,
        ..*example
    };
    Some([batch, vec![rest]])
}

fn writer_failure() -> Failure {
    Failure(
        StatusCode::BAD_GATEWAY,
        "The prompt writer could not finish. Check the model and try again.",
    )
}

#[derive(Serialize)]
struct WriterInput<'a> {
    name: &'a str,
    answer: &'a SignalAnswer,
    previous_question: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    draft_question: Option<&'a str>,
    examples: &'a [LabeledTrace<'a>],
}

pub(super) async fn write(
    analysis: &AnalysisModels,
    writer: &str,
    definition: &Definition,
    examples: Vec<LabeledTrace<'_>>,
) -> Result<String, Failure> {
    let mut pending = vec![examples];
    let mut draft = None;
    while let Some(batch) = pending.pop() {
        let input = WriterInput {
            name: &definition.name,
            answer: &definition.answer,
            previous_question: &definition.question,
            draft_question: draft.as_deref(),
            examples: &batch,
        };
        let request = ModelRequest {
            purpose: ModelRequestPurpose::Extract,
            prompt: WRITER.try_into().map_err(|_| writer_failure())?,
            messages: vec![
                ModelMessage {
                    role: ModelMessageRole::System,
                    content: WRITER.into(),
                },
                ModelMessage {
                    role: ModelMessageRole::User,
                    content: serde_json::to_string(&input).map_err(|_| writer_failure())?,
                },
            ],
        };
        let prepared = analysis
            .prepare(writer, &request)
            .await
            .map_err(|_| writer_failure())?;
        let reply = analysis
            .complete_with_gateway_metadata(&prepared, &json!({"tags":["litellm-lens-signals"]}))
            .await;
        match reply {
            Ok(completion) if completion.result.context_exceeded => {}
            Err(Error::Provider { status: 429, .. }) => return Err(rate_limited()),
            Err(Error::Provider { status: 413, .. }) => {}
            Err(Error::Provider { diagnostic, .. })
                if diagnostic.classification == ProviderFailureKind::ContextExceeded => {}
            Ok(completion) if completion.result.finish_reason.is_none() => {
                draft =
                    Some(written_question(&completion.result.content).ok_or_else(writer_failure)?);
                continue;
            }
            _ => return Err(writer_failure()),
        }
        let [first, rest] = split_batch(batch).ok_or(Failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "The writer needs a larger context window to tune this signal. Your labels are kept.",
        ))?;
        pending.push(rest);
        pending.push(first);
    }
    draft.ok_or_else(writer_failure)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lens_analysis::{Catalog, Deployment, Provider, Secret};
    use rstest::{fixture, rstest};
    use serde_json::Value;
    use std::sync::{Arc, Mutex};
    use wiremock::{Mock, MockServer, Request, ResponseTemplate, matchers::method};

    fn client(server: &MockServer, input_window: u64) -> AnalysisModels {
        let catalog = Catalog::parse(
            json!({"fixture":{"mode":"chat","litellm_provider":"openai","input_cost_per_token":0,
                "output_cost_per_token":0,"max_input_tokens":input_window,"max_output_tokens":4096}})
                .to_string().as_bytes(),
            Default::default(),
        ).unwrap();
        let deployment = Deployment {
            name: "writer".into(),
            model: "fixture".into(),
            provider: Provider::OpenAiCompatible,
            api_base: Some(server.uri().parse().unwrap()),
            api_key: Secret::new("example"),
            input_cost_per_token: None,
            output_cost_per_token: None,
            cache_rates: Default::default(),
            capacity: Default::default(),
            output_limits: Default::default(),
        };
        AnalysisModels::new(Arc::new(catalog), vec![deployment], Default::default()).unwrap()
    }

    #[fixture]
    fn definition() -> Definition {
        serde_json::from_value(json!({"id":"support","name":"Support","model":"writer",
            "question":"Was this resolved?","surface":"alerts"}))
        .unwrap()
    }

    fn step(text: &str) -> SignalStep {
        SignalStep {
            kind: "user".into(),
            name: "Message".into(),
            content: text.into(),
        }
    }

    fn example(
        number: usize,
        label: &'static str,
        trace: Vec<SignalStep>,
    ) -> LabeledTrace<'static> {
        LabeledTrace {
            example: number,
            expected: label,
            previous_prediction: Some("No"),
            partial: false,
            trace,
        }
    }

    #[derive(Default)]
    struct Observed {
        calls: usize,
        fragments: usize,
        first: String,
        second: String,
    }

    impl Observed {
        fn respond(&mut self, request: &Request, overflow: Option<u16>) -> ResponseTemplate {
            let body: Value = request.body_json().unwrap();
            let messages = body["messages"].as_array().unwrap();
            let input: Value =
                serde_json::from_str(messages.last().unwrap()["content"].as_str().unwrap())
                    .unwrap();
            let examples = input["examples"].as_array().unwrap();
            if let Some(status) = overflow
                && input["examples"].to_string().len() > 2500
            {
                return ResponseTemplate::new(status)
                    .set_body_json(json!({"error":{"type":"context_window_exceeded"}}));
            }
            assert_eq!(input["previous_question"], "Was this resolved?");
            let previous = (self.calls > 0).then(|| format!("Question {}", self.calls));
            assert_eq!(input["draft_question"], json!(previous));
            for example in examples {
                let target = match example["example"].as_u64().unwrap() {
                    1 => {
                        assert_eq!(example["expected"], "Yes");
                        &mut self.first
                    }
                    2 => {
                        assert_eq!(example["expected"], "No");
                        &mut self.second
                    }
                    number => panic!("unexpected example {number}"),
                };
                assert_eq!(example["previous_prediction"], "No");
                self.fragments += usize::from(example["partial"] == true);
                for step in example["trace"].as_array().unwrap() {
                    assert_eq!(step["kind"], "user");
                    assert_eq!(step["name"], "Message");
                    target.push_str(step["content"].as_str().unwrap());
                }
            }
            self.calls += 1;
            ResponseTemplate::new(200).set_body_json(json!({
                "model":"fixture","choices":[{"finish_reason":"stop","message":{"content":
                    json!({"question":format!("Question {}",self.calls)}).to_string()}}],
                "usage":{"prompt_tokens":100,"completion_tokens":5}
            }))
        }
    }

    #[rstest]
    #[case::fits(20000, None, false)]
    #[case::preflight(1100, None, true)]
    #[case::provider_context(20000, Some(400), true)]
    #[case::payload_too_large(20000, Some(413), true)]
    #[case::provider_diagnostic(20000, Some(422), true)]
    #[tokio::test]
    async fn carries_every_labeled_step_through_to_the_final_question(
        definition: Definition,
        #[case] window: u64,
        #[case] overflow: Option<u16>,
        #[case] split: bool,
    ) {
        let server = MockServer::start().await;
        let observed = Arc::new(Mutex::new(Observed::default()));
        let writer = observed.clone();
        Mock::given(method("POST"))
            .respond_with(move |req: &Request| writer.lock().unwrap().respond(req, overflow))
            .mount(&server)
            .await;
        let long = format!("{}resolved{}", "ログ ".repeat(700), " reçu".repeat(800));
        let examples = vec![
            example(1, "Yes", vec![step("start"), step(&long), step("end")]),
            example(2, "No", vec![step("still waiting")]),
        ];
        let question = write(&client(&server, window), "writer", &definition, examples)
            .await
            .unwrap();
        let seen = observed.lock().unwrap();
        assert_eq!(seen.first, format!("start{long}end"));
        assert_eq!(seen.second, "still waiting");
        assert_eq!(seen.calls > 1, split);
        assert_eq!(seen.fragments > 0, split);
        assert_eq!(question, format!("Question {}", seen.calls));
    }

    #[rstest]
    #[case::rate_limited(429, StatusCode::TOO_MANY_REQUESTS)]
    #[case::provider_outage(503, StatusCode::BAD_GATEWAY)]
    #[case::indivisible_unicode(413, StatusCode::UNPROCESSABLE_ENTITY)]
    #[tokio::test]
    async fn stops_on_permanent_failures(
        definition: Definition,
        #[case] status: u16,
        #[case] expected: StatusCode,
    ) {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(status))
            .expect(1)
            .mount(&server)
            .await;
        let error = write(
            &client(&server, 10000),
            "writer",
            &definition,
            vec![example(1, "Yes", vec![step("猫")])],
        )
        .await
        .unwrap_err();
        assert_eq!(error.0, expected);
    }
}
