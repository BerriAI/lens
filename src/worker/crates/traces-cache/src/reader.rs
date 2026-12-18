use std::{collections::HashMap, sync::Arc, time::Duration};

use crate::{
    ReadError, Snapshot, SnapshotCache, SnapshotKey, StoreError, TraceStore,
    cache::{Freshness, ListCache},
    cursor::{
        ErrorPosition, SpanPosition, decode_cursor, encode_cursor, error_position, trace_position,
    },
    list::{list_summaries, run_batches},
    spend::spend,
};
use litellm_traces::{
    ExportedSpan, ExportedSpanDetail, ExportedSpanRecord, ExportedTrace, SpanDetail, SpanErrorPage,
    SpanEvent, Trace, TracePage, TraceSummary,
    query::named::{
        ListTracesParams, ListTracesRow, ReadAccessParams, SpanDetailParams, SpanDetailRow,
        SpanErrorParams, TraceIdentityParams, TraceSpanDetailsParams, TraceSpansParams,
    },
    request::{TRACE_PAGE_SIZE_MAX, TRACE_PAGE_SIZE_MIN},
    resolve_trace, to_ui_content,
};

const SNAPSHOT_CACHE_BYTES: usize = 64 * 1024 * 1024;

const SNAPSHOT_IDLE: Duration = Duration::from_secs(120);

/// A read that found no trace, kept apart from failures so single-flight waiters share it
/// without it being cached.
pub(super) enum Miss<E> {
    Absent,
    Read(ReadError<E>),
}

impl<E> From<crate::Error> for Miss<E> {
    fn from(error: crate::Error) -> Self {
        Self::Read(error.into())
    }
}

fn settle<T, E>(result: Result<T, Arc<Miss<E>>>) -> Result<Option<T>, ReadError<E>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(miss) => match &*miss {
            Miss::Absent => Ok(None),
            Miss::Read(error) => Err(error.clone()),
        },
    }
}

pub struct TraceReader {
    snapshots: SnapshotCache,
    pub(super) lists: ListCache,
    pub(super) response_bytes: usize,
}

impl TraceReader {
    pub fn invalidate_all(&self) {
        self.snapshots.invalidate_all();
        self.lists.runs.invalidate_all();
        self.lists.limits.invalidate_all();
    }

