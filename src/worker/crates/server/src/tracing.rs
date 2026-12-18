use crate::routing::PublicRoutes;
use std::{future::Future, sync::Arc};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, RawQuery, State},
    http::{HeaderMap, Method, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, Utc};
use lens_auth::{Authentication, ReadScope, SessionRepository, trace_read_scope};
use litellm_traces::{
    ExportedSpanRecord, ExportedTrace, OtelLogPage, OtelLogRecord, QueryScope, SpanDetail,
    SpanErrorPage, Trace, TraceConversationPage, TracePage,
    query::named::ReadAccessParams,
    request::{
        LogListRequest, TraceConversationRequest, TraceDetailRequest, TraceErrorPageRequest,
        TraceSort, TraceSpanRequest,
    },
};
use serde::Serialize;

pub use crate::error::TraceReadError;
use crate::{auth, error::TraceHttpError};
mod mcp;
pub use crate::error::McpAnalysisError;
pub use mcp::{AdminRead, AdminReads, AdminTools};
mod validation;

#[derive(Clone, Debug, Serialize)]
pub struct TraceAgent {
    pub name: String,
    pub runs: u64,
    pub failed_runs: u64,
    pub last_seen: DateTime<Utc>,
    pub frameworks: Vec<String>,
}

#[derive(Serialize)]
pub struct TraceAgentList {
    pub agents: Vec<TraceAgent>,
}

pub trait TraceReader: Send + Sync {
    type Help: Serialize + Send;

