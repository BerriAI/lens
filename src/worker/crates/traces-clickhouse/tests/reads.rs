use std::collections::BTreeMap;

use litellm_http::Client;
use litellm_traces::{TracePromptCache, query::named::ReadAccessParams};
use litellm_traces_cache::{ReadError, TraceReader};
use litellm_traces_clickhouse::{ClickHouseTraces, Connection, InsertTable, insert_rows};
use rstest::rstest;
use serde_json::json;

#[path = "queries/support.rs"]
mod fixtures;
mod support;

use fixtures::{DATABASE, SeededDatabase, migrated_database, seeded_database};
use support::TestResult;

fn make_reader(client: &Client, connection: Connection) -> (TraceReader, ClickHouseTraces) {
    (
        TraceReader::new(litellm_storage_clickhouse::READ_LIMITS.response_bytes),
        ClickHouseTraces::new(client.clone(), connection),
    )
}

type SpendCall = (&'static str, &'static str, &'static str, i64, u32, u32);

const START_MS: i64 = 1_790_000_000_000;

async fn read_prompt_cache(
    fixture: &SeededDatabase,
    spend: &[SpendCall],
) -> TestResult<TracePromptCache> {
    let client = &fixture.database.client;
    let writer = Connection::writer(&fixture.database.url)?;
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        vec![BTreeMap::from([
            ("Timestamp".into(), json!(START_MS * 1_000_000)),
            ("TraceId".into(), json!("current")),
            ("SpanId".into(), json!("model")),
            ("ObservationType".into(), json!("llm")),
            ("TeamId".into(), json!("team-a")),
            ("ApiKeyHash".into(), json!("key-a")),
        ])],
    )
    .await?;
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::SpendLogs,
        spend
            .iter()
            .map(|&(id, trace, key, time, read, write)| {
                BTreeMap::from([
                    ("request_id".into(), json!(id)),
                    ("team_id".into(), json!("team-a")),
                    ("api_key".into(), json!(key)),
                    ("trace_id".into(), json!(trace)),
                    ("session_id".into(), json!("conversation")),
                    ("start_time".into(), json!(time)),
                    ("end_time".into(), json!(time + 1)),
                    ("prompt_tokens".into(), json!(100)),
                    ("cache_read_tokens".into(), json!(read)),
                    ("cache_write_tokens".into(), json!(write)),
                ])
            })
            .collect(),
    )
    .await?;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let (reader, store) = make_reader(client, connection);
    let access = ReadAccessParams {
        all_teams: false,
        user_id: String::new(),
        team_ids: vec!["team-a".into()],
    };
    let trace = reader
        .get_trace_page(&store, &access, "current", "", None, 10)
        .await?
        .ok_or("missing trace")?;
    Ok(trace.prompt_cache.unwrap_or_default())
}

#[rstest]
#[tokio::test]
async fn prompt_cache_separates_trace_and_session_and_scopes_them_to_the_owner(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let cache = read_prompt_cache(
        &migrated_database?,
        &[
            ("first", "current", "key-a", START_MS, 0, 20),
            ("first", "current", "key-a", START_MS, 0, 20),
            ("miss", "current", "key-a", START_MS, 0, 0),
            (
                "earlier",
                "earlier-trace",
                "key-a",
                START_MS - 86_400_000,
                60,
                0,
            ),
            (
                "expired",
                "old-trace",
                "key-a",
                START_MS - 8 * 86_400_000,
                90,
                0,
            ),
            ("unrelated", "current", "other-key", START_MS, 90, 0),
        ],
    )
    .await?;
    let trace = cache.trace.ok_or("missing trace usage")?;
    let session = cache.session.ok_or("missing session usage")?;
    assert_eq!(
        (trace.input_tokens, trace.read_tokens, trace.write_tokens),
        (200, 0, 20)
    );
    assert_eq!(
        (
            session.input_tokens,
            session.read_tokens,
            session.write_tokens
        ),
        (300, 60, 20)
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn prompt_cache_is_unavailable_when_no_call_reports_cache_data(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let cache = read_prompt_cache(
        &migrated_database?,
        &[
            ("first", "current", "key-a", START_MS, 0, 0),
            ("second", "current", "key-a", START_MS, 0, 0),
        ],
    )
    .await?;
    assert_eq!((cache.trace, cache.session), (None, None));
    Ok(())
}

#[rstest]
#[case::own_key("receipt-key", true)]
#[case::other_key("other-key", false)]
#[tokio::test]
async fn receipts_cover_more_than_one_thousand_spans(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] key: &str,
    #[case] expected: bool,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let writer = Connection::writer(&fixture.database.url)?;
    let trace_id = "aabbccdd00112233aabbccdd00112233";
    let span_ids: Vec<String> = (1..=1001).map(|index| format!("{index:016x}")).collect();
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        span_ids
            .iter()
            .map(|span_id| {
                BTreeMap::from([
                    ("Timestamp".into(), json!(1_790_000_000_000_000_000_i64)),
                    ("TraceId".into(), json!(trace_id)),
                    ("SpanId".into(), json!(span_id)),
                    ("ApiKeyHash".into(), json!("receipt-key")),
                ])
            })
            .collect(),
    )
    .await?;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let received = litellm_traces_clickhouse::trace_received(
        client,
        &connection,
        &litellm_traces::Tenant {
            api_key_hash: key.into(),
            ..Default::default()
        },
        trace_id,
        &span_ids,
    )
    .await?;
    assert_eq!(received, expected);
    Ok(())
}