    pub fn new(response_bytes: usize) -> Self {
        Self {
            snapshots: SnapshotCache::new(SNAPSHOT_CACHE_BYTES, SNAPSHOT_IDLE),
            lists: ListCache::new(),
            response_bytes,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn list_traces<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        agent: &str,
        include_internal: bool,
        by_last_activity: bool,
        start_ms: i64,
        end_ms: i64,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<TracePage, ReadError<S::Error>> {
        if limit == 0 {
            return Err(ReadError::InvalidParameters);
        }
        let (cursor_ms, cursor_trace_id) = trace_position(cursor)?;
        let scope = SnapshotKey::scope(store.source(), access)?;
        let accepted = self.lists.limits.get(&scope).await.unwrap_or(u32::MAX);
        let mut params = ListTracesParams {
            access: access.clone(),
            agent: agent.to_owned(),
            include_internal,
            by_last_activity,
            start_ms,
            end_ms,
            cursor_ms,
            cursor_trace_id,
            limit: limit.min(500).min(accepted),
        };
        match store.summary_page(&params).await {
            Ok(Some(page)) => {
                return Ok(TracePage {
                    data: page.data,
                    next_cursor: page.next_position.as_ref().map(encode_cursor),
                });
            }
            Err(error) => tracing::warn!(%error, "stored trace page unavailable"),
            Ok(None) => {}
        }
        let page = loop {
            match store.list_runs(&params).await {
                Err(StoreError::TooLarge) if params.limit > 1 => {
                    params.limit /= 2;
                    self.lists.limits.insert(scope.clone(), params.limit).await;
                }
                Err(StoreError::TooLarge) => return Err(ReadError::TooLarge),
                result => break result.map_err(map_store_error)?,
            }
        };
        let next_cursor = page
            .last()
            .filter(|_| page.len() == params.limit as usize)
            .map(|last| {
                let position = if by_last_activity {
                    last.start_ms + last.duration_ms
                } else {
                    last.start_ms
                };
                encode_cursor(&(position, &last.trace_ref))
            });
        let data = self.page_summaries(store, access, &page).await?;
        Ok(TracePage { data, next_cursor })
    }

    pub async fn page_summaries<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        page: &[ListTracesRow],
    ) -> Result<Vec<TraceSummary>, ReadError<S::Error>> {
        let stored = match store.summaries(access, page).await {
            Ok(summaries) => summaries,
            Err(error) => {
                tracing::warn!(%error, "stored trace summaries unavailable");
                Vec::new()
            }
        };
        let mut summaries: HashMap<_, _> = stored
            .into_iter()
            .map(|summary| (summary.trace_ref.clone(), summary))
            .collect();
        let unresolved: Vec<_> = page
            .iter()
            .filter(|row| !summaries.contains_key(&row.trace_ref))
            .cloned()
            .collect();
        for batch in run_batches(&unresolved) {
            summaries.extend(
                list_summaries(self, store, access, batch)
                    .await?
                    .into_iter()
                    .map(|summary| (summary.trace_ref.clone(), summary)),
            );
        }
        Ok(page
            .iter()
            .filter_map(|row| summaries.remove(&row.trace_ref))
            .collect())
    }

    pub async fn get_trace<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        trace_id: &str,
        trace_ref: &str,
    ) -> Result<Option<Trace>, ReadError<S::Error>> {
        let Some(trace_ref) = reference(store, access, trace_id, trace_ref).await? else {
            return Ok(None);
        };
        Ok(self
            .current(store, access, trace_id, &trace_ref)
            .await?
            .map(|snapshot| snapshot.trace().clone()))
    }

