use std::collections::BTreeMap;

use lens_contract::signals::{NoulAnswer, TypedAnswer};
use lens_signals::{DecisionRequest, Question};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Error;

#[derive(Serialize)]
struct Request<'a> {
    model: &'a str,
    input: String,
    questions: Vec<GatewayQuestion<'a>>,
    metadata: Metadata<'a>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum GatewayQuestion<'a> {
    Predicate {
        name: &'a str,
        instructions: &'a str,
    },
    Choice {
        name: &'a str,
        instructions: &'a str,
        choices: Vec<Choice<'a>>,
    },
    Score {
        name: &'a str,
        instructions: &'a str,
        levels: Vec<Level<'a>>,
    },
}

#[derive(Serialize)]
struct Level<'a> {
    label: &'a str,
}

#[derive(Serialize)]
struct Choice<'a> {
    value: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<&'a str>,
}

#[derive(Serialize)]
struct Metadata<'a> {
    tags: &'a [&'static str],
}

#[derive(Deserialize)]
struct Response {
    answers: Vec<NamedAnswer>,
}

#[derive(Deserialize)]
struct NamedAnswer {
    name: String,
    #[serde(flatten)]
    content: Value,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Answer {
    Predicate {
        probability: f64,
    },
    Choice {
        choice: String,
        confidence: f64,
    },
    Score {
        score: Option<f64>,
        confidence: Option<f64>,
        probabilities: Vec<LevelProbability>,
    },
    Refusal,
}

#[derive(Deserialize)]
struct LevelProbability {
    value: usize,
    probability: f64,
}

pub(crate) fn request(model: &str, request: &DecisionRequest) -> Result<Value, Error> {
    Ok(serde_json::to_value(Request {
        model,
        input: serde_json::to_string(&request.state)?,
        questions: request
            .questions
            .iter()
            .map(|(name, question)| match question {
                Question::Noul { instructions } => {
                    GatewayQuestion::Predicate { name, instructions }
                }
                Question::Choice {
                    instructions,
                    criteria,
                } => GatewayQuestion::Choice {
                    name,
                    instructions,
                    choices: criteria
                        .iter()
                        .map(|(value, description)| Choice {
                            value,
                            description: description.as_deref(),
                        })
                        .collect(),
                },
                Question::Score {
                    instructions,
                    levels,
                } => GatewayQuestion::Score {
                    name,
                    instructions,
                    levels: levels.iter().map(|label| Level { label }).collect(),
                },
            })
            .collect(),
        metadata: Metadata {
            tags: &request.tags,
        },
    })?)
}

pub(crate) fn response(mut response: Value, request: &DecisionRequest) -> Result<Value, Error> {
    let parsed: Response = serde_json::from_value(response.clone())?;
    let mut seen = std::collections::BTreeSet::new();
    let mut answers = BTreeMap::new();
    for NamedAnswer { name, content } in parsed.answers {
        let Some(question) = request.questions.get(&name) else {
            return Err(Error::InvalidAnswers);
        };
        if !seen.insert(name.clone()) {
            return Err(Error::InvalidAnswers);
        }
        let answer = match serde_json::from_value::<Answer>(content) {
            Ok(answer) => answer,
            Err(_) if matches!(question, Question::Choice { .. } | Question::Score { .. }) => {
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        match (question, answer) {
            (Question::Noul { .. }, Answer::Predicate { probability }) => {
                if !(0.0..=1.0).contains(&probability) {
                    return Err(Error::InvalidAnswers);
                }
                answers.insert(
                    name,
                    serde_json::to_value(NoulAnswer::Noul { noul: probability })?,
                );
            }
            (Question::Choice { criteria, .. }, Answer::Choice { choice, confidence }) => {
                if criteria.contains_key(&choice) && (0.0..=1.0).contains(&confidence) {
                    answers.insert(name, serde_json::json!({"type":"choice","choice":choice,"confidence":confidence}));
                }
            }
            (
                Question::Score { levels, .. },
                Answer::Score {
                    score,
                    confidence,
                    probabilities,
                },
            ) => {
                if probabilities.len() != levels.len() {
                    continue;
                }
                let entries = probabilities
                    .into_iter()
                    .map(|value| (value.value, value.probability))
                    .collect();
                if let Some(answer) = indexed_score(entries, levels.len(), confidence, score) {
                    answers.insert(name, serde_json::to_value(answer)?);
                }
            }
            (_, Answer::Refusal) | (Question::Choice { .. } | Question::Score { .. }, _) => {}
            _ => return Err(Error::InvalidAnswers),
        }
    }
    response["answers"] = serde_json::to_value(answers)?;
    Ok(response)
}

fn indexed_score(
    probabilities: BTreeMap<usize, f64>,
    level_count: usize,
    confidence: Option<f64>,
    score: Option<f64>,
) -> Option<TypedAnswer> {
    if probabilities.len() != level_count {
        return None;
    }
    let ordered = (0..level_count)
        .map(|index| probabilities.get(&index).copied())
        .collect::<Option<Vec<_>>>()?;
    TypedAnswer::from_distribution(ordered, level_count, confidence, score)
}
