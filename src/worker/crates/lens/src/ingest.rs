use crate::{Error, State};
use axum::{
    body::{Body, to_bytes},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use flate2::read::MultiGzDecoder;
use litellm_traces::{DecodedSpan, Tenant};
use litellm_traces_clickhouse::{InsertTable, insert_shared_rows};
use prost::Message;
use std::{collections::BTreeMap, io::Read, sync::Arc, time::Duration};
use tokio::sync::OwnedSemaphorePermit;

pub const UPLOAD_TIMEOUT: Duration = Duration::from_secs(30);
pub const MAX_UPLOAD_BYTES: usize = 32 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES: usize = 32 * 1024 * 1024;

#[derive(Message)]
struct OtlpError {
    #[prost(int32, tag = "1")]
    code: i32,
    #[prost(string, tag = "2")]
    message: String,
}

fn decompress(payload: &[u8], encoding: Option<&str>) -> Result<Vec<u8>, Error> {
    if payload.len() > MAX_UPLOAD_BYTES {
        return Err(Error::TooLarge);
    }
    match encoding {
        None | Some("identity" | "") => Ok(payload.to_vec()),
        Some("gzip") => {
            let mut decoded = Vec::new();
            MultiGzDecoder::new(payload)
                .take(MAX_DECOMPRESSED_BYTES as u64 + 1)
                .read_to_end(&mut decoded)
                .map_err(|_| Error::InvalidRequest)?;
            if decoded.len() > MAX_DECOMPRESSED_BYTES {
                return Err(Error::TooLarge);
            }
            Ok(decoded)
        }
        Some(_) => Err(Error::InvalidRequest),
    }
}

pub fn response(content_type: Option<&str>, outcome: Result<(), Error>) -> Response {
    let status = outcome
        .as_ref()
        .map(|_| StatusCode::OK)
        .unwrap_or_else(|error| error.status());
    let message = status.canonical_reason().unwrap_or("Trace request failed");
    let rpc_code = match status {
        StatusCode::OK => 0,
        StatusCode::BAD_REQUEST => 3,
        StatusCode::UNAUTHORIZED => 16,
        StatusCode::PAYLOAD_TOO_LARGE | StatusCode::TOO_MANY_REQUESTS => 8,
        StatusCode::CONFLICT => 10,
        StatusCode::SERVICE_UNAVAILABLE => 14,
        _ => 2,
    };
    let protobuf = content_type.is_some_and(|value| {
        value.split(';').next().is_some_and(|value| {
            ["application/x-protobuf", "application/protobuf"]
                .iter()
                .any(|media_type| value.trim().eq_ignore_ascii_case(media_type))
        })
    });
    let (body, media_type) = if protobuf {
        (
            if outcome.is_ok() {
                Vec::new()
            } else {
                OtlpError {
                    code: rpc_code,
                    message: message.into(),
                }
                .encode_to_vec()
            },
            "application/x-protobuf",
        )
    } else {
        (
            if outcome.is_ok() {
                b"{}".to_vec()
            } else {
                serde_json::json!({"code": rpc_code, "message": message})
                    .to_string()
                    .into_bytes()
            },
            "application/json",
        )
    };
    let mut response = (status, [(http::header::CONTENT_TYPE, media_type)], body).into_response();
    if matches!(
        status,
        StatusCode::SERVICE_UNAVAILABLE | StatusCode::TOO_MANY_REQUESTS
    ) {
        response
            .headers_mut()
            .insert("retry-after", http::HeaderValue::from_static("5"));
    }
    response
}

pub async fn receive(state: Arc<State>, headers: HeaderMap, body: Body, logs: bool) -> Response {
    let content_type = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let outcome = receive_authorized(state, &headers, body, logs).await;
    response(content_type.as_deref(), outcome)
}

async fn receive_authorized(
    state: Arc<State>,
    headers: &HeaderMap,
    body: Body,
    logs: bool,
) -> Result<(), Error> {
    let sender = if state.authorize_service(headers).is_ok() {
        Sender::Gateway(forwarded_owner(headers))
    } else {
        Sender::Tenant(state.credentials.tenant(headers)?)
    };
    state.require_storage()?;
    let permit = state
        .ingest_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::Unavailable)?;
    let payload = tokio::time::timeout(UPLOAD_TIMEOUT, to_bytes(body, MAX_UPLOAD_BYTES))
        .await
        .map_err(|_| Error::Unavailable)?
        .map_err(|_| Error::TooLarge)?;
    let content_type = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let encoding = headers
        .get("content-encoding")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    tokio::spawn(store(
        state,
        payload,
        encoding,
        content_type,
        sender,
        logs,
        permit,
    ))
    .await
    .map_err(|_| Error::Unavailable)?
}