    pub async fn get_trace_page<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        trace_id: &str,
        trace_ref: &str,
        cursor: Option<&str>,
        page_size: u32,
    ) -> Result<Option<Trace>, ReadError<S::Error>> {
        if !(u32::from(TRACE_PAGE_SIZE_MIN)..=u32::from(TRACE_PAGE_SIZE_MAX)).contains(&page_size) {
            return Err(ReadError::InvalidParameters);
        }
        let Some(trace_ref) = reference(store, access, trace_id, trace_ref).await? else {
            return Ok(None);
        };
        let Some(cursor) = cursor else {
            let Some(snapshot) = self.current(store, access, trace_id, &trace_ref).await? else {
                return Ok(None);
            };
            let position = SpanPosition {
                trace_ref,
                snapshot_ms: snapshot.snapshot_ms(),
                offset: 0,
                version: snapshot.version().to_owned(),
            };
            return page(&snapshot, &position, page_size, self.response_bytes).map(Some);
        };
        let position: SpanPosition = decode_cursor(cursor, "span")?;
        if position.trace_ref != trace_ref || position.snapshot_ms == 0 {
            return Err(ReadError::InvalidCursor("span"));
        }
        let Some(snapshot) = settle(
            self.pinned(store, access, trace_id, &trace_ref, position.snapshot_ms)
                .await,
        )?
        else {
            return Ok(None);
        };
        if position.version != snapshot.version() {
            return Err(ReadError::TraceChanged);
        }
        if position.offset > snapshot.trace().spans.len() {
            return Err(ReadError::InvalidCursor("span"));
        }
        page(&snapshot, &position, page_size, self.response_bytes).map(Some)
    }

    pub(super) async fn current<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        trace_id: &str,
        trace_ref: &str,
    ) -> Result<Option<Arc<Snapshot>>, ReadError<S::Error>> {
        let latest = SnapshotKey::latest(store.source(), access, trace_id, trace_ref)?;
        settle(
            self.snapshots
                .latest_or_load(latest, now_ms(), |snapshot_ms| {
                    self.pinned(store, access, trace_id, trace_ref, snapshot_ms)
                })
                .await,
        )
    }

    async fn pinned<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        trace_id: &str,
        trace_ref: &str,
        snapshot_ms: u64,
    ) -> Result<Arc<Snapshot>, Arc<Miss<S::Error>>> {
        let key = SnapshotKey::new(store.source(), access, trace_id, trace_ref, snapshot_ms)
            .map_err(|error| Arc::new(error.into()))?;
        if let Some(snapshot) = self.snapshots.get(&key).await {
            // Another replica can delete the underlying trace while this cursor is pinned.
            let params = TraceIdentityParams {
                access: access.clone(),
                trace_id: trace_id.to_owned(),
                wanted_ref: trace_ref.to_owned(),
            };
            let refs = store
                .trace_refs(&params)
                .await
                .map_err(|error| Arc::new(Miss::Read(map_store_error(error))))?;
            return refs
                .into_iter()
                .any(|id| id == trace_ref)
                .then_some(snapshot)
                .ok_or_else(|| Arc::new(Miss::Absent));
        }
        self.snapshots
            .pinned_or_load(key, snapshot_ms, async {
                let params = TraceSpansParams {
                    access: access.clone(),
                    trace_id: trace_id.to_owned(),
                    trace_ref: trace_ref.to_owned(),
                };
                let rows = store
                    .trace_spans(&params, snapshot_ms)
                    .await
                    .map_err(|error| Miss::Read(map_store_error(error)))?;
                let spend_rows = spend(store, access, &rows).await;
                let mut trace = resolve_trace(
                    trace_id,
                    trace_ref,
                    &rows,
                    spend_rows.as_deref().unwrap_or_default(),
                )
                .ok_or(Miss::Absent)?;
                match store
                    .gateway_prompt_cache(access, &rows, &trace, snapshot_ms)
                    .await
                {
                    Ok(gateway) if gateway.trace.is_some() || gateway.has_session => {
                        let cache = trace.prompt_cache.get_or_insert_with(Default::default);
                        cache.trace = gateway.trace.or(cache.trace);
                        cache.session = gateway.session;
                        cache.has_session |= gateway.has_session;
                    }
                    Err(error) => tracing::warn!(%error, "gateway prompt cache usage unavailable"),
                    Ok(_) => {}
                }
                let freshness = Freshness::of(&rows, &trace, snapshot_ms);
                Ok((trace, freshness))
            })
            .await
    }

    pub async fn get_span<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        trace_id: &str,
        span_id: &str,
        trace_ref: &str,
    ) -> Result<Option<SpanDetail>, ReadError<S::Error>> {
        let Some(trace_ref) = reference(store, access, trace_id, trace_ref).await? else {
            return Ok(None);
        };
        let params = SpanDetailParams {
            access: access.clone(),
            trace_id: trace_id.to_owned(),
            trace_ref,
            span_id: span_id.to_owned(),
        };
        let row = store.span_detail(&params).await.map_err(map_store_error)?;
        Ok(row.map(|row| SpanDetail {
            input_ui: to_ui_content(&row.input),
            output_ui: to_ui_content(&row.output),
            span_id: row.span_id,
            input: row.input,
            output: row.output,
            attributes: row.attributes,
            events: span_events(
                row.event_names,
                row.event_timestamps_ns,
                row.event_attributes,
            ),
        }))
    }

    pub async fn get_trace_export<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        trace_id: &str,
        trace_ref: &str,
        exported_at: String,
    ) -> Result<Option<ExportedTrace>, ReadError<S::Error>> {
        let Some(trace) = self.get_trace(store, access, trace_id, trace_ref).await? else {
            return Ok(None);
        };
        let detail_rows = store
            .span_details(&TraceSpanDetailsParams {
                access: access.clone(),
                trace_id: trace.summary.trace_id.clone(),
                trace_ref: trace.summary.trace_ref.clone(),
                span_ids: trace.spans.iter().map(|s| s.span_id.clone()).collect(),
            })
            .await
            .map_err(map_store_error)?;
        Ok(Some(assemble_exported_trace(
            trace,
            detail_rows,
            exported_at,
        )))
    }

    pub async fn get_span_export<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        trace_id: &str,
        span_id: &str,
        trace_ref: &str,
        exported_at: String,
    ) -> Result<Option<ExportedSpanRecord>, ReadError<S::Error>> {
        let Some(trace) = self.get_trace(store, access, trace_id, trace_ref).await? else {
            return Ok(None);
        };
        let Some(span) = trace.spans.into_iter().find(|s| s.span_id == span_id) else {
            return Ok(None);
        };
        let row = store
            .span_detail(&SpanDetailParams {
                access: access.clone(),
                trace_id: trace.summary.trace_id.clone(),
                trace_ref: trace.summary.trace_ref.clone(),
                span_id: span_id.to_owned(),
            })
            .await
            .map_err(map_store_error)?;
        Ok(Some(ExportedSpanRecord {
            exported_at,
            trace_id: trace.summary.trace_id,
            trace_ref: non_empty(trace.summary.trace_ref),
            span,
            detail: row.map(exported_span_detail),
        }))
    }

    pub async fn get_span_error<S: TraceStore>(
        &self,
        store: &S,
        access: &ReadAccessParams,
        trace_id: &str,
        span_id: &str,
        trace_ref: &str,
        cursor: Option<&str>,
    ) -> Result<Option<SpanErrorPage>, ReadError<S::Error>> {
        let position = error_position(cursor)?;
        let Some(trace_ref) = reference(store, access, trace_id, trace_ref).await? else {
            return Ok(None);
        };
        let offset = position.as_ref().map_or(0, |position| position.offset);
        let params = SpanErrorParams {
            access: access.clone(),
            trace_id: trace_id.to_owned(),
            trace_ref,
            span_id: span_id.to_owned(),
            error_offset: offset,
            error_version: position
                .map(|position| position.version)
                .unwrap_or_default(),
        };
        let Some(row) = store.span_error(&params).await.map_err(map_store_error)? else {
            return Ok(None);
        };
        let next_offset = offset + row.message.chars().count() as u64;
        let next_cursor = (next_offset < row.total_chars).then(|| {
            encode_cursor(&ErrorPosition {
                offset: next_offset,
                version: row.version,
            })
        });
        Ok(Some(SpanErrorPage {
            span_id: row.span_id,
            message: row.message,
            total_chars: row.total_chars,
            next_cursor,
        }))
    }
}