#[rstest]
#[case::api_key("key-a", "")]
#[case::user("", "user-a")]
#[tokio::test]
async fn list_costs_match_each_run_when_response_ids_are_reused(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] api_key: &str,
    #[case] user_id: &str,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let writer = Connection::writer(&fixture.database.url)?;
    let runs = [
        ("earlier-run", 1_790_000_000_000_i64, 0.25),
        ("later-run", 1_790_007_200_000_i64, 0.75),
    ];
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        runs.iter()
            .map(|(trace_id, start_ms, _)| {
                BTreeMap::from([
                    ("Timestamp".into(), json!(start_ms * 1_000_000)),
                    ("TraceId".into(), json!(trace_id)),
                    ("SpanId".into(), json!("llm-span")),
                    ("ObservationType".into(), json!("llm")),
                    ("TeamId".into(), json!("team-a")),
                    ("ApiKeyHash".into(), json!(api_key)),
                    ("UserId".into(), json!(user_id)),
                    ("Duration".into(), json!(1_000_000)),
                    ("LiteLLMRequestId".into(), json!("reused-response")),
                    ("CallEvidence".into(), json!("complete")),
                ])
            })
            .collect(),
    )
    .await?;
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::SpendLogs,
        runs.iter()
            .map(|(trace_id, start_ms, cost)| {
                BTreeMap::from([
                    ("request_id".into(), json!(format!("request-{trace_id}"))),
                    ("response_id".into(), json!("reused-response")),
                    ("team_id".into(), json!("team-a")),
                    ("api_key".into(), json!(api_key)),
                    ("user".into(), json!(user_id)),
                    ("start_time".into(), json!(start_ms)),
                    ("end_time".into(), json!(start_ms + 1)),
                    ("spend".into(), json!(cost)),
                ])
            })
            .collect(),
    )
    .await?;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let (reader, store) = make_reader(client, connection);
    let access = ReadAccessParams {
        all_teams: false,
        user_id: user_id.into(),
        team_ids: vec!["team-a".into()],
    };
    let page = reader
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?;
    assert_eq!(page.data.len(), runs.len());
    for (trace_id, _, cost) in runs {
        let summary = page
            .data
            .iter()
            .find(|summary| summary.trace_id == trace_id)
            .ok_or("missing run")?;
        let detail = reader
            .get_trace(&store, &access, trace_id, &summary.trace_ref)
            .await?
            .ok_or("missing trace")?;
        assert_eq!(detail.summary.spend, Some(cost));
        assert_eq!(summary.spend, detail.summary.spend, "{trace_id}");
    }
    Ok(())
}