async fn store(
    state: Arc<State>,
    payload: bytes::Bytes,
    encoding: Option<String>,
    content_type: Option<String>,
    sender: Sender,
    logs: bool,
    permit: OwnedSemaphorePermit,
) -> Result<(), Error> {
    let (logs, spans, _permit) = tokio::task::spawn_blocking(move || {
        let payload = decompress(&payload, encoding.as_deref())?;
        let tenant = match sender {
            Sender::Tenant(tenant) => tenant,
            Sender::Gateway(forwarded) if logs => forwarded,
            Sender::Gateway(forwarded) => {
                let spans = gateway_span_rows(&payload, content_type.as_deref(), &forwarded)?;
                return Ok((Vec::new(), spans, permit));
            }
        };
        let (logs, spans) = if logs {
            let batch = litellm_traces::decode_otlp_log_batch(&payload, content_type.as_deref())
                .map_err(litellm_traces_clickhouse::Error::from)?;
            (
                litellm_traces_clickhouse::log_rows(batch.records, &tenant)?,
                litellm_traces_clickhouse::span_rows(batch.claude_spans, &tenant),
            )
        } else {
            match litellm_traces::decode_otlp(&payload, content_type.as_deref()) {
                Ok(spans) if !spans.is_empty() => (
                    Vec::new(),
                    litellm_traces_clickhouse::span_rows(spans, &tenant),
                ),
                trace_result => {
                    if let Ok(batch) =
                        litellm_traces::decode_otlp_log_batch(&payload, content_type.as_deref())
                        && (!batch.claude_spans.is_empty()
                            || batch.records.iter().any(|record| record.codex.is_some()))
                    {
                        (
                            litellm_traces_clickhouse::log_rows(batch.records, &tenant)?,
                            litellm_traces_clickhouse::span_rows(batch.claude_spans, &tenant),
                        )
                    } else {
                        let spans = trace_result.map_err(litellm_traces_clickhouse::Error::from)?;
                        (
                            Vec::new(),
                            litellm_traces_clickhouse::span_rows(spans, &tenant),
                        )
                    }
                }
            }
        };
        Ok::<_, Error>((logs, spans, permit))
    })
    .await
    .map_err(|_| Error::Unavailable)??;
    let arrived = !logs.is_empty() || !spans.is_empty();
    let spans_arrived = !spans.is_empty();
    insert_shared_rows(
        &state.storage.client,
        state.storage.config.storage().writer(),
        state.storage.config.storage().database(),
        InsertTable::OtelLogs,
        logs,
    )
    .await?;
    insert_shared_rows(
        &state.storage.client,
        state.storage.config.storage().writer(),
        state.storage.config.storage().database(),
        InsertTable::OtelTraces,
        spans,
    )
    .await?;
    if arrived {
        state.wake.notify();
    }
    if spans_arrived {
        state.summary_wake.notify();
    }
    Ok(())
}

enum Sender {
    Tenant(Tenant),
    Gateway(Tenant),
}

fn forwarded_owner(headers: &HeaderMap) -> Tenant {
    let named = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    let label = |name: &str| {
        percent_encoding::percent_decode_str(&named(name))
            .decode_utf8()
            .ok()
            .filter(|value| !value.chars().any(char::is_control))
            .map(|value| value.into_owned())
            .unwrap_or_default()
    };
    Tenant {
        team_id: named("x-litellm-team-id"),
        api_key_hash: named("x-litellm-api-key-hash"),
        org_id: named("x-litellm-org-id"),
        user_id: named("x-litellm-user-id"),
        key_alias: label("x-litellm-key-alias"),
        user_email: label("x-litellm-user-email"),
    }
}

fn gateway_owner(attributes: &BTreeMap<String, String>) -> Option<Tenant> {
    let stamp = |key: &str| attributes.get(key).cloned().unwrap_or_default();
    attributes
        .contains_key("litellm.api_key.hash")
        .then(|| Tenant {
            team_id: stamp("litellm.team.id"),
            api_key_hash: stamp("litellm.api_key.hash"),
            org_id: stamp("litellm.metadata.user_api_key_org_id"),
            user_id: stamp("litellm.metadata.user_api_key_user_id"),
            key_alias: stamp("metadata.user_api_key_alias"),
            user_email: stamp("metadata.user_api_key_user_email"),
        })
}

fn gateway_telemetry_request(span: &DecodedSpan) -> bool {
    if span.scope_name.as_str() != "litellm" || span.name != "litellm_request" {
        return false;
    }
    let Some(route) = span.attributes.get("http.route") else {
        return false;
    };
    let route = route
        .strip_prefix("/lens/")
        .unwrap_or_else(|| route.trim_start_matches('/'));
    let mut segments = route.split('/');
    segments.next() == Some("v1") && matches!(segments.next(), Some("traces" | "logs"))
}

fn unlinked_gateway_auth_failure(span: &DecodedSpan) -> bool {
    span.scope_name.as_str() == "litellm"
        && span.name == "Failed Proxy Server Request"
        && span.normalized.model.is_none()
        && !["http.route", "session.id", "lens.original_trace_id"]
            .iter()
            .any(|key| span.attributes.get(*key).is_some_and(|v| !v.is_empty()))
        && span
            .resource_attributes
            .get("session.id")
            .is_none_or(String::is_empty)
        && [
            "Authentication Error, Malformed API Key passed in.",
            "Authentication Error, No api key passed in.",
        ]
        .iter()
        .any(|prefix| span.status_message.starts_with(prefix))
}

