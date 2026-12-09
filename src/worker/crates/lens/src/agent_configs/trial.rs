use super::*;
use lens_contract::agent_config::{Config, Prompt, TestCase, Trial, TrialResult, Variable};
use serde_json::{Value, json};

async fn check(app: &Optimizations, config: &Config) -> Result<(), Error> {
    config.validate().map_err(Error::Invalid)?;
    if !config.prompts.contains_key("system") {
        return Err(Error::Invalid("A system prompt is required.".into()));
    }
    check_model(app, config).await
}

pub(super) async fn check_model(app: &Optimizations, config: &Config) -> Result<(), Error> {
    let models = app.models().await.map_err(Error::Gateway)?;
    let model = models
        .iter()
        .find(|model| model.model_group == config.model)
        .ok_or_else(|| Error::Invalid("Choose a model from the gateway catalog.".into()))?;
    let parameters = serde_json::to_value(&config.params)?;
    validate_parameters(Some(model), parameters.as_object().into_iter().flatten())
        .map_err(Error::Invalid)
}

pub(super) async fn review<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
    Json(config): Json<Config>,
) -> Result<Json<Value>, Error> {
    let caller = identity(&app, &headers, &Method::POST, true).await?;
    prefix(&caller, selection.team.as_deref(), selection.name()?)?;
    check(&app.optimizations, &config).await?;
    Ok(Json(json!({"valid": true})))
}

fn render(prompt: &Prompt, case: &TestCase) -> Result<String, Error> {
    let mut values = std::collections::BTreeMap::new();
    for (name, spec) in &prompt.variables {
        let value = case.variables.get(name);
        let (required, rendered) = match spec {
            Variable::Str { required } => {
                (*required, value.and_then(Value::as_str).map(str::to_owned))
            }
            Variable::Int { required } => (
                *required,
                value
                    .filter(|v| v.is_i64() || v.is_u64())
                    .map(Value::to_string),
            ),
            Variable::Float { required } => (
                *required,
                value.filter(|v| v.is_number()).map(Value::to_string),
            ),
            Variable::Bool { required } => (
                *required,
                value.filter(|v| v.is_boolean()).map(Value::to_string),
            ),
            Variable::Enum { required, values } => (
                *required,
                value
                    .and_then(Value::as_str)
                    .filter(|v| values.iter().any(|item| item == v))
                    .map(str::to_owned),
            ),
        };
        let rendered = match (value, rendered) {
            (_, Some(rendered)) => rendered,
            (None, None) if !required => String::new(),
            _ => {
                return Err(Error::Invalid(format!(
                    "Missing or invalid case variable: {name}"
                )));
            }
        };
        values.insert(name.as_str(), rendered);
    }
    let mut rendered = String::new();
    let mut rest = prompt.template.as_str();
    while let Some((text, variable)) = rest.split_once("{{") {
        let (name, tail) = variable
            .split_once("}}")
            .ok_or_else(|| Error::Invalid("Invalid template.".into()))?;
        rendered.push_str(text);
        rendered.push_str(
            values
                .get(name.trim())
                .ok_or_else(|| Error::Invalid("Invalid template variable.".into()))?,
        );
        rest = tail;
    }
    rendered.push_str(rest);
    Ok(rendered)
}

fn payload(config: &Config, case: &TestCase) -> Result<Value, Error> {
    let prompt = config
        .prompts
        .get("system")
        .ok_or_else(|| Error::Invalid("A system prompt is required.".into()))?;
    let mut body = json!({
        "model": config.model,
        "messages": [
            {"role": "system", "content": render(prompt, case)?},
            {"role": "user", "content": case.input},
        ],
    });
    if let (Some(body), Value::Object(params)) =
        (body.as_object_mut(), serde_json::to_value(&config.params)?)
    {
        body.extend(params.into_iter().filter(|(_, value)| !value.is_null()));
        if let Some(schema) = &prompt.output_schema {
            body.insert(
                "response_format".into(),
                json!({
                    "type": "json_schema", "json_schema": {"name": "system", "schema": schema}
                }),
            );
        }
    }
    Ok(body)
}

async fn output(app: &Optimizations, payload: &Value) -> Result<String, Error> {
    let message = app
        .config_chat_turn(payload)
        .await
        .map_err(Error::Gateway)?;
    Ok(message
        .get("content")
        .and_then(Value::as_str)
        .map_or_else(|| message.to_string(), str::to_owned))
}

pub(super) async fn run<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Query(selection): Query<Selection>,
    Json(trial): Json<Trial>,
) -> Result<Json<TrialResult>, Error> {
    let caller = identity(&app, &headers, &Method::POST, true).await?;
    if caller.user_role != Role::ProxyAdmin {
        return Err(Error::Forbidden);
    }
    let prefix = prefix(&caller, selection.team.as_deref(), selection.name()?)?;
    if trial.case.input.trim().is_empty() || trial.case.input.len() > 16_384 {
        return Err(Error::Invalid("Case input must have 1–16384 bytes.".into()));
    }
    check(&app.optimizations, &trial.config).await?;
    let (_, history) = load_history(&app.store, &prefix).await?;
    let draft = output(&app.optimizations, &payload(&trial.config, &trial.case)?).await?;
    let production = match history.labels.get(&Label::Production) {
        Some(version) => {
            let revision = load_revision(&app.store, &prefix, *version).await?;
            match payload(&revision.config, &trial.case) {
                Ok(payload) => output(&app.optimizations, &payload)
                    .await
                    .map(Some)
                    .map_err(|_| "The production model could not complete this case.".into()),
                Err(Error::Invalid(detail)) => Err(detail),
                Err(_) => Err("The production prompt could not render this case.".into()),
            }
        }
        None => Ok(None),
    };
    let (production, production_error) = match production {
        Ok(value) => (value, None),
        Err(detail) => (None, Some(detail)),
    };
    Ok(Json(TrialResult {
        production,
        production_error,
        draft,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[rstest]
    #[case(json!(3), Some("Card 3"))]
    #[case(json!(true), None)]
    fn test_case_respects_integer_contract(#[case] value: Value, #[case] expected: Option<&str>) {
        let prompt = serde_json::from_value(json!({
            "template": "Card {{number}}", "variables": {"number": {"type": "int"}}
        }))
        .unwrap();
        let case =
            serde_json::from_value(json!({"input": "Status", "variables": {"number": value}}))
                .unwrap();
        assert_eq!(render(&prompt, &case).ok().as_deref(), expected);
    }
}
