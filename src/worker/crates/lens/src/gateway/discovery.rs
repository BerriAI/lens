use std::{collections::BTreeSet, num::NonZeroU64, time::Duration};

use lens_inference::{ModelCapacity, OutputLimits};
use serde::Deserialize;

use super::GatewayConfig;
use crate::error::GatewayError;

const ANALYSIS_OUTPUT_TOKENS: u64 = 16_384;

#[derive(Deserialize)]
struct Catalog {
    data: Vec<Model>,
}

#[derive(Deserialize)]
struct Model {
    model_group: String,
    mode: Option<String>,
    supported_endpoints: Option<Vec<String>>,
    input_cost_per_token: Option<f64>,
    output_cost_per_token: Option<f64>,
    #[serde(flatten)]
    cache_rates: lens_analysis::CacheRates,
    max_input_tokens: Option<f64>,
    max_output_tokens: Option<f64>,
}

#[derive(Deserialize)]
struct ModelPrices {
    data: Vec<ModelPrice>,
}

#[derive(Deserialize)]
struct ModelPrice {
    model_name: String,
    model_info: PriceInfo,
}

#[derive(Deserialize)]
struct PriceInfo {
    input_cost_per_token: Option<f64>,
    output_cost_per_token: Option<f64>,
    #[serde(flatten)]
    cache_rates: lens_analysis::CacheRates,
}

pub(super) struct Discovered {
    pub analysis: Vec<lens_analysis::Deployment>,
    pub evaluation: Vec<lens_decisions::Deployment>,
    pub embedding: Vec<String>,
    pub unavailable: usize,
}

pub(super) async fn fetch(
    client: &reqwest::Client,
    connection: &GatewayConfig,
    analysis: &[lens_analysis::Deployment],
    evaluation: &[lens_decisions::Deployment],
) -> Result<Discovered, GatewayError> {
    let endpoint = format!(
        "{}/model_group/info",
        connection.base.as_str().trim_end_matches('/')
    );
    let mut response = client
        .get(endpoint)
        .bearer_auth(&connection.key)
        .send()
        .await
        .map_err(|_| GatewayError::Connection)?;
    if !response.status().is_success() {
        return Err(GatewayError::Rejected {
            status: response.status().as_u16(),
        });
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| GatewayError::Connection)?
    {
        bytes.extend_from_slice(&chunk);
    }
    let catalog: Catalog = serde_json::from_slice(&bytes).map_err(|_| GatewayError::Response)?;
    let prices = if catalog
        .data
        .iter()
        .any(|model| model.mode.as_deref() == Some("chat"))
    {
        client
            .get(format!(
                "{}/model/info",
                connection.base.as_str().trim_end_matches('/')
            ))
            .bearer_auth(&connection.key)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .ok()
    } else {
        None
    };
    let prices = match prices {
        Some(response) if response.status().is_success() => {
            response.json::<ModelPrices>().await.ok()
        }
        _ => None,
    };
    let bundled = lens_analysis::bundled_catalog().map_err(|_| GatewayError::Models)?;
    let mut aliases: BTreeSet<_> = analysis
        .iter()
        .map(|model| model.name.clone())
        .chain(evaluation.iter().map(|model| model.name.clone()))
        .collect();
    let mut discovered = Discovered {
        analysis: Vec::new(),
        evaluation: Vec::new(),
        embedding: Vec::new(),
        unavailable: 0,
    };
    for mut model in catalog.data {
        if model.model_group.trim().is_empty() || !aliases.insert(model.model_group.clone()) {
            continue;
        }
        let native_decisions = model
            .mode
            .as_deref()
            .is_some_and(lens_contract::activity::is_decisions_mode)
            || model
                .supported_endpoints
                .as_ref()
                .is_some_and(|endpoints| endpoints.iter().any(|path| path == "/v1/decisions"));
        if native_decisions {
            let deployment = lens_decisions::Deployment {
                name: model.model_group.clone(),
                model: model.model_group.clone(),
                provider: lens_decisions::Provider::DecisionsCompatible,
                max_input_tokens: model.max_input_tokens.and_then(capacity),
                api_base: Some(connection.base.clone()),
                api_key: Some(lens_decisions::Secret::new(connection.key.clone())),
            };
            if lens_decisions::EvaluationModels::new(
                bundled.clone(),
                vec![deployment.clone()],
                Default::default(),
            )
            .is_ok()
            {
                discovered.evaluation.push(deployment);
            } else {
                discovered.unavailable += 1;
            }
        }
        match model.mode.as_deref() {
            Some("chat") => {
                if let Some(prices) = &prices {
                    let discovered = cache_rates(&model, &prices.data);
                    model.cache_rates.cache_read_input_token_cost = model
                        .cache_rates
                        .cache_read_input_token_cost
                        .or(discovered.cache_read_input_token_cost);
                    model.cache_rates.cache_creation_input_token_cost = model
                        .cache_rates
                        .cache_creation_input_token_cost
                        .or(discovered.cache_creation_input_token_cost);
                    model.cache_rates.cache_creation_input_token_cost_above_1hr = model
                        .cache_rates
                        .cache_creation_input_token_cost_above_1hr
                        .or(discovered.cache_creation_input_token_cost_above_1hr);
                }
                let Some(deployment) = analysis_deployment(model, connection) else {
                    discovered.unavailable += 1;
                    continue;
                };
                if lens_analysis::AnalysisModels::new(
                    bundled.clone(),
                    vec![deployment.clone()],
                    Default::default(),
                )
                .is_ok()
                {
                    discovered.analysis.push(deployment);
                } else {
                    discovered.unavailable += 1;
                }
            }
            Some("embedding") => discovered.embedding.push(model.model_group),
            _ => {}
        }
    }
    Ok(discovered)
}