#[rstest]
#[case::many_runs(50, 21, 0, false)]
#[case::one_large_run(1, 1100, 0, false)]
#[case::large_rows(1, 280, 20_000, false)]
#[case::large_cached_snapshot(1, 280, 140_000, false)]
#[case::many_costs(1, 1101, 0, true)]
#[case::many_costed_runs(500, 2, 0, true)]
#[tokio::test]
async fn large_runs_remain_complete_under_default_reader_limits(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] runs: usize,
    #[case] steps: usize,
    #[case] name_bytes: usize,
    #[case] costed: bool,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let writer = Connection::writer(&fixture.database.url)?;
    let rows = (0..runs)
        .flat_map(|run| {
            (0..steps).map(move |step| {
                BTreeMap::from([
                    (
                        "Timestamp".into(),
                        json!(1_790_000_000_000_000_000_i64 + step as i64),
                    ),
                    ("TraceId".into(), json!(format!("trace-{run:04}"))),
                    ("SpanId".into(), json!(format!("span-{step:04}"))),
                    (
                        "ParentSpanId".into(),
                        json!(if step == 0 { "" } else { "span-0000" }),
                    ),
                    (
                        "SpanName".into(),
                        json!(if name_bytes == 0 {
                            format!("step-{step}")
                        } else {
                            "x".repeat(name_bytes)
                        }),
                    ),
                    (
                        "ObservationType".into(),
                        json!(if step == 0 {
                            "agent"
                        } else if costed {
                            "llm"
                        } else {
                            "tool"
                        }),
                    ),
                    ("TeamId".into(), json!("team-a")),
                    ("ApiKeyHash".into(), json!("key-a")),
                    ("Duration".into(), json!(1000)),
                    (
                        "CallEvidence".into(),
                        json!(if costed && step > 0 {
                            "complete"
                        } else {
                            "unknown"
                        }),
                    ),
                    (
                        "LiteLLMRequestId".into(),
                        json!(if costed && step > 0 {
                            format!("response-{step}")
                        } else {
                            String::new()
                        }),
                    ),
                ])
            })
        })
        .collect::<Vec<_>>();
    for chunk in rows.chunks(100) {
        insert_rows(
            client,
            &writer,
            DATABASE,
            InsertTable::OtelTraces,
            chunk.to_vec(),
        )
        .await?;
    }
    if costed {
        let costs = (1..steps)
            .map(|step| {
                BTreeMap::from([
                    ("request_id".into(), json!(format!("request-{step}"))),
                    ("response_id".into(), json!(format!("response-{step}"))),
                    ("team_id".into(), json!("team-a")),
                    ("api_key".into(), json!("key-a")),
                    ("start_time".into(), json!(1_790_000_000_000_i64)),
                    ("end_time".into(), json!(1_790_000_000_001_i64)),
                    ("spend".into(), json!(0.25)),
                ])
            })
            .collect::<Vec<_>>();
        insert_rows(client, &writer, DATABASE, InsertTable::SpendLogs, costs).await?;
    }
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let (reader, store) = make_reader(client, connection);
    let access = ReadAccessParams {
        all_teams: false,
        user_id: String::new(),
        team_ids: vec!["team-a".into()],
    };
    let page = reader
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            500,
        )
        .await?;
    assert_eq!(page.data.len(), runs);
    assert!(
        page.data
            .windows(2)
            .all(|runs| runs[0].trace_ref > runs[1].trace_ref)
    );
    if runs > 1 {
        client
            .post(writer.url().clone())
            .body("SYSTEM FLUSH LOGS")
            .send()
            .await?
            .error_for_status()?;
        for table in ["otel_traces AS o", "lens_call_costs FINAL"]
            .into_iter()
            .take(if costed { 2 } else { 1 })
        {
            let read_queries = client.post(writer.url().clone()).body(format!(
                "SELECT count() FROM system.query_log WHERE type = 'QueryFinish' AND current_database = '{DATABASE}' AND query LIKE '%FROM {table}%' AND query NOT LIKE '%system.query_log%'"
            )).send().await?.error_for_status()?.text().await?;
            let read_queries = read_queries.trim().parse::<usize>()?;
            assert!(
                read_queries > 0 && read_queries < runs,
                "{read_queries} {table} queries for {runs} runs"
            );
        }
    }
    for summary in &page.data {
        assert_eq!(summary.span_count, steps as u64);
        assert_eq!(
            if costed {
                summary.llm_calls
            } else {
                summary.tool_calls
            },
            (steps - 1) as u64
        );
        if costed {
            assert_eq!(summary.spend, Some((steps - 1) as f64 * 0.25));
        }
    }
    let trace_ref = &page
        .data
        .iter()
        .find(|run| run.trace_id == "trace-0000")
        .ok_or("missing run")?
        .trace_ref;
    let detail = reader
        .get_trace(&store, &access, "trace-0000", trace_ref)
        .await?
        .ok_or("missing trace")?;
    assert_eq!(detail.spans.len(), steps);
    assert_eq!(detail.spans[0].span_id, "span-0000");
    assert_eq!(
        detail.spans[steps - 1].span_id,
        format!("span-{:04}", steps - 1)
    );
    assert_eq!(
        if costed {
            detail.summary.llm_calls
        } else {
            detail.summary.tool_calls
        },
        (steps - 1) as u64
    );
    let denied = ReadAccessParams {
        team_ids: vec!["other-team".into()],
        ..access.clone()
    };
    assert!(
        reader
            .get_trace(&store, &denied, "trace-0000", trace_ref)
            .await?
            .is_none()
    );
    let mut cursor = None;
    let mut ids = Vec::new();
    loop {
        let page = reader
            .get_trace_page(
                &store,
                &access,
                "trace-0000",
                trace_ref,
                cursor.as_deref(),
                200,
            )
            .await?
            .ok_or("missing page")?;
        assert_eq!(page.summary, detail.summary);
        assert!(page.spans.len() <= 200);
        if ids.is_empty() {
            assert!(
                reader
                    .get_trace_page(
                        &store,
                        &denied,
                        "trace-0000",
                        trace_ref,
                        page.next_cursor.as_deref(),
                        200,
                    )
                    .await?
                    .is_none()
            );
        }
        ids.extend(page.spans.into_iter().map(|span| span.span_id));
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(
        ids,
        detail
            .spans
            .iter()
            .map(|span| span.span_id.clone())
            .collect::<Vec<_>>()
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn cursor_pages_keep_a_tenant_scoped_snapshot_when_more_spans_arrive(
    #[future(awt)] seeded_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = seeded_database?;
    let client = &fixture.database.client;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let (reader, store) = make_reader(client, connection.clone());
    let access = ReadAccessParams {
        all_teams: true,
        user_id: String::new(),
        team_ids: Vec::new(),
    };
    let listed = reader
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            10,
        )
        .await?;
    let summary = listed
        .data
        .iter()
        .find(|summary| summary.span_count == 3)
        .ok_or("missing fixture")?;
    let first = reader
        .get_trace_page(
            &store,
            &access,
            &summary.trace_id,
            &summary.trace_ref,
            None,
            1,
        )
        .await?
        .ok_or("missing first page")?;
    let original_ids = reader
        .get_trace(&store, &access, &summary.trace_id, &summary.trace_ref)
        .await?
        .ok_or("missing trace")?
        .spans
        .into_iter()
        .map(|span| span.span_id)
        .collect::<Vec<_>>();
    let writer = Connection::writer(&fixture.database.url)?;
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        vec![BTreeMap::from([
            ("Timestamp".into(), json!(1_790_000_000_000_000_000_i64)),
            ("TraceId".into(), json!(summary.trace_id)),
            ("SpanId".into(), json!("late-span")),
            ("ParentSpanId".into(), json!(first.spans[0].span_id)),
            ("TeamId".into(), json!("team-a")),
            ("ApiKeyHash".into(), json!("key-a")),
            ("EngineReceivedMs".into(), json!(u64::MAX / 2)),
        ])],
    )
    .await?;
    let denied = ReadAccessParams {
        all_teams: false,
        user_id: String::new(),
        team_ids: vec!["not-this-team".into()],
    };
    assert!(
        reader
            .get_trace_page(
                &store,
                &denied,
                &summary.trace_id,
                &summary.trace_ref,
                first.next_cursor.as_deref(),
                1
            )
            .await?
            .is_none()
    );
    let first_cursor = first.next_cursor.clone();
    let mut cursor = first.next_cursor;
    let mut ids = first
        .spans
        .into_iter()
        .map(|span| span.span_id)
        .collect::<Vec<_>>();
    while let Some(current) = cursor {
        let next = reader
            .get_trace_page(
                &store,
                &access,
                &summary.trace_id,
                &summary.trace_ref,
                Some(&current),
                1,
            )
            .await?
            .ok_or("missing next page")?;
        assert_eq!(next.summary.span_count, 3);
        ids.extend(next.spans.into_iter().map(|span| span.span_id));
        cursor = next.next_cursor;
    }
    assert_eq!(ids, original_ids);
    let cached = reader
        .get_trace(&store, &access, &summary.trace_id, &summary.trace_ref)
        .await?
        .ok_or("missing cached trace")?;
    assert_eq!(cached.spans.len(), 3);
    let (fresh_reader, fresh_store) = make_reader(client, connection);
    let refreshed = fresh_reader
        .get_trace(&fresh_store, &access, &summary.trace_id, &summary.trace_ref)
        .await?
        .ok_or("missing refreshed trace")?;
    assert_eq!(refreshed.spans.len(), 4);
    assert!(matches!(
        reader
            .get_trace_page(
                &store,
                &access,
                &summary.trace_id,
                &summary.trace_ref,
                Some("invalid"),
                1
            )
            .await,
        Err(ReadError::InvalidCursor("span"))
    ));
    let backdated = json!({
        "Timestamp": "2026-09-01 00:00:00.000000000",
        "TraceId": summary.trace_id,
        "SpanId": "backdated-span",
        "EngineReceivedMs": 1,
        "TeamId": "team-a",
        "ApiKeyHash": "key-a"
    });
    client
        .post(writer.url().clone())
        .body(format!(
            "INSERT INTO {DATABASE}.otel_traces FORMAT JSONEachRow\n{backdated}"
        ))
        .send()
        .await?
        .error_for_status()?;
    let uncached_connection =
        Connection::reader(&format!("{}?max_threads=1", fixture.database.url), DATABASE)?;
    let (uncached_reader, uncached_store) = make_reader(client, uncached_connection);
    let changed = uncached_reader
        .get_trace_page(
            &uncached_store,
            &access,
            &summary.trace_id,
            &summary.trace_ref,
            first_cursor.as_deref(),
            1,
        )
        .await;
    assert!(
        matches!(changed, Err(ReadError::TraceChanged)),
        "{changed:?}"
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn a_large_span_keeps_the_run_list_and_trace_complete(
    #[future(awt)] seeded_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = seeded_database?;
    let client = &fixture.database.client;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let (reader, store) = make_reader(client, connection.clone());
    let access = ReadAccessParams {
        all_teams: true,
        user_id: String::new(),
        team_ids: Vec::new(),
    };
    let before = reader
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?;
    let run = before
        .data
        .iter()
        .find(|run| run.span_count == 3)
        .ok_or("missing fixture")?;
    let writer = Connection::writer(&fixture.database.url)?;
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        vec![BTreeMap::from([
            ("Timestamp".into(), json!(1_790_000_000_000_000_000_i64)),
            ("TraceId".into(), json!(run.trace_id)),
            ("SpanId".into(), json!("oversized-child")),
            ("ParentSpanId".into(), json!("0101010101010101")),
            ("SpanName".into(), json!("x".repeat(16 * 1024 * 1024 + 1))),
            ("ObservationType".into(), json!("tool")),
            ("TeamId".into(), json!("team-a")),
            ("ApiKeyHash".into(), json!("key-a")),
        ])],
    )
    .await?;
    let cached = reader
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?;
    assert_eq!(cached.data, before.data);
    let (reader, store) = make_reader(client, connection);
    let after = reader
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?;
    assert_eq!(after.data.len(), before.data.len());
    let updated = after
        .data
        .iter()
        .find(|item| item.trace_ref == run.trace_ref)
        .ok_or("missing run")?;
    assert!(!updated.resolution_limited);
    assert_eq!(updated.span_count, 4);
    assert!(
        after
            .data
            .iter()
            .filter(|item| item.trace_ref != run.trace_ref)
            .all(|item| !item.resolution_limited)
    );
    let trace = reader
        .get_trace_page(&store, &access, &run.trace_id, &run.trace_ref, None, 200)
        .await?
        .ok_or("missing large trace")?;
    assert_eq!(trace.spans.len(), 4);
    let span = trace
        .spans
        .iter()
        .find(|span| span.span_id == "oversized-child")
        .ok_or("missing large span")?;
    assert!(span.name == "x".repeat(16 * 1024 * 1024 + 1));
    Ok(())
}

#[rstest]
#[case::same_key("same-key", Some(0.25))]
#[case::other_key("other-key", None)]
#[case::foreign_team("foreign-team", None)]
#[case::call_id_other_key("call-id-other-key", None)]
#[case::call_id_foreign_team("call-id-foreign-team", None)]
#[case::transport_only("transport-only", None)]
#[tokio::test]
async fn assigned_call_ids_require_shared_ownership_through_detail_and_batch_reads(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] id: &str,
    #[case] expected: Option<f64>,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let writer = Connection::writer(&fixture.database.url)?;
    let start_ms = 1_790_000_000_000_i64;
    let cases = [
        (
            "same-key",
            "provider_response:same-key",
            "team-a",
            "key-a",
            Some(0.25),
        ),
        (
            "other-key",
            "provider_response:other-key",
            "team-a",
            "key-b",
            None,
        ),
        (
            "foreign-team",
            "provider_response:foreign-team",
            "team-b",
            "key-a",
            None,
        ),
        (
            "call-id-other-key",
            "litellm_request:call-id-other-key",
            "team-a",
            "key-b",
            None,
        ),
        (
            "call-id-foreign-team",
            "litellm_request:call-id-foreign-team",
            "team-b",
            "key-a",
            None,
        ),
        ("transport-only", "transport:", "team-a", "key-a", None),
    ];
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        cases
            .iter()
            .map(|(id, key, _, _, _)| {
                BTreeMap::from([
                    ("Timestamp".into(), json!(start_ms * 1_000_000)),
                    ("Duration".into(), json!(1_000_000)),
                    ("TraceId".into(), json!(id)),
                    ("SpanId".into(), json!("call")),
                    ("ObservationType".into(), json!("llm")),
                    ("TeamId".into(), json!("team-a")),
                    ("ApiKeyHash".into(), json!("key-a")),
                    ("CallKeys".into(), json!([key])),
                    ("CallEvidence".into(), json!("complete")),
                ])
            })
            .collect(),
    )
    .await?;
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::SpendLogs,
        cases
            .iter()
            .map(|(id, _, team, key, _)| {
                BTreeMap::from([
                    ("request_id".into(), json!(format!("request-{id}"))),
                    ("response_id".into(), json!(id)),
                    ("litellm_call_id".into(), json!(id)),
                    ("team_id".into(), json!(team)),
                    ("api_key".into(), json!(key)),
                    ("start_time".into(), json!(start_ms)),
                    ("end_time".into(), json!(start_ms + 1)),
                    ("spend".into(), json!(0.25)),
                ])
            })
            .collect(),
    )
    .await?;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let (reader, store) = make_reader(client, connection);
    let access = ReadAccessParams {
        all_teams: false,
        user_id: String::new(),
        team_ids: vec!["team-a".into(), "team-b".into()],
    };
    let page = reader
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?;
    assert_eq!(page.data.len(), cases.len());
    let summary = page
        .data
        .iter()
        .find(|summary| summary.trace_id == id)
        .ok_or("missing run")?;
    let detail = reader
        .get_trace(&store, &access, id, &summary.trace_ref)
        .await?
        .ok_or("missing trace")?;
    assert_eq!(detail.summary.spend, expected, "{id}");
    assert_eq!(summary.spend, expected, "{id}");
    assert_eq!(summary.priced_calls, u64::from(expected.is_some()), "{id}");
    Ok(())
}