pub(super) async fn reference<S: TraceStore>(
    store: &S,
    access: &ReadAccessParams,
    trace_id: &str,
    trace_ref: &str,
) -> Result<Option<String>, ReadError<S::Error>> {
    if !trace_ref.is_empty() {
        return Ok(Some(trace_ref.to_owned()));
    }
    let params = TraceIdentityParams {
        access: access.clone(),
        trace_id: trace_id.to_owned(),
        wanted_ref: String::new(),
    };
    let identities = store.trace_refs(&params).await.map_err(map_store_error)?;
    if identities.len() > 1 {
        return Err(ReadError::AmbiguousTrace);
    }
    Ok(identities.into_iter().next())
}

fn page<E>(
    snapshot: &Snapshot,
    position: &SpanPosition,
    page_size: u32,
    response_bytes: usize,
) -> Result<Trace, ReadError<E>> {
    let spans = &snapshot.trace().spans;
    let create_page = |count: usize| {
        let end = position.offset.saturating_add(count).min(spans.len());
        Trace {
            gateway_spend_pending: snapshot.trace().gateway_spend_pending,
            summary: snapshot.trace().summary.clone(),
            agents: snapshot.trace().agents.clone(),
            prompt_cache: snapshot.trace().prompt_cache,
            spans: spans[position.offset..end].to_vec(),
            next_cursor: (end < spans.len()).then(|| {
                encode_cursor(&SpanPosition {
                    trace_ref: position.trace_ref.clone(),
                    snapshot_ms: position.snapshot_ms,
                    offset: end,
                    version: snapshot.version().to_owned(),
                })
            }),
        }
    };
    let mut trace = create_page(page_size as usize);
    loop {
        if serde_json::to_vec(&trace)
            .map_err(|error| ReadError::Encode(Arc::new(error)))?
            .len()
            <= response_bytes
        {
            return Ok(trace);
        }
        if trace.spans.len() <= 1 {
            return Err(ReadError::TooLarge);
        }
        trace = create_page(trace.spans.len() / 2);
    }
}