fn gateway_span_rows(
    payload: &[u8],
    content_type: Option<&str>,
    forwarded: &Tenant,
) -> Result<Vec<litellm_traces_clickhouse::InsertRow>, Error> {
    let spans = litellm_traces::decode_otlp(payload, content_type)
        .map_err(litellm_traces_clickhouse::Error::from)?;
    let native_export = forwarded == &Tenant::default();
    let owners: BTreeMap<String, Tenant> = spans
        .iter()
        .filter_map(|span| Some((span.trace_id.clone(), gateway_owner(&span.attributes)?)))
        .collect();
    let mut traces: BTreeMap<String, Vec<DecodedSpan>> = BTreeMap::new();
    for span in spans {
        traces.entry(span.trace_id.clone()).or_default().push(span);
    }
    Ok(traces
        .into_iter()
        .flat_map(|(trace_id, mut spans)| {
            let owner = if forwarded.api_key_hash.is_empty() {
                owners.get(&trace_id).unwrap_or(forwarded)
            } else {
                forwarded
            };
            if native_export {
                spans.retain(|span| !gateway_telemetry_request(span));
                if owner == &Tenant::default() && spans.iter().all(unlinked_gateway_auth_failure) {
                    return Vec::new();
                }
            }
            litellm_traces_clickhouse::span_rows(spans, owner)
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::{MAX_DECOMPRESSED_BYTES, OtlpError, decompress, response};
    use crate::Error;
    use axum::body::to_bytes;
    use prost::Message;
    use rstest::rstest;

    #[rstest]
    #[case::at_limit(MAX_DECOMPRESSED_BYTES, true)]
    #[case::over_limit(MAX_DECOMPRESSED_BYTES + 1, false)]
    fn gzip_expansion_is_bounded(#[case] size: usize, #[case] accepted: bool) {
        use std::io::Write;

        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&vec![b'x'; size]).unwrap();
        let compressed = encoder.finish().unwrap();
        match decompress(&compressed, Some("gzip")) {
            Ok(decoded) => {
                assert!(accepted);
                assert_eq!(decoded.len(), size);
            }
            Err(Error::TooLarge) => assert!(!accepted),
            Err(error) => panic!("unexpected decode error: {error}"),
        }
    }

    #[rstest]
    #[case::invalid_request(Error::InvalidRequest, 400, 3, false)]
    #[case::unauthenticated(Error::Unauthorized, 401, 16, false)]
    #[case::payload_too_large(Error::TooLarge, 413, 8, false)]
    #[case::credentials_pending(Error::CredentialsPending, 429, 8, true)]
    #[case::storage_unavailable(Error::Unavailable, 503, 14, true)]
    #[case::conflict(Error::TraceChanged, 409, 10, false)]
    #[tokio::test]
    async fn rejected_batches_have_matching_http_and_rpc_errors(
        #[case] error: Error,
        #[case] http_status: u16,
        #[case] rpc_code: i32,
        #[case] retryable: bool,
        #[values("application/json", "application/x-protobuf")] content_type: &str,
    ) {
        let reply = response(Some(content_type), Err(error));
        assert_eq!(reply.status().as_u16(), http_status);
        assert_eq!(reply.headers()["content-type"], content_type);
        assert_eq!(
            reply
                .headers()
                .get("retry-after")
                .map(|v| v.to_str().unwrap()),
            retryable.then_some("5")
        );
        let message = reply.status().canonical_reason().unwrap();
        let body = to_bytes(reply.into_body(), 1024).await.unwrap();
        if content_type == "application/x-protobuf" {
            let status = OtlpError::decode(body).unwrap();
            assert_eq!(status.code, rpc_code);
            assert_eq!(status.message, message);
        } else {
            let status: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                status,
                serde_json::json!({"code": rpc_code, "message": message})
            );
        }
    }

    #[rstest]
    #[case("application/protobuf")]
    #[case("APPLICATION/PROTOBUF; charset=utf-8")]
    #[tokio::test]
    async fn protobuf_media_type_aliases_receive_protobuf_responses(#[case] content_type: &str) {
        let reply = response(Some(content_type), Err(Error::InvalidRequest));
        assert_eq!(reply.headers()["content-type"], "application/x-protobuf");
        let body = to_bytes(reply.into_body(), 1024).await.unwrap();
        let status = OtlpError::decode(body).unwrap();
        assert_eq!(status.code, 3);
    }

    #[rstest]
    #[case::json("application/json", b"{}")]
    #[case::protobuf("application/x-protobuf", b"")]
    #[tokio::test]
    async fn accepted_batches_keep_the_empty_export_response(
        #[case] content_type: &str,
        #[case] expected: &[u8],
    ) {
        let reply = response(Some(content_type), Ok(()));
        assert_eq!(reply.status(), 200);
        assert_eq!(reply.headers()["content-type"], content_type);
        assert!(!reply.headers().contains_key("retry-after"));
        assert_eq!(to_bytes(reply.into_body(), 1024).await.unwrap(), expected);
    }
}