    #[allow(clippy::too_many_arguments)]
    fn list(
        &self,
        scope: ReadAccessParams,
        agent: String,
        chats_only: bool,
        include_internal: bool,
        by_last_activity: bool,
        start_ms: i64,
        end_ms: i64,
        cursor: Option<String>,
        limit: u32,
    ) -> impl Future<Output = Result<TracePage, TraceReadError>> + Send;
    fn logs(
        &self,
        scope: QueryScope,
        request: LogListRequest,
    ) -> impl Future<Output = Result<OtelLogPage, TraceReadError>> + Send;
    fn log(
        &self,
        scope: QueryScope,
        record_id: String,
    ) -> impl Future<Output = Result<Option<OtelLogRecord>, TraceReadError>> + Send;
    fn agents(
        &self,
        scope: ReadAccessParams,
        start_ms: i64,
        end_ms: i64,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<TraceAgent>, TraceReadError>> + Send;
    fn trace(
        &self,
        scope: ReadAccessParams,
        trace_id: String,
        request: TraceDetailRequest,
    ) -> impl Future<Output = Result<Option<Trace>, TraceReadError>> + Send;
    fn span(
        &self,
        scope: ReadAccessParams,
        trace_id: String,
        span_id: String,
        request: TraceSpanRequest,
    ) -> impl Future<Output = Result<Option<SpanDetail>, TraceReadError>> + Send;
    fn export_trace(
        &self,
        _scope: ReadAccessParams,
        _trace_id: String,
        _request: TraceSpanRequest,
    ) -> impl Future<Output = Result<Option<ExportedTrace>, TraceReadError>> + Send {
        async { Err(TraceReadError::Unavailable) }
    }
    fn export_span(
        &self,
        _scope: ReadAccessParams,
        _trace_id: String,
        _span_id: String,
        _request: TraceSpanRequest,
    ) -> impl Future<Output = Result<Option<ExportedSpanRecord>, TraceReadError>> + Send {
        async { Err(TraceReadError::Unavailable) }
    }
    fn conversation(
        &self,
        scope: ReadAccessParams,
        trace_id: String,
        request: TraceConversationRequest,
    ) -> impl Future<Output = Result<Option<TraceConversationPage>, TraceReadError>> + Send;
    fn span_error(
        &self,
        scope: ReadAccessParams,
        trace_id: String,
        span_id: String,
        request: TraceErrorPageRequest,
    ) -> impl Future<Output = Result<Option<SpanErrorPage>, TraceReadError>> + Send;
    fn query(
        &self,
        scope: QueryScope,
        sql: String,
    ) -> impl Future<Output = Result<serde_json::Value, TraceReadError>> + Send;
    fn help(
        &self,
        scope: QueryScope,
    ) -> impl Future<Output = Result<Self::Help, TraceReadError>> + Send;
}

#[derive(Clone, Copy, Debug)]
pub struct TraceConfig {
    pub list_limit: u32,
    pub agent_limit: u32,
    pub retention_days: i64,
    pub retry_after_seconds: i64,
}

impl Default for TraceConfig {
    fn default() -> Self {
        Self {
            list_limit: 50,
            agent_limit: 500,
            retention_days: 14,
            retry_after_seconds: 2,
        }
    }
}

struct App<R, B> {
    authentication: Arc<Authentication<R>>,
    reader: B,
    config: TraceConfig,
}

pub fn router<
    R: SessionRepository + lens_auth::mcp::McpRepository + 'static,
    B: TraceReader + 'static,
>(
    authentication: Arc<Authentication<R>>,
    reader: B,
    config: TraceConfig,
) -> Router {
    let pages = |prefix: &str| {
        Router::new()
            .public_route(&format!("{prefix}/v1/traces"), get(list::<R, B, false>))
            .public_route(&format!("{prefix}/v1/logs"), get(logs::<R, B>))
            .public_route(&format!("{prefix}/v1/logs/{{record_id}}"), get(log::<R, B>))
            .public_route(&format!("{prefix}/v1/traces/agents"), get(agents::<R, B>))
            .public_route(&format!("{prefix}/v1/traces/query"), post(query::<R, B>))
            .public_route(&format!("{prefix}/v1/traces/query/help"), get(help::<R, B>))
            .public_route(
                &format!("{prefix}/v1/traces/{{trace_id}}"),
                get(trace::<R, B>),
            )
            .public_route(
                &format!("{prefix}/v1/traces/{{trace_id}}/export"),
                get(export_trace::<R, B>),
            )
            .public_route(
                &format!("{prefix}/v1/traces/{{trace_id}}/conversation"),
                get(conversation::<R, B>),
            )
            .public_route(
                &format!("{prefix}/v1/traces/{{trace_id}}/spans/{{span_id}}"),
                get(span::<R, B>),
            )
            .public_route(
                &format!("{prefix}/v1/traces/{{trace_id}}/spans/{{span_id}}/export"),
                get(export_span::<R, B>),
            )
            .public_route(
                &format!("{prefix}/v1/traces/{{trace_id}}/spans/{{span_id}}/error"),
                get(span_error::<R, B>),
            )
    };
    pages("")
        .merge(pages(crate::routing::PAGE_PREFIX))
        .public_route("/lens/logs", get(logs::<R, B>))
        .public_route("/lens/logs/{record_id}", get(log::<R, B>))
        .public_route(
            "/lens/mcp",
            post(mcp::handle::<R, B>)
                .layer(DefaultBodyLimit::max(crate::routing::MAX_MCP_REQUEST_BYTES)),
        )
        .public_route(
            "/lens/mcp/{connection_id}",
            post(mcp::handle_named::<R, B>)
                .layer(DefaultBodyLimit::max(crate::routing::MAX_MCP_REQUEST_BYTES)),
        )
        .public_route("/lens/traces/chats", get(list::<R, B, true>))
        .public_route(
            "/lens/traces/{trace_id}/conversation",
            get(conversation::<R, B>),
        )
        .layer(DefaultBodyLimit::max(crate::routing::MAX_REQUEST_BYTES))
        .layer(axum::middleware::from_fn(
            crate::routing::redirect_trailing_slash,
        ))
        .with_state(Arc::new(App {
            authentication: authentication.clone(),
            reader,
            config,
        }))
        .merge(crate::connectors::router(authentication))
}

fn scope(identity: &lens_contract::auth::Identity) -> Result<ReadAccessParams, TraceHttpError> {
    match trace_read_scope(identity) {
        Some(ReadScope::AllRows) => Ok(ReadAccessParams {
            all_teams: true,
            user_id: String::new(),
            team_ids: Vec::new(),
        }),
        Some(ReadScope::OwnedRows { user_id, team_ids }) => Ok(ReadAccessParams {
            all_teams: false,
            user_id,
            team_ids,
        }),
        None => Err(TraceHttpError::Forbidden(
            "Not allowed to view agent traces",
        )),
    }
}

fn requested_scope(
    headers: &HeaderMap,
    query: Option<&str>,
) -> Result<Option<String>, TraceHttpError> {
    let bad = || TraceHttpError::Forbidden("This company trace scope is unavailable");
    if let Some(value) = headers.get("x-lens-company-scope") {
        let value = percent_encoding::percent_decode_str(value.to_str().map_err(|_| bad())?)
            .decode_utf8()
            .map_err(|_| bad())?;
        return Ok(Some(value.into_owned()));
    }
    let Some(query) = query else {
        return Ok(None);
    };
    Ok(url::form_urlencoded::parse(query.as_bytes())
        .find_map(|(key, value)| (key == "company_scope").then(|| value.into_owned())))
}

fn selected_scope(
    identity: &lens_contract::auth::Identity,
    headers: &HeaderMap,
    query: Option<&str>,
) -> Result<ReadAccessParams, TraceHttpError> {
    let authorized = scope(identity)?;
    let Some(value) = requested_scope(headers, query)? else {
        return Ok(authorized);
    };
    let bad = || TraceHttpError::Forbidden("This company trace scope is unavailable");
    let requested = value.as_str();
    if authorized.all_teams && matches!(requested, "all" | "workspace") {
        return Ok(authorized);
    }
    if let Some(team) = requested.strip_prefix("team:").filter(|t| !t.is_empty())
        && authorized.all_teams
    {
        return Ok(ReadAccessParams {
            all_teams: false,
            user_id: String::new(),
            team_ids: vec![team.to_owned()],
        });
    }
    let user = if matches!(requested, "self" | "workspace") {
        identity.user_id.as_deref()
    } else {
        requested.strip_prefix("user:")
    };
    if let Some(user) = user.filter(|id| !id.is_empty())
        && (authorized.all_teams || authorized.user_id == user)
    {
        return Ok(ReadAccessParams {
            all_teams: false,
            user_id: user.to_owned(),
            team_ids: Vec::new(),
        });
    }
    Err(bad())
}

fn query_scope(
    identity: &lens_contract::auth::Identity,
    headers: &HeaderMap,
    query: Option<&str>,
) -> Result<QueryScope, TraceHttpError> {
    if trace_read_scope(identity).is_none() {
        return Err(TraceHttpError::Forbidden("Not allowed to view logs"));
    }
    let scope = selected_scope(identity, headers, query)?;
    Ok(if scope.all_teams {
        QueryScope::All
    } else {
        QueryScope::Owned {
            user_id: scope.user_id,
            team_ids: scope.team_ids,
        }
    })
}

fn read_error(source: TraceReadError, config: TraceConfig) -> TraceHttpError {
    TraceHttpError::Read {
        source,
        retry_after_seconds: config.retry_after_seconds,
    }
}

async fn list<R: SessionRepository, B: TraceReader, const CHATS_ONLY: bool>(
    State(app): State<Arc<App<R, B>>>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<TracePage>, TraceHttpError> {
    let identity = auth::slack_identity(&app.authentication, &headers, &method).await?;
    let request = validation::list(query.as_deref(), app.config)?;
    let now = Utc::now().timestamp_millis();
    let page = app
        .reader
        .list(
            selected_scope(&identity, &headers, query.as_deref())?,
            request.agent.unwrap_or_default(),
            CHATS_ONLY,
            request.include_internal.unwrap_or(false),
            request.sort == Some(TraceSort::LastActivity),
            request.start_ms.unwrap_or(now - 86_400_000),
            request.end_ms.unwrap_or(now),
            request.cursor,
            app.config.list_limit,
        )
        .await
        .map_err(|error| read_error(error, app.config))?;
    Ok(Json(page))
}

async fn logs<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<OtelLogPage>, TraceHttpError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let request = validation::logs(query.as_deref(), app.config)?;
    let page = app
        .reader
        .logs(query_scope(&identity, &headers, query.as_deref())?, request)
        .await
        .map_err(|error| read_error(error, app.config))?;
    Ok(Json(page))
}

async fn log<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    Path(record_id): Path<String>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<OtelLogRecord>, TraceHttpError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let value = app
        .reader
        .log(
            query_scope(&identity, &headers, query.as_deref())?,
            record_id.clone(),
        )
        .await
        .map_err(|error| read_error(error, app.config))?
        .ok_or(TraceHttpError::MissingLog(record_id))?;
    Ok(Json(value))
}