fn cache_rates(model: &Model, prices: &[ModelPrice]) -> lens_analysis::CacheRates {
    let candidates: Vec<_> = prices
        .iter()
        .filter(|price| price.model_name == model.model_group)
        .collect();
    let Some(first) = candidates.first() else {
        return Default::default();
    };
    if candidates.iter().any(|price| {
        price.model_info.input_cost_per_token != model.input_cost_per_token
            || price.model_info.output_cost_per_token != model.output_cost_per_token
            || price.model_info.cache_rates != first.model_info.cache_rates
    }) {
        return Default::default();
    }
    first.model_info.cache_rates
}

fn analysis_deployment(
    model: Model,
    connection: &GatewayConfig,
) -> Option<lens_analysis::Deployment> {
    let input = model
        .input_cost_per_token
        .filter(|cost| cost.is_finite() && *cost >= 0.0)?;
    let output = model
        .output_cost_per_token
        .filter(|cost| cost.is_finite() && *cost >= 0.0)?;
    let output_capacity = capacity(model.max_output_tokens?)?;
    let input_capacity = match model.max_input_tokens {
        Some(value) => Some(capacity(value)?),
        None => None,
    };
    let mut base = connection.base.clone();
    base.set_path(&format!("{}/v1", base.path().trim_end_matches('/')));
    Some(lens_analysis::Deployment {
        name: model.model_group.clone(),
        model: model.model_group,
        provider: lens_analysis::Provider::OpenAiCompatible,
        api_base: Some(base),
        api_key: lens_analysis::Secret::new(connection.key.clone()),
        input_cost_per_token: Some(input),
        output_cost_per_token: Some(output),
        cache_rates: model.cache_rates,
        capacity: ModelCapacity {
            max_input_tokens: input_capacity,
            max_output_tokens: Some(output_capacity),
        },
        output_limits: OutputLimits {
            max_output_tokens: NonZeroU64::new(output_capacity.get().min(ANALYSIS_OUTPUT_TOKENS)),
            ..Default::default()
        },
    })
}

fn capacity(value: f64) -> Option<NonZeroU64> {
    if !value.is_finite() || value.fract() != 0.0 || value < 1.0 || value >= u64::MAX as f64 {
        return None;
    }
    NonZeroU64::new(value as u64)
}