#[rstest]
#[case::provider_request(true)]
#[case::transport(false)]
#[tokio::test]
async fn native_cost_correlation_survives_session_grouping_and_excludes_other_owners(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] response_header: bool,
    #[values(false, true)] grouped: bool,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let writer = Connection::writer(&fixture.database.url)?;
    let trace_id = if grouped {
        "grouped-trace"
    } else {
        "original-trace"
    };
    let start_ms = 1_790_000_000_000_i64;
    let keys = if response_header {
        vec!["provider_response:req_native"]
    } else {
        Vec::new()
    };
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        vec![BTreeMap::from([
            ("Timestamp".into(), json!(start_ms * 1_000_000)),
            ("TraceId".into(), json!(trace_id)),
            ("SpanId".into(), json!("native-call")),
            ("SpanName".into(), json!("claude_code.llm_request")),
            ("ObservationType".into(), json!("llm")),
            ("Framework".into(), json!("claude-code")),
            ("TeamId".into(), json!("team-a")),
            ("ApiKeyHash".into(), json!("key-a")),
            ("CallKeys".into(), json!(keys)),
            (
                "CallEvidence".into(),
                json!(if response_header {
                    "complete"
                } else {
                    "unknown"
                }),
            ),
            (
                "SpanAttributes".into(),
                json!({"lens.original_trace_id": if grouped { "original-trace" } else { "" }}),
            ),
        ])],
    )
    .await?;
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::SpendLogs,
        ["key-a", "key-b"]
            .into_iter()
            .map(|key| {
                BTreeMap::from([
                    ("request_id".into(), json!(format!("log-{key}"))),
                    ("response_id".into(), json!("msg_native")),
                    ("provider_request_id".into(), json!("req_native")),
                    (
                        "trace_id".into(),
                        json!(if response_header {
                            ""
                        } else {
                            "original-trace"
                        }),
                    ),
                    (
                        "span_id".into(),
                        json!(if response_header { "" } else { "native-call" }),
                    ),
                    ("team_id".into(), json!("team-a")),
                    ("api_key".into(), json!(key)),
                    ("start_time".into(), json!(start_ms)),
                    ("end_time".into(), json!(start_ms + 1)),
                    ("spend".into(), json!(0.25)),
                ])
            })
            .collect(),
    )
    .await?;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let (reader, store) = make_reader(client, connection);
    let access = ReadAccessParams {
        all_teams: true,
        user_id: String::new(),
        team_ids: Vec::new(),
    };
    let page = reader
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?;
    assert_eq!(page.data.len(), 1);
    let summary = &page.data[0];
    let detail = reader
        .get_trace(&store, &access, trace_id, &summary.trace_ref)
        .await?
        .ok_or("missing trace")?;
    assert_eq!((summary.spend, summary.priced_calls), (Some(0.25), 1));
    assert_eq!(detail.summary.spend, summary.spend);
    assert_eq!(
        detail.spans[0].spend_log_request_id.as_deref(),
        Some("log-key-a")
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn selected_summaries_match_the_list_in_the_requested_order_within_the_caller_scope(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let writer = Connection::writer(&fixture.database.url)?;
    let runs = [
        ("oldest", "team-a", 1_790_000_000_000_i64),
        ("middle", "team-a", 1_790_086_400_000_i64),
        ("newest", "team-a", 1_790_172_800_000_i64),
        ("foreign", "team-b", 1_790_100_000_000_i64),
    ];
    insert_rows(
        client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        runs.iter()
            .map(|(trace_id, team, start_ms)| {
                BTreeMap::from([
                    ("Timestamp".into(), json!(start_ms * 1_000_000)),
                    ("TraceId".into(), json!(trace_id)),
                    ("SpanId".into(), json!("llm-span")),
                    ("SpanName".into(), json!(format!("run {trace_id}"))),
                    ("ObservationType".into(), json!("llm")),
                    ("TeamId".into(), json!(team)),
                    ("ApiKeyHash".into(), json!("key")),
                    ("AgentName".into(), json!("planner")),
                    ("KeyAlias".into(), json!("work")),
                    ("Duration".into(), json!(1_000_000)),
                ])
            })
            .collect(),
    )
    .await?;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let everyone = ReadAccessParams {
        all_teams: true,
        user_id: String::new(),
        team_ids: Vec::new(),
    };
    let team_a = ReadAccessParams {
        all_teams: false,
        user_id: String::new(),
        team_ids: vec!["team-a".into()],
    };
    let (lister, store) = make_reader(client, connection.clone());
    let listed = lister
        .list_traces(
            &store,
            &everyone,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?
        .data;
    let by_id: BTreeMap<_, _> = listed
        .iter()
        .map(|summary| (summary.trace_id.as_str(), summary))
        .collect();
    let wanted: Vec<(String, String)> = ["middle", "foreign", "newest", "oldest"]
        .iter()
        .map(|id| ((*id).to_owned(), by_id[id].trace_ref.clone()))
        .chain([("oldest".to_owned(), "0".repeat(64))])
        .collect();

    let (reader, store) = make_reader(client, connection);
    let scoped = reader.selected_summaries(&store, &team_a, &wanted).await?;
    let all = reader
        .selected_summaries(&store, &everyone, &wanted)
        .await?;

    let ids = |page: &[litellm_traces::TraceSummary]| -> Vec<String> {
        page.iter().map(|run| run.trace_id.clone()).collect()
    };
    assert_eq!(ids(&scoped), ["middle", "newest", "oldest"]);
    assert_eq!(ids(&all), ["middle", "foreign", "newest", "oldest"]);
    assert_eq!(
        json!(all),
        json!([
            by_id["middle"],
            by_id["foreign"],
            by_id["newest"],
            by_id["oldest"]
        ])
    );
    Ok(())
}
