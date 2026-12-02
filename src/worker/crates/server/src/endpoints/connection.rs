use std::{
    collections::BTreeMap,
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use lens_contract::agent_io::{
    AgentIo, AgentRequest, Completion, InputBinding, InputSource, JsonPointer, OutputMapping,
    SubmitMethod,
};
use lens_evals_sdk::agent::Executor;
use litellm_http::media::PublicDnsResolver;
use reqwest::dns::Resolve;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use crate::ApiError;

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Mapping {
    pub input_pointer: JsonPointer,
    pub output_pointer: JsonPointer,
    #[serde(default = "include_request_id")]
    pub include_request_id: bool,
}

fn include_request_id() -> bool {
    true
}

impl Default for Mapping {
    fn default() -> Self {
        Self {
            include_request_id: true,
            input_pointer: "/input".to_owned().try_into().expect("static pointer"),
            output_pointer: "/output".to_owned().try_into().expect("static pointer"),
        }
    }
}

impl Mapping {
    pub(super) fn contract(&self, url: &Url) -> Result<AgentIo, ApiError> {
        let pointer = self.input_pointer.as_str();
        if pointer.is_empty() || pointer.len() > 512 || pointer.split('/').count() > 32 {
            return Err(ApiError::InvalidRequest(
                "Choose an input field in the JSON request",
            ));
        }
        let mut body = Value::String(String::new());
        for token in pointer
            .split('/')
            .skip(1)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            let field = token.replace("~1", "/").replace("~0", "~");
            body = if let Ok(index) = field.parse::<usize>()
                && index.to_string() == field
            {
                if index > 1024 {
                    return Err(ApiError::InvalidRequest(
                        "Input array index exceeds the request size limit",
                    ));
                }
                let mut items = vec![Value::Null; index];
                items.push(body);
                Value::Array(items)
            } else {
                json!({field: body})
            };
        }
        let Value::Object(mut body) = body else {
            return Err(ApiError::InvalidRequest(
                "The request body must be a JSON object",
            ));
        };
        let mut input = vec![InputBinding {
            source: InputSource::CaseInput,
            target: self.input_pointer.clone(),
        }];
        if self.include_request_id && !body.contains_key("request_id") {
            body.insert("request_id".into(), json!(""));
            input.push(InputBinding {
                source: InputSource::TrialRequestId,
                target: "/request_id".to_owned().try_into().expect("static pointer"),
            });
        }
        let io = AgentIo {
            version: 1,
            connection: "registered-agent".into(),
            base_url: None,
            submit: AgentRequest {
                method: SubmitMethod::Post,
                path: url.path().to_owned(),
                json: body,
                accepted_status: 200,
            },
            input,
            completion: Completion::Immediate {},
            output: OutputMapping {
                pointer: self.output_pointer.clone(),
                require_nonempty: true,
            },
            trace: None,
        };
        io.validate().map_err(|_| {
            ApiError::InvalidRequest("Invalid endpoint path or input/output mapping")
        })?;
        Ok(io)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TrustedEndpoint {
    url: String,
    bearer_token_env: Option<String>,
}

#[derive(Clone, Default)]
pub struct EndpointPolicy(BTreeMap<String, Option<String>>);

pub(super) fn endpoint_url(value: &str) -> Result<Url, ApiError> {
    let invalid = || {
        ApiError::InvalidRequest(
            "Enter a full HTTP or HTTPS endpoint without credentials, a query or a fragment",
        )
    };
    let url = Url::parse(value).map_err(|_| invalid())?;
    if value.len() > 4096
        || !matches!(url.scheme(), "https" | "http")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(url)
}

impl EndpointPolicy {
    pub fn parse(value: &str) -> Result<Self, ApiError> {
        let entries: Vec<TrustedEndpoint> = serde_json::from_str(value).map_err(|_| {
            ApiError::InvalidRequest(
                "LENS_AGENT_ENDPOINTS must be a JSON array of endpoint configurations",
            )
        })?;
        let mut trusted = BTreeMap::new();
        for entry in entries {
            let url = endpoint_url(&entry.url)?;
            if entry.bearer_token_env.as_ref().is_some_and(|name| {
                name.is_empty() || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
            }) {
                return Err(ApiError::InvalidRequest(
                    "bearer_token_env must name an environment variable",
                ));
            }
            if trusted
                .insert(url.to_string(), entry.bearer_token_env)
                .is_some()
            {
                return Err(ApiError::InvalidRequest(
                    "Duplicate configured agent endpoint",
                ));
            }
        }
        Ok(Self(trusted))
    }

    pub(super) async fn executor(&self, url: &Url, io: AgentIo) -> Result<Executor, ApiError> {
        let mut client = reqwest::Client::builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10));
        let token = match self.0.get(url.as_str()) {
            Some(name) => name
                .as_ref()
                .map(|name| {
                    std::env::var(name)
                        .ok()
                        .filter(|value| !value.trim().is_empty())
                        .ok_or(ApiError::InvalidRequest(
                            "The configured agent credential is unavailable",
                        ))
                })
                .transpose()?,
            None => {
                if url.scheme() != "https" {
                    return Err(ApiError::InvalidRequest(
                        "Use HTTPS or configure this exact endpoint in LENS_AGENT_ENDPOINTS",
                    ));
                }
                let host = url
                    .host_str()
                    .ok_or(ApiError::InvalidRequest("Missing endpoint host"))?
                    .trim_matches(['[', ']']);
                let port = url
                    .port_or_known_default()
                    .ok_or(ApiError::InvalidRequest("Missing endpoint port"))?;
                let rejected = || {
                    ApiError::InvalidRequest(
                        "Could not resolve a public address. Configure private endpoints in LENS_AGENT_ENDPOINTS",
                    )
                };
                let addresses: Vec<_> = if let Ok(IpAddr::V6(ip)) = host.parse() {
                    vec![SocketAddr::new(IpAddr::V6(ip), port)]
                } else {
                    let name = host.parse().map_err(|_| rejected())?;
                    tokio::time::timeout(Duration::from_secs(5), PublicDnsResolver.resolve(name))
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .ok_or_else(rejected)?
                        .map(|address| SocketAddr::new(address.ip(), port))
                        .collect()
                };
                if addresses.is_empty() || addresses.iter().any(|a| !routable_destination(a.ip())) {
                    return Err(rejected());
                }
                client = client.resolve_to_addrs(host, &addresses);
                None
            }
        };
        let http = client
            .build()
            .map_err(|_| ApiError::InvalidRequest("Could not connect to the endpoint"))?;
        let mut origin = url.clone();
        origin.set_path("/");
        Executor::registered(io, origin, http, token)
            .map_err(|_| ApiError::InvalidRequest("Invalid agent endpoint configuration"))
    }
}

fn routable_destination(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.octets() != [168, 63, 129, 16],
        IpAddr::V6(ip) => {
            matches!(ip.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    ip.segments(),
                    [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x2002, ..] | [0x3fff, 0..=0xfff, ..]
                )
        }
    }
}