pub(super) fn now_ms() -> u64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as u64
}

pub(super) fn map_store_error<E>(error: StoreError<E>) -> ReadError<E> {
    match error {
        StoreError::TooLarge => ReadError::TooLarge,
        StoreError::Failed(error) => ReadError::Store(Arc::new(error)),
    }
}

fn span_events(
    names: Vec<String>,
    timestamps_ns: Vec<String>,
    attributes: Vec<std::collections::BTreeMap<String, String>>,
) -> Vec<SpanEvent> {
    names
        .into_iter()
        .zip(timestamps_ns)
        .zip(attributes)
        .map(|((name, timestamp_ns), attributes)| SpanEvent {
            name,
            timestamp_ns,
            attributes,
        })
        .collect()
}

fn exported_span_detail(row: SpanDetailRow) -> ExportedSpanDetail {
    ExportedSpanDetail {
        span_id: row.span_id,
        input: row.input,
        output: row.output,
        attributes: row.attributes,
        events: span_events(
            row.event_names,
            row.event_timestamps_ns,
            row.event_attributes,
        ),
    }
}

fn non_empty(value: String) -> Option<String> {
    (!value.is_empty()).then_some(value)
}

fn assemble_exported_trace(
    trace: Trace,
    detail_rows: Vec<SpanDetailRow>,
    exported_at: String,
) -> ExportedTrace {
    let mut details: HashMap<String, ExportedSpanDetail> = detail_rows
        .into_iter()
        .map(|row| (row.span_id.clone(), exported_span_detail(row)))
        .collect();
    let spans = trace
        .spans
        .into_iter()
        .map(|span| {
            let detail = details.remove(&span.span_id);
            ExportedSpan { span, detail }
        })
        .collect();
    ExportedTrace {
        exported_at,
        trace_id: trace.summary.trace_id.clone(),
        trace_ref: non_empty(trace.summary.trace_ref.clone()),
        summary: trace.summary,
        agents: trace.agents,
        prompt_cache: trace.prompt_cache,
        spans,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use rstest::rstest;

    use super::{exported_span_detail, non_empty};
    use litellm_traces::query::named::SpanDetailRow;

    #[test]
    fn converts_span_detail_row_without_ui_fields() {
        let row = SpanDetailRow {
            span_id: "span-1".to_owned(),
            input: "{\"prompt\":\"hi\"}".to_owned(),
            output: "{\"text\":\"hello\"}".to_owned(),
            attributes: BTreeMap::from([("model".to_owned(), "gpt".to_owned())]),
            event_names: vec!["evt".to_owned()],
            event_timestamps_ns: vec!["123".to_owned()],
            event_attributes: vec![BTreeMap::new()],
        };
        let detail = exported_span_detail(row);
        let json = serde_json::to_value(&detail).unwrap();
        assert_eq!(detail.span_id, "span-1");
        assert_eq!(detail.events.len(), 1);
        assert!(json.get("input_ui").is_none());
        assert!(json.get("output_ui").is_none());
    }

    #[rstest]
    #[case::empty("", None)]
    #[case::present("ref-1", Some("ref-1"))]
    fn non_empty_drops_empty_strings(#[case] input: &str, #[case] expected: Option<&str>) {
        assert_eq!(non_empty(input.to_owned()), expected.map(str::to_owned));
    }
}