async fn agents<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<TraceAgentList>, TraceHttpError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let (start_ms, end_ms) = validation::agents(query.as_deref(), app.config)?;
    let now = Utc::now().timestamp_millis();
    let start = now.saturating_sub(app.config.retention_days.saturating_mul(86_400_000));
    let agents = app
        .reader
        .agents(
            selected_scope(&identity, &headers, query.as_deref())?,
            start_ms.unwrap_or(start),
            end_ms.unwrap_or(now),
            app.config.agent_limit,
        )
        .await
        .map_err(|error| read_error(error, app.config))?;
    Ok(Json(TraceAgentList { agents }))
}

async fn trace<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<Trace>, TraceHttpError> {
    let identity = auth::slack_identity(&app.authentication, &headers, &method).await?;
    let request = validation::detail(query.as_deref())?;
    let trace = app
        .reader
        .trace(
            selected_scope(&identity, &headers, query.as_deref())?,
            id.clone(),
            request,
        )
        .await
        .map_err(|error| read_error(error, app.config))?
        .ok_or(TraceHttpError::MissingTrace(id))?;
    Ok(Json(trace))
}

async fn span<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    Path((id, span)): Path<(String, String)>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<SpanDetail>, TraceHttpError> {
    let identity = auth::slack_identity(&app.authentication, &headers, &method).await?;
    let request = validation::span(query.as_deref());
    let value = app
        .reader
        .span(
            selected_scope(&identity, &headers, query.as_deref())?,
            id,
            span.clone(),
            request,
        )
        .await
        .map_err(|error| read_error(error, app.config))?
        .ok_or(TraceHttpError::MissingSpan(span))?;
    Ok(Json(value))
}