#[cfg(test)]
mod tests {
    use super::{ANALYSIS_OUTPUT_TOKENS, GatewayConfig, Model, analysis_deployment};
    use rstest::rstest;
    use serde_json::json;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };

    #[rstest]
    #[case::evaluation("evaluation")]
    #[case::decisions("decisions")]
    #[tokio::test]
    async fn discovers_decisions_modes_as_evaluation_deployments(#[case] mode: &str) {
        let gateway = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/model_group/info"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": [{"model_group": "typesafe/jev-latest", "mode": mode}]
            })))
            .mount(&gateway)
            .await;
        let connection = GatewayConfig::new(&gateway.uri(), "fixture-key".into()).unwrap();
        let discovered = super::fetch(&reqwest::Client::new(), &connection, &[], &[])
            .await
            .unwrap();

        assert_eq!(
            discovered
                .evaluation
                .iter()
                .map(|deployment| deployment.model.as_str())
                .collect::<Vec<_>>(),
            vec!["typesafe/jev-latest"]
        );
        assert!(discovered.analysis.is_empty());
        assert_eq!(discovered.unavailable, 0);
    }

    #[rstest]
    #[tokio::test]
    async fn a_chat_deployment_can_also_serve_native_decisions() {
        use lens_server::models::ModelCatalog;
        let gateway = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/model_group/info"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{
                "model_group":"dual", "mode":"chat", "supported_endpoints":["/v1/decisions"],
                "input_cost_per_token":0.0, "output_cost_per_token":0.0, "max_output_tokens":2048
            }, {
                "model_group":"chat", "mode":"chat", "supported_endpoints":["/v1/chat/completions"],
                "input_cost_per_token":0.0, "output_cost_per_token":0.0, "max_output_tokens":2048
            }]})))
            .mount(&gateway)
            .await;
        let models = super::super::Models::new(
            vec![],
            vec![],
            None,
            Some(GatewayConfig::new(&gateway.uri(), "example-key".into()).unwrap()),
        )
        .unwrap();
        assert!(models.refresh().await.connected);
        assert_eq!(models.analysis().models(), ["chat", "dual"]);
        assert_eq!(models.evaluation().models(), ["dual"]);
    }

    #[rstest]
    #[case::large_context(128_000, ANALYSIS_OUTPUT_TOKENS)]
    #[case::small_context(512, 512)]
    fn analysis_starts_below_model_capacity_without_losing_it(
        #[case] capacity: u64,
        #[case] requested: u64,
    ) {
        let model = Model {
            model_group: "analysis".into(),
            mode: Some("chat".into()),
            supported_endpoints: None,
            input_cost_per_token: Some(0.0),
            output_cost_per_token: Some(0.0),
            cache_rates: Default::default(),
            max_input_tokens: Some(200_000.0),
            max_output_tokens: Some(capacity as f64),
        };
        let deployment = analysis_deployment(
            model,
            &GatewayConfig::new("https://gateway.example", "fixture-key".into()).unwrap(),
        )
        .unwrap();
        assert_eq!(
            deployment.capacity.max_output_tokens.unwrap().get(),
            capacity
        );
        assert_eq!(deployment.capacity.max_input_tokens.unwrap().get(), 200_000);
        assert_eq!(
            deployment.output_limits.max_output_tokens.unwrap().get(),
            requested
        );
    }

    #[rstest]
    fn discovered_cache_rates_are_preserved() {
        let model: Model = serde_json::from_value(json!({
            "model_group": "analysis", "mode": "chat", "input_cost_per_token": 0.2,
            "output_cost_per_token": 0.3, "cache_read_input_token_cost": 0.01,
            "cache_creation_input_token_cost": 0.25, "max_output_tokens": 400
        }))
        .unwrap();
        let deployment = analysis_deployment(
            model,
            &GatewayConfig::new("https://gateway.example", "fixture-key".into()).unwrap(),
        )
        .unwrap();
        assert_eq!(
            deployment.cache_rates.cache_read_input_token_cost,
            Some(0.01)
        );
        assert_eq!(
            deployment.cache_rates.cache_creation_input_token_cost,
            Some(0.25)
        );
        assert_eq!(deployment.input_cost_per_token, Some(0.2));
    }

    #[rstest]
    #[case::matching(Some(0.2), 0.01, Some(0.01))]
    #[case::different_base(Some(0.4), 0.01, None)]
    #[case::missing_base(None, 0.01, None)]
    #[case::ambiguous_cache(Some(0.2), 0.02, None)]
    fn cache_discovery_requires_matching_prices_from_every_deployment(
        #[case] input: Option<f64>,
        #[case] read: f64,
        #[case] expected: Option<f64>,
    ) {
        let model: Model = serde_json::from_value(json!({"model_group":"analysis","input_cost_per_token":0.2,"output_cost_per_token":0.3})).unwrap();
        let prices = serde_json::from_value::<super::ModelPrices>(json!({"data":[
            {"model_name":"analysis","model_info":{"input_cost_per_token":0.2,"output_cost_per_token":0.3,"cache_read_input_token_cost":0.01}},
            {"model_name":"analysis","model_info":{"input_cost_per_token":input,"output_cost_per_token":0.3,"cache_read_input_token_cost":read}}
        ]})).unwrap();
        assert_eq!(
            super::cache_rates(&model, &prices.data).cache_read_input_token_cost,
            expected
        );
    }

    #[rstest]
    #[case::advertised(200, Some(0.01))]
    #[case::unavailable(403, None)]
    #[tokio::test]
    async fn model_info_enriches_unknown_models_without_blocking_discovery(
        #[case] status: u16,
        #[case] expected: Option<f64>,
    ) {
        let gateway = MockServer::start().await;
        Mock::given(method("GET")).and(path("/model_group/info"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{"model_group":"unknown-analysis","mode":"chat","input_cost_per_token":0.2,"output_cost_per_token":0.3,"max_input_tokens":10000,"max_output_tokens":400}]})))
            .mount(&gateway).await;
        Mock::given(method("GET")).and(path("/model/info"))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({"data":[{"model_name":"unknown-analysis","model_info":{"input_cost_per_token":0.2,"output_cost_per_token":0.3,"cache_read_input_token_cost":0.01,"cache_creation_input_token_cost":0.25}}]})))
            .mount(&gateway).await;
        let connection = GatewayConfig::new(&gateway.uri(), "fixture-key".into()).unwrap();
        let discovered = super::fetch(&reqwest::Client::new(), &connection, &[], &[])
            .await
            .unwrap();
        assert_eq!(discovered.analysis.len(), 1);
        assert_eq!(
            discovered.analysis[0]
                .cache_rates
                .cache_read_input_token_cost,
            expected
        );
        assert_eq!(discovered.analysis[0].input_cost_per_token, Some(0.2));
    }
}