fn safe_filename_part(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['_', '.']);
    if trimmed.is_empty() {
        "unknown".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn json_attachment<T: Serialize>(filename: String, body: T) -> Response {
    (
        [(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )],
        Json(body),
    )
        .into_response()
}

async fn export_trace<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Response, TraceHttpError> {
    let identity = auth::slack_identity(&app.authentication, &headers, &method).await?;
    let request = validation::span(query.as_deref());
    let exported = app
        .reader
        .export_trace(
            selected_scope(&identity, &headers, query.as_deref())?,
            id.clone(),
            request,
        )
        .await
        .map_err(|error| read_error(error, app.config))?
        .ok_or(TraceHttpError::MissingTrace(id))?;
    let filename = format!("trace-{}.json", safe_filename_part(&exported.trace_id));
    Ok(json_attachment(filename, exported))
}

async fn export_span<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    Path((id, span)): Path<(String, String)>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Response, TraceHttpError> {
    let identity = auth::slack_identity(&app.authentication, &headers, &method).await?;
    let request = validation::span(query.as_deref());
    let exported = app
        .reader
        .export_span(
            selected_scope(&identity, &headers, query.as_deref())?,
            id,
            span.clone(),
            request,
        )
        .await
        .map_err(|error| read_error(error, app.config))?
        .ok_or(TraceHttpError::MissingSpan(span))?;
    let filename = format!(
        "span-{}-{}.json",
        safe_filename_part(&exported.trace_id),
        safe_filename_part(&exported.span.span_id),
    );
    Ok(json_attachment(filename, exported))
}

async fn conversation<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<TraceConversationPage>, TraceHttpError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let request = validation::conversation(query.as_deref())?;
    let value = app
        .reader
        .conversation(
            selected_scope(&identity, &headers, query.as_deref())?,
            id.clone(),
            request,
        )
        .await
        .map_err(|error| read_error(error, app.config))?
        .ok_or(TraceHttpError::MissingTrace(id))?;
    Ok(Json(value))
}

async fn span_error<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    Path((id, span)): Path<(String, String)>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<SpanErrorPage>, TraceHttpError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let request = validation::error_page(query.as_deref())?;
    let value = app
        .reader
        .span_error(
            selected_scope(&identity, &headers, query.as_deref())?,
            id,
            span,
            request,
        )
        .await
        .map_err(|error| read_error(error, app.config))?
        .ok_or(TraceHttpError::MissingDiagnostic)?;
    Ok(Json(value))
}

async fn query<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
    body: axum::body::Bytes,
) -> Result<Json<serde_json::Value>, TraceHttpError> {
    use crate::datasets::validation::{Model, parse_body, request};
    let parsed = parse_body(&body, &headers)?;
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let scope = query_scope(&identity, &headers, query.as_deref())?;
    let request: litellm_traces::request::TraceQueryRequest = request(parsed, Model::Query)?;
    Ok(Json(
        app.reader
            .query(scope, request.sql)
            .await
            .map_err(TraceHttpError::Query)?,
    ))
}

async fn help<R: SessionRepository, B: TraceReader>(
    State(app): State<Arc<App<R, B>>>,
    headers: HeaderMap,
    method: Method,
    RawQuery(query): RawQuery,
) -> Result<Json<B::Help>, TraceHttpError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    Ok(Json(
        app.reader
            .help(query_scope(&identity, &headers, query.as_deref())?)
            .await
            .map_err(|_| TraceHttpError::Help)?,
    ))
}

#[cfg(test)]
mod tests {
    use rstest::rstest;

    use super::safe_filename_part;

    #[rstest]
    #[case::valid("abc-123_def.456", "abc-123_def.456")]
    #[case::traversal_and_quotes("../trace\"id/1", "trace_id_1")]
    #[case::only_separators("///", "unknown")]
    fn sanitizes_attachment_filename_parts(#[case] input: &str, #[case] expected: &str) {
        assert_eq!(safe_filename_part(input), expected);
    }
}
