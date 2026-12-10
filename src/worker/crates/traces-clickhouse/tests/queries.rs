use std::collections::BTreeMap;

use litellm_storage_clickhouse::fetch;
use litellm_traces::query::named as contracts;
use litellm_traces_cache::TraceStore;
use litellm_traces_clickhouse::{
    Connection, InsertTable, Parameter, QueryScope, ReadQuery, execute_named_read, insert_rows,
    insert_shared_rows,
    query::lens::{
        ContentSource, ExecutionSource, LensAccessParams, LensContent, LensContentParams,
        LensSample, LensSampleEligibility, LensSampleParams,
    },
    query::named::{
        ListTraces, ListTracesParams, SpanDetail, SpanDetailParams, TraceSpans, TraceSpansParams,
    },
    query_help, query_sql, span_rows,
};
use rstest::{fixture, rstest};
use serde::Deserialize;
use serde_json::Value;

#[path = "queries/support.rs"]
mod fixtures;
mod support;

use fixtures::{
    DATABASE, SeededDatabase, insert_export, migrated_database, seed_interleaved_agent_runs,
    seed_runs_with_and_without_calls, seeded_database,
};
use support::TestResult;

#[rstest]
#[case::ordinary_preview(0, ["auth", "model-root", "tool"], 3)]
#[case::automatic_analysis(1, ["model-root", "tool", ""], 2)]
#[tokio::test]
async fn trace_activity_filter_applies_to_both_samples_and_eligibility(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] exclude_internal: u8,
    #[case] expected: [&str; 3],
    #[case] eligible: u64,
) -> TestResult {
    let fixture = migrated_database?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp() as u64 * 1000;
    let rows = [
        ("auth", "auth", "", "span"),
        ("model", "model-root", "", "agent"),
        ("model", "chat", "model-root", "llm"),
        ("tool", "tool", "", "tool"),
        ("model", "analysis", "model-root", "llm"),
        ("internal", "analysis", "", "llm"),
    ]
    .into_iter()
    .enumerate()
    .map(|(index, (trace, span, parent, kind))| {
        BTreeMap::from([
            (
                "Timestamp".into(),
                serde_json::json!((now + index as u64) * 1_000_000),
            ),
            ("TraceId".into(), serde_json::json!(trace)),
            ("SpanId".into(), serde_json::json!(span)),
            ("ParentSpanId".into(), serde_json::json!(parent)),
            ("SpanName".into(), serde_json::json!(span)),
            ("SpanAttributes".into(), serde_json::json!({ "http.user_agent": if span == "analysis" { "lens-signals" } else { "sdk" } })),
            ("ObservationType".into(), serde_json::json!(kind)),
            (
                "AgentName".into(),
                serde_json::json!(if parent.is_empty() { "codex-cli" } else { "" }),
            ),
            ("TeamId".into(), serde_json::json!("team-lens")),
        ])
    })
    .collect();
    let writer = Connection::writer(&fixture.database.url)?;
    insert_rows(
        &fixture.database.client,
        &writer,
        DATABASE,
        InsertTable::OtelTraces,
        rows,
    )
    .await?;
    let connection = Connection::reader(&fixture.database.url, DATABASE)?;
    let access = || LensAccessParams {
        all_teams: false,
        team: "team-lens".into(),
        key_hash: String::new(),
    };
    let parameters = LensSampleParams {
        access: access(),
        source: ExecutionSource::Traces,
        start: now,
        end: now + 60_000,
        agent_name: "codex-cli".into(),
        sample_percent: 100.0,
        sample_cap: 10,
        exclude_internal,
        preview: 0,
        limit: 10,
        offset: 0,
        after: String::new(),
        taxonomy: Default::default(),
        profile: String::new(),
        service: String::new(),
        filter_keys: vec![],
        filter_values: vec![],
        selected_team: String::new(),
        execution_ids: vec![],
    };
    let sample = fetch::<LensSample>(&fixture.database.client, &connection, &parameters).await?;
    let mixed = sample.iter().find(|row| row.trace_id == "model").unwrap();
    assert_eq!(mixed.span_count, 2);
    let parts = fetch::<LensContent>(
        &fixture.database.client,
        &connection,
        &LensContentParams {
            access: access(),
            source: ContentSource::Traces,
            id: mixed.trace_id.clone(),
            record_team: mixed.team_id.clone(),
            start_time: mixed.start_time.clone(),
            trace_ref: mixed.trace_ref.clone(),
            cursor: String::new(),
            offset: 0,
        },
    )
    .await?;
    assert_eq!(
        parts
            .iter()
            .map(|row| row.span_id.as_str())
            .collect::<Vec<_>>(),
        ["chat", "model-root"]
    );
    let count = fetch::<LensSampleEligibility>(
        &fixture.database.client,
        &connection,
        &LensSampleParams {
            preview: 1,
            limit: 1,
            ..parameters
        },
    )
    .await?;
    let mut names: Vec<_> = sample.iter().map(|row| row.name.as_str()).collect();
    names.sort_unstable();
    assert_eq!(names, &expected[..eligible as usize]);
    assert_eq!(sample[0].eligible, eligible);
    assert_eq!(sample[0].selected, eligible as f64);
    assert_eq!(count[0].eligible, eligible);
    Ok(())
}

#[rstest]
#[tokio::test]
async fn lens_sample_keeps_spans_before_window_start_and_excludes_old_only_traces(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let start_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000 - 86_400_000;
    let end_ms = start_ms + 86_460_000;
    let rows = [
        (
            "late-root",
            "trace-with-slack",
            start_ms - 2 * 86_400_000,
            "",
        ),
        (
            "in-window",
            "trace-with-slack",
            start_ms + 1_000,
            "late-root",
        ),
        ("old-span", "trace-too-old", start_ms - 8 * 86_400_000, ""),
    ]
    .into_iter()
    .map(|(span_id, trace_id, timestamp_ms, parent_span_id)| {
        BTreeMap::from([
            (
                "Timestamp".into(),
                serde_json::json!(timestamp_ms * 1_000_000),
            ),
            ("Duration".into(), serde_json::json!(1_000_000)),
            ("TraceId".into(), serde_json::json!(trace_id)),
            ("SpanId".into(), serde_json::json!(span_id)),
            ("ParentSpanId".into(), serde_json::json!(parent_span_id)),
            ("SpanName".into(), serde_json::json!(span_id)),
            ("ObservationType".into(), serde_json::json!("agent")),
            ("TeamId".into(), serde_json::json!("team-lens")),
            ("ApiKeyHash".into(), serde_json::json!("")),
        ])
    })
    .collect();
    let writer = Connection::writer(&fixture.database.url)?;
    insert_rows(
        &fixture.database.client,
        &writer,
        fixtures::DATABASE,
        InsertTable::OtelTraces,
        rows,
    )
    .await?;
    let connection =
        Connection::configured(&fixture.database.url, fixtures::DATABASE, "default", "")?;
    let parameters = BTreeMap::from([
        ("source".into(), Parameter::Text("traces".into())),
        ("all_teams".into(), Parameter::Integer(0)),
        ("team".into(), Parameter::Text("team-lens".into())),
        ("key_hash".into(), Parameter::Text(String::new())),
        ("start".into(), Parameter::Unsigned(start_ms as u64)),
        ("end".into(), Parameter::Unsigned(end_ms as u64)),
        ("agent_name".into(), Parameter::Text(String::new())),
        ("service".into(), Parameter::Text(String::new())),
        ("filter_keys".into(), Parameter::Strings(Vec::new())),
        ("filter_values".into(), Parameter::Strings(Vec::new())),
        ("selected_team".into(), Parameter::Text(String::new())),
        ("execution_ids".into(), Parameter::Strings(Vec::new())),
        ("sample_cap".into(), Parameter::Unsigned(0)),
        ("sample_percent".into(), Parameter::Integer(100)),
        ("preview".into(), Parameter::Integer(0)),
        ("after".into(), Parameter::Text(String::new())),
        ("limit".into(), Parameter::Unsigned(10_000)),
        ("offset".into(), Parameter::Unsigned(0)),
    ]);
    let body = execute_named_read(
        &fixture.database.client,
        &connection,
        ReadQuery::Sample,
        &parameters,
    )
    .await?;
    let result: serde_json::Value = serde_json::from_str(&body)?;
    let executions = result["data"].as_array().ok_or("sample rows")?;
    let trace = executions
        .iter()
        .find(|row| row["trace_id"] == "trace-with-slack")
        .ok_or("sampled trace missing")?;
    assert_eq!(trace["span_count"].as_u64(), Some(2));
    assert_eq!(
        utc_instants(trace["start_time"].as_str().into_iter())?,
        vec![i128::from(start_ms - 2 * 86_400_000) * 1_000_000]
    );
    assert!(
        !executions
            .iter()
            .any(|row| row["trace_id"] == "trace-too-old")
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn run_start_times_match_the_trace_list_whatever_the_server_timezone(
    #[future(awt)]
    #[with(support::database_in("America/Los_Angeles"))]
    migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    use litellm_traces_clickhouse::query::lens::{
        ExecutionSource, LensAccessParams, LensFindingSource, LensFindingSourceParams, LensSample,
        LensSampleParams,
    };
    let fixture = migrated_database?;
    let started_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000 - 30_000;
    let access = || LensAccessParams {
        all_teams: false,
        team: "team-lens".into(),
        key_hash: String::new(),
    };
    let sample = |source| LensSampleParams {
        exclude_internal: 0,
        taxonomy: Default::default(),
        profile: String::new(),
        access: access(),
        source,
        start: (started_ms - 60_000) as u64,
        end: (started_ms + 60_000) as u64,
        agent_name: String::new(),
        service: String::new(),
        filter_keys: Vec::new(),
        filter_values: Vec::new(),
        selected_team: String::new(),
        execution_ids: Vec::new(),
        sample_cap: 0,
        sample_percent: 100.0,
        preview: 0,
        after: String::new(),
        limit: 100,
        offset: 0,
    };
    let writer = Connection::writer(&fixture.database.url)?;
    insert_rows(
        &fixture.database.client,
        &writer,
        fixtures::DATABASE,
        InsertTable::OtelTraces,
        vec![BTreeMap::from([
            (
                "Timestamp".into(),
                serde_json::json!(started_ms * 1_000_000 + 5_999_999),
            ),
            ("Duration".into(), serde_json::json!(1_000_000)),
            ("TraceId".into(), serde_json::json!("pacific-trace")),
            ("SpanId".into(), serde_json::json!("pacific-root")),
            ("ParentSpanId".into(), serde_json::json!("")),
            ("SpanName".into(), serde_json::json!("pacific-root")),
            ("ObservationType".into(), serde_json::json!("agent")),
            ("AgentName".into(), serde_json::json!("pacific-agent")),
            ("TeamId".into(), serde_json::json!("team-lens")),
            ("ApiKeyHash".into(), serde_json::json!("")),
        ])],
    )
    .await?;
    insert_rows(
        &fixture.database.client,
        &writer,
        fixtures::DATABASE,
        InsertTable::SpendLogs,
        vec![BTreeMap::from([
            ("request_id".into(), serde_json::json!("pacific-request")),
            ("team_id".into(), serde_json::json!("team-lens")),
            ("start_time".into(), serde_json::json!(started_ms + 5)),
            ("end_time".into(), serde_json::json!(started_ms + 6)),
        ])],
    )
    .await?;
    let pacific = Connection::configured(&fixture.database.url, fixtures::DATABASE, "default", "")?;
    let listed = fetch::<ListTraces>(
        &fixture.database.client,
        &pacific,
        &ListTracesParams(contracts::ListTracesParams {
            access: contracts::ReadAccessParams {
                all_teams: false,
                user_id: String::new(),
                team_ids: vec!["team-lens".into()],
            },
            agent: String::new(),
            include_internal: true,
            by_last_activity: false,
            start_ms: started_ms - 60_000,
            end_ms: started_ms + 60_000,
            cursor_ms: 0,
            cursor_trace_id: String::new(),
            limit: 10,
        }),
    )
    .await?;
    let [trace] = listed.as_slice() else {
        return Err("expected one listed trace".into());
    };
    let traced = fetch::<LensSample>(
        &fixture.database.client,
        &pacific,
        &sample(ExecutionSource::Traces),
    )
    .await?;
    let found = fetch::<LensFindingSource>(
        &fixture.database.client,
        &pacific,
        &LensFindingSourceParams {
            taxonomy: Default::default(),
            profile: String::new(),
            access: access(),
            trace_id: trace.0.trace_id.clone(),
            trace_ref: trace.0.trace_ref.clone(),
            agent_name: "pacific-agent".into(),
            selected_team: String::new(),
            service: String::new(),
            filter_keys: Vec::new(),
            filter_values: Vec::new(),
        },
    )
    .await?;
    let listed_ns = i128::from(trace.0.start_ms) * 1_000_000;
    assert_eq!(
        (
            utc_instants(traced.iter().map(|row| row.start_time.as_str()))?,
            utc_instants(found.iter().map(|row| row.start_time.as_str()))?,
        ),
        (vec![listed_ns], vec![listed_ns],)
    );
    Ok(())
}

fn utc_instants<'a>(rendered: impl Iterator<Item = &'a str>) -> TestResult<Vec<i128>> {
    rendered
        .map(|text| {
            Ok(
                time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339)?
                    .unix_timestamp_nanos(),
            )
        })
        .collect()
}

#[derive(Clone, Copy, strum::AsRefStr)]
#[strum(serialize_all = "snake_case")]
enum ScopeCase {
    Admin,
    Team,
    OtherTeam,
}

impl ScopeCase {
    fn scope(self) -> QueryScope {
        match self {
            Self::Admin => QueryScope::All,
            Self::Team => QueryScope::Owned {
                user_id: String::new(),
                team_ids: vec!["team-a".into()],
            },
            Self::OtherTeam => QueryScope::Owned {
                user_id: String::new(),
                team_ids: vec!["team-b".into()],
            },
        }
    }
}

#[derive(Deserialize)]
struct QueryResult {
    data: Vec<Value>,
}

#[rstest]
#[case::costs(include_str!("queries/trace_costs.sql"), include_str!("queries/trace_costs.expected.json"))]
#[tokio::test]
async fn storage_queries_return_expected_rows(
    #[future(awt)] seeded_database: TestResult<SeededDatabase>,
    #[case] sql: &str,
    #[case] expected_json: &str,
    #[values(ScopeCase::Admin, ScopeCase::Team, ScopeCase::OtherTeam)] scope: ScopeCase,
) -> TestResult {
    let fixture = seeded_database?;
    let reader = fixture
        .readers
        .connection(&fixture.database.client, &scope.scope(), "fixture-secret")
        .await?;
    let result: QueryResult =
        serde_json::from_str(&query_sql(&fixture.database.client, &reader, sql).await?)?;
    let expected: BTreeMap<String, Vec<Value>> = serde_json::from_str(expected_json)?;
    assert_eq!(
        &result.data,
        expected
            .get(scope.as_ref())
            .ok_or("missing expected scope")?,
        "{}: {sql}",
        scope.as_ref()
    );
    Ok(())
}

#[rstest]
#[case::trace_summary("Trace summaries with tokens and errors", include_str!("../query/help/trace_summary.sql"), include_str!("queries/rollups.expected.json"))]
#[case::failed_spans("Recent failed spans", include_str!("../query/help/failed_spans.sql"), include_str!("queries/failed_spans.expected.json"))]
#[case::metadata_filter("Filter calls by nested metadata", include_str!("../query/help/metadata_filter.sql"), include_str!("queries/metadata_filters.expected.json"))]
#[tokio::test]
async fn documented_queries_render_and_return_expected_rows(
    #[future(awt)] seeded_database: TestResult<SeededDatabase>,
    fixture_clock: TestResult<u64>,
    #[case] name: &str,
    #[case] expected_sql: &str,
    #[case] expected_json: &str,
    #[values(ScopeCase::Admin, ScopeCase::Team, ScopeCase::OtherTeam)] scope: ScopeCase,
) -> TestResult {
    let fixture = seeded_database?;
    let reader = fixture
        .readers
        .connection(&fixture.database.client, &scope.scope(), "fixture-secret")
        .await?;
    let help = serde_json::to_value(query_help(&fixture.database.client, &reader).await?)?;
    let example = help["examples"]
        .as_array()
        .ok_or("missing examples")?
        .iter()
        .find(|example| example["name"] == name)
        .ok_or("missing documented query")?;
    let sql = example["sql"].as_str().ok_or("missing example SQL")?;
    assert_eq!(sql.trim(), expected_sql.trim());
    assert!(
        help["guide"]
            .as_str()
            .ok_or("missing guide")?
            .contains(&format!("{name}\n{sql}"))
    );
    let sql_at_fixture_time = sql.replace("now()", &format!("toDateTime({})", fixture_clock?));
    let result: QueryResult = serde_json::from_str(
        &query_sql(&fixture.database.client, &reader, &sql_at_fixture_time).await?,
    )?;
    let expected: BTreeMap<String, Vec<Value>> = serde_json::from_str(expected_json)?;
    assert_eq!(
        &result.data,
        expected
            .get(scope.as_ref())
            .ok_or("missing expected scope")?,
        "{}: {sql}",
        scope.as_ref()
    );
    Ok(())
}

#[fixture]
fn fixture_clock() -> TestResult<u64> {
    let spans = litellm_traces::decode_otlp(
        include_bytes!("../../traces/tests/fixtures/query_root.json"),
        Some("application/json"),
    )?;
    Ok(spans.first().ok_or("missing fixture root")?.start_ns / 1_000_000_000)
}

#[fixture]
fn admin_access() -> TestResult<contracts::ReadAccessParams> {
    Ok(serde_json::from_str(include_str!(
        "queries/read_access.json"
    ))?)
}

#[rstest]
#[tokio::test]
async fn typed_queries_read_normalized_spans_and_keep_trace_identities_separate(
    #[future(awt)] seeded_database: TestResult<SeededDatabase>,
    admin_access: TestResult<contracts::ReadAccessParams>,
) -> TestResult {
    let fixture = seeded_database?;
    let reader = Connection::reader(&fixture.database.url, DATABASE)?;
    let params = ListTracesParams::from(contracts::ListTracesParams {
        access: admin_access?,
        agent: String::new(),
        include_internal: true,
        by_last_activity: false,
        start_ms: 0,
        end_ms: i64::MAX / 1_000_000,
        cursor_ms: 0,
        cursor_trace_id: String::new(),
        limit: 10,
    });
    let traces = fetch::<ListTraces>(&fixture.database.client, &reader, &params).await?;
    assert_eq!(
        traces
            .iter()
            .map(|row| row.0.api_key_hash.as_str())
            .collect::<Vec<_>>(),
        ["key-b", "key-alt", "key-a"]
    );
    let trace = &traces[2].0;
    assert_eq!(
        (
            trace.span_count,
            trace.llm_calls,
            trace.tool_calls,
            trace.error_count
        ),
        (3, 1, 1, 1)
    );
    assert_eq!((trace.input_tokens, trace.output_tokens), (12, 6));
    assert_eq!(trace.input_preview, "Review the change");
    let span_params = TraceSpansParams {
        access: params.0.access,
        trace_id: trace.trace_id.clone(),
        trace_ref: trace.trace_ref.clone(),
    };
    let spans = fetch::<TraceSpans>(&fixture.database.client, &reader, &span_params).await?;
    assert_eq!(
        spans
            .iter()
            .map(|row| row.0.name.as_str())
            .collect::<Vec<_>>(),
        ["review", "completion", "lookup"]
    );
    assert!(
        spans
            .iter()
            .all(|row| row.0.api_key_hash == trace.api_key_hash)
    );
    assert_eq!(
        (
            spans[1].0.kind,
            spans[1].0.input_tokens,
            spans[1].0.output_tokens
        ),
        (litellm_traces::ObservationType::Llm, 12, 6)
    );
    assert_eq!(spans[2].0.status_message, "lookup timed out");
    Ok(())
}

#[rstest]
#[tokio::test]
async fn typed_trace_cursor_returns_the_next_fixture_trace(
    #[future(awt)] seeded_database: TestResult<SeededDatabase>,
    admin_access: TestResult<contracts::ReadAccessParams>,
) -> TestResult {
    let fixture = seeded_database?;
    let reader = Connection::reader(&fixture.database.url, DATABASE)?;
    let params = ListTracesParams::from(contracts::ListTracesParams {
        access: admin_access?,
        agent: String::new(),
        include_internal: true,
        by_last_activity: false,
        start_ms: 0,
        end_ms: i64::MAX / 1_000_000,
        cursor_ms: 0,
        cursor_trace_id: String::new(),
        limit: 1,
    });
    let first = fetch::<ListTraces>(&fixture.database.client, &reader, &params).await?;
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].0.api_key_hash, "key-b");
    let next_params = ListTracesParams::from(contracts::ListTracesParams {
        cursor_ms: first[0].0.start_ms,
        cursor_trace_id: first[0].0.trace_ref.clone(),
        ..params.0
    });
    let next = fetch::<ListTraces>(&fixture.database.client, &reader, &next_params).await?;
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].0.api_key_hash, "key-alt");
    assert_ne!(first[0].0.trace_ref, next[0].0.trace_ref);
    Ok(())
}

#[rstest]
#[tokio::test]
async fn a_recent_trace_page_fits_the_read_budget_on_a_large_history(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    admin_access: TestResult<contracts::ReadAccessParams>,
) -> TestResult {
    let fixture = migrated_database?;
    let start_ms = 1_700_000_000_000;
    let history = 20_000;
    let writer = Connection::writer(&fixture.database.url)?;
    let seed = format!(
        "INSERT INTO {DATABASE}.agent_traces_by_key (TeamId, ApiKeyHash, TraceId, RootInput, StartTs, EndTs, LlmCount)
         SELECT 'team', 'key', toString(number), repeat('x', 4096), ts, ts, 1
         FROM (SELECT number, fromUnixTimestamp64Milli({start_ms} + toInt64(number)) AS ts FROM numbers({history}))
         SETTINGS max_threads=1, max_block_size=1024, min_insert_block_size_rows=1024, min_insert_block_size_bytes=1048576"
    );
    litellm_storage_clickhouse::execute_statement(
        &fixture.database.client,
        &writer,
        &seed,
        std::time::Duration::from_secs(30),
    )
    .await?;
    let mut url = writer.url().clone();
    url.query_pairs_mut()
        .append_pair("max_threads", "1")
        .append_pair("max_memory_usage", "16777216");
    let reader = Connection::reader(url.as_str(), DATABASE)?;
    let params = ListTracesParams::from(contracts::ListTracesParams {
        access: admin_access?,
        agent: String::new(),
        include_internal: false,
        by_last_activity: false,
        start_ms,
        end_ms: start_ms + history,
        cursor_ms: 0,
        cursor_trace_id: String::new(),
        limit: 1,
    });
    let rows = fetch::<ListTraces>(&fixture.database.client, &reader, &params).await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0.trace_id, (history - 1).to_string());
    Ok(())
}

#[rstest]
#[tokio::test]
async fn run_candidates_filter_agents_before_pagination(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let (start_ms, end_ms) = seed_interleaved_agent_runs(&fixture).await?;
    let config = litellm_traces_clickhouse::Config::new(
        fixtures::DATABASE.into(),
        &fixture.database.url,
        7,
    )?;
    let store = litellm_traces_clickhouse::ClickHouseTraces::new(
        fixture.database.client.clone(),
        config.storage().reader().clone(),
    );
    let reader = litellm_traces_cache::TraceReader::new(usize::MAX);
    let access = contracts::ReadAccessParams {
        all_teams: true,
        user_id: String::new(),
        team_ids: Vec::new(),
    };
    let params = contracts::ListTracesParams {
        access: access.clone(),
        agent: "A".into(),
        include_internal: true,
        by_last_activity: false,
        start_ms,
        end_ms,
        cursor_ms: 0,
        cursor_trace_id: String::new(),
        limit: 2,
    };
    assert!(store.summary_page(&params).await?.is_none());
    let first = reader
        .list_traces(&store, &access, "A", true, false, start_ms, end_ms, None, 2)
        .await?;
    assert_eq!(
        first
            .data
            .iter()
            .map(|run| run.trace_id.as_str())
            .collect::<Vec<_>>(),
        ["a-new", "a-middle"]
    );
    let owner = first.data[0].owner.as_ref().ok_or("missing trace owner")?;
    assert_eq!(owner.key_alias, "work key");
    assert_eq!(owner.user_email, "dev@example.com");
    let older = first.data[1]
        .owner
        .as_ref()
        .ok_or("missing older trace owner")?;
    assert!(older.key_alias.is_empty());
    assert_eq!(older.api_key_hash, "key-a");
    let next = reader
        .list_traces(
            &store,
            &access,
            "A",
            true,
            false,
            start_ms,
            end_ms,
            first.next_cursor.as_deref(),
            2,
        )
        .await?;
    assert_eq!(
        next.data
            .iter()
            .map(|run| run.trace_id.as_str())
            .collect::<Vec<_>>(),
        ["a-old"]
    );
    let unfiltered = reader
        .list_traces(&store, &access, "", true, false, start_ms, end_ms, None, 10)
        .await?;
    assert_eq!(unfiltered.data.len(), 6);
    assert_eq!(unfiltered.data[0].trace_id, "b-new");
    Ok(())
}

#[rstest]
#[tokio::test]
async fn run_candidates_hide_runs_without_model_or_tool_calls_before_pagination(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let (start_ms, end_ms) = seed_runs_with_and_without_calls(&fixture).await?;
    let config = litellm_traces_clickhouse::Config::new(
        fixtures::DATABASE.into(),
        &fixture.database.url,
        7,
    )?;
    let store = litellm_traces_clickhouse::ClickHouseTraces::new(
        fixture.database.client.clone(),
        config.storage().reader().clone(),
    );
    let access = contracts::ReadAccessParams {
        all_teams: true,
        user_id: String::new(),
        team_ids: Vec::new(),
    };
    let reader = litellm_traces_cache::TraceReader::new(usize::MAX);
    let hidden = reader
        .list_traces(&store, &access, "", false, false, start_ms, end_ms, None, 1)
        .await?;
    assert_eq!(hidden.data[0].trace_id, "tool-run");
    let hidden_next = reader
        .list_traces(
            &store,
            &access,
            "",
            false,
            false,
            start_ms,
            end_ms,
            hidden.next_cursor.as_deref(),
            1,
        )
        .await?;
    assert_eq!(hidden_next.data[0].trace_id, "model-run");
    let shown = reader
        .list_traces(&store, &access, "", true, false, start_ms, end_ms, None, 10)
        .await?;
    assert_eq!(
        shown
            .data
            .iter()
            .map(|run| run.trace_id.as_str())
            .collect::<Vec<_>>(),
        ["internal-new", "tool-run", "internal-old", "model-run"]
    );
    Ok(())
}

#[rstest]
#[case::billed_failure(include_bytes!("../../traces/tests/fixtures/google_adk_billed_failure.json"))]
#[case::retry(include_bytes!("../../traces/tests/fixtures/pydantic_ai_retry.json"))]
#[case::swarm(include_bytes!("../../traces/tests/fixtures/deepagents_swarm.json"))]
#[tokio::test]
async fn captured_sdk_exports_round_trip_through_clickhouse(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    admin_access: TestResult<contracts::ReadAccessParams>,
    #[case] export: &[u8],
) -> TestResult {
    let fixture = migrated_database?;
    let exported = insert_export(&fixture, export, "team-a", "key-a").await?;
    let run = exported
        .iter()
        .find(|span| span.parent_span_id.is_empty())
        .ok_or("missing root span")?
        .trace_id
        .clone();
    let decoded = exported
        .into_iter()
        .filter(|span| span.trace_id == run)
        .collect::<Vec<_>>();
    let reader = Connection::reader(&fixture.database.url, DATABASE)?;
    let params = TraceSpansParams {
        access: admin_access?,
        trace_id: run.clone(),
        trace_ref: String::new(),
    };
    let stored = fetch::<TraceSpans>(&fixture.database.client, &reader, &params).await?;
    assert_eq!(stored.len(), decoded.len());
    let list_params = ListTracesParams::from(contracts::ListTracesParams {
        access: params.access,
        agent: String::new(),
        include_internal: true,
        by_last_activity: false,
        start_ms: 0,
        end_ms: i64::MAX / 1_000_000,
        cursor_ms: 0,
        cursor_trace_id: String::new(),
        limit: 10,
    });
    let traces = fetch::<ListTraces>(&fixture.database.client, &reader, &list_params)
        .await?
        .into_iter()
        .filter(|trace| trace.0.trace_id == run)
        .collect::<Vec<_>>();
    assert_eq!(traces.len(), 1);
    let roots = decoded
        .iter()
        .filter(|span| span.parent_span_id.is_empty())
        .collect::<Vec<_>>();
    assert_eq!(roots.len(), 1);
    assert_eq!(
        traces[0].0.status,
        serde_json::from_value::<litellm_traces::SpanStatus>(serde_json::json!(
            roots[0].status_code
        ))
        .unwrap()
    );
    assert_eq!(
        traces[0].0.error_count,
        decoded
            .iter()
            .filter(|span| span.status_code == "STATUS_CODE_ERROR")
            .count() as u64
    );
    let by_id: BTreeMap<_, _> = stored
        .iter()
        .map(|row| (row.0.span_id.as_str(), &row.0))
        .collect();
    for span in &decoded {
        let row = by_id
            .get(span.span_id.as_str())
            .ok_or("missing captured span")?;
        assert_eq!(row.parent_span_id, span.parent_span_id);
        assert_eq!(row.start_ns as u64, span.start_ns);
        assert_eq!(row.duration_ns, span.end_ns - span.start_ns);
        assert_eq!(row.input_tokens, span.normalized.input_tokens);
        assert_eq!(row.output_tokens, span.normalized.output_tokens);
        assert_eq!(
            row.status,
            serde_json::from_value::<litellm_traces::SpanStatus>(serde_json::json!(
                span.status_code
            ))
            .unwrap()
        );
    }
    Ok(())
}

#[rstest]
#[tokio::test]
async fn stored_claude_code_session_lists_its_first_prompt_and_last_reply(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    admin_access: TestResult<contracts::ReadAccessParams>,
) -> TestResult {
    let fixture = migrated_database?;
    let spans: Vec<_> = litellm_traces::decode_otlp(
        include_bytes!("../../traces/tests/fixtures/claude_code_native_traces.json"),
        Some("application/json"),
    )?
    .into_iter()
    .chain(litellm_traces::decode_otlp_logs(
        include_bytes!("../../traces/tests/fixtures/claude_code_native_logs.json"),
        Some("application/json"),
    )?)
    .collect();
    let trace_id = spans[0].trace_id.clone();
    let tenant = litellm_traces::Tenant {
        team_id: "team-a".to_owned(),
        api_key_hash: "key-a".to_owned(),
        org_id: String::new(),
        user_id: String::new(),
        ..Default::default()
    };
    insert_shared_rows(
        &fixture.database.client,
        &Connection::writer(&fixture.database.url)?,
        DATABASE,
        InsertTable::OtelTraces,
        span_rows(spans, &tenant),
    )
    .await?;
    let reader = Connection::reader(&fixture.database.url, DATABASE)?;
    let params = TraceSpansParams {
        access: admin_access?,
        trace_id,
        trace_ref: String::new(),
    };
    let rows = fetch::<TraceSpans>(&fixture.database.client, &reader, &params)
        .await?
        .into_iter()
        .map(|row| row.0)
        .collect::<Vec<_>>();
    let summary = litellm_traces::resolve_trace(&params.trace_id, "", &rows, &[])
        .ok_or("missing trace")?
        .summary;
    assert_eq!(
        (
            summary.input_preview.as_str(),
            summary.output_preview.as_str()
        ),
        (
            "Say MINIMAL-COMMENTARY, read README.txt, run a Bash command printing MINIMAL-EXPECTED that exits 3 without retrying, then reply MINIMAL-FINAL.",
            "Both subagents are done. They both ran in the background, not one in the foreground as you asked.\n\n- **Reader:** NATIVE-READER LENS-REPLAY-ALPHA (the marker from README.txt)\n- **Checker:** NATIVE-CHECKER 15 (from `python3`, 7+8)\n\nNATIVE-AGE"
        )
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn stored_trace_without_an_agent_reply_lists_its_last_model_reply(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    admin_access: TestResult<contracts::ReadAccessParams>,
) -> TestResult {
    let fixture = migrated_database?;
    let spans = litellm_traces::decode_otlp(
        include_bytes!("../../traces/tests/fixtures/langchain_simple.json"),
        Some("application/json"),
    )?;
    let trace_id = spans[0].trace_id.clone();
    let tenant = litellm_traces::Tenant {
        team_id: "team-a".to_owned(),
        api_key_hash: "key-a".to_owned(),
        ..Default::default()
    };
    insert_shared_rows(
        &fixture.database.client,
        &Connection::writer(&fixture.database.url)?,
        DATABASE,
        InsertTable::OtelTraces,
        span_rows(spans, &tenant),
    )
    .await?;
    let reader = Connection::reader(&fixture.database.url, DATABASE)?;
    let params = TraceSpansParams {
        access: admin_access?,
        trace_id,
        trace_ref: String::new(),
    };
    let rows = fetch::<TraceSpans>(&fixture.database.client, &reader, &params)
        .await?
        .into_iter()
        .map(|row| row.0)
        .collect::<Vec<_>>();
    let summary = litellm_traces::resolve_trace(&params.trace_id, "", &rows, &[])
        .ok_or("missing trace")?
        .summary;
    assert!(
        summary
            .output_preview
            .starts_with("An **agent trace** is a recorded timeline of what an AI agent did"),
        "{}",
        summary.output_preview
    );
    assert_eq!(summary.output_preview.chars().count(), 240);
    Ok(())
}

#[rstest]
#[tokio::test]
async fn a_span_with_its_own_content_loads_without_reading_the_rest_of_the_trace(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    admin_access: TestResult<contracts::ReadAccessParams>,
) -> TestResult {
    let fixture = migrated_database?;
    let trace_id = "5b8efff798038103d269b633813fc60c";
    let span = |id: u16,
                kind: &str,
                input: String|
     -> TestResult<BTreeMap<String, serde_json::Value>> {
        Ok(serde_json::from_value(serde_json::json!({
            "Timestamp": 1_700_000_000_000_000_000_i64 + i64::from(id) * 1_000_000_000,
            "TraceId": trace_id, "SpanId": format!("{id:016x}"),
            "ParentSpanId": if id == 0 { String::new() } else { format!("{:016x}", 0) },
            "TeamId": "team-a", "ApiKeyHash": "key-a", "SpanName": kind, "ObservationType": kind,
            "Input": input, "Output": "done",
        }))?)
    };
    let mut rows = vec![span(0, "agent", "Summarize the incident".into())?];
    for id in 1..=400 {
        rows.push(span(id, "llm", "x".repeat(256 * 1024))?);
    }
    rows.push(span(401, "tool", "{\"query\":\"status\"}".into())?);
    insert_rows(
        &fixture.database.client,
        &Connection::writer(&fixture.database.url)?,
        DATABASE,
        InsertTable::OtelTraces,
        rows,
    )
    .await?;
    let budgeted = Connection::reader(
        &format!("{}?max_memory_usage=67108864", fixture.database.url),
        DATABASE,
    )?;
    let access = admin_access?;
    for (id, input) in [
        (401, "{\"query\":\"status\"}"),
        (0, "Summarize the incident"),
    ] {
        let params = SpanDetailParams {
            access: access.clone(),
            trace_id: trace_id.to_owned(),
            trace_ref: String::new(),
            span_id: format!("{id:016x}"),
        };
        let detail = fetch::<SpanDetail>(&fixture.database.client, &budgeted, &params)
            .await?
            .into_iter()
            .next()
            .ok_or("missing span")?;
        assert_eq!(
            (detail.input.as_str(), detail.output.as_str()),
            (input, "done")
        );
    }
    Ok(())
}

#[rstest]
#[tokio::test]
async fn stored_span_events_are_returned_with_the_span_detail(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    admin_access: TestResult<contracts::ReadAccessParams>,
) -> TestResult {
    let fixture = migrated_database?;
    let trace_id = "0af7651916cd43dd8448eb211c80319c";
    let span_id = "b7ad6b7169203331";
    let body = serde_json::json!({"resourceSpans": [{"scopeSpans": [{"spans": [{
        "traceId": trace_id,
        "spanId": span_id,
        "name": "operation",
        "startTimeUnixNano": "1700000000000000000",
        "endTimeUnixNano": "1700000001000000000",
        "events": [
            {
                "timeUnixNano": "1700000000250000001",
                "name": "exception",
                "attributes": [
                    {"key": "exception.type", "value": {"stringValue": "ValueError"}},
                    {"key": "exception.stacktrace", "value": {"stringValue": "frame"}},
                ],
            },
            {"timeUnixNano": "1700000000500000002", "name": "checkpoint"},
        ],
    }]}]}]})
    .to_string();
    let tenant = litellm_traces::Tenant {
        team_id: "team-a".to_owned(),
        api_key_hash: "key-a".to_owned(),
        org_id: String::new(),
        user_id: String::new(),
        ..Default::default()
    };
    insert_shared_rows(
        &fixture.database.client,
        &Connection::writer(&fixture.database.url)?,
        DATABASE,
        InsertTable::OtelTraces,
        span_rows(
            litellm_traces::decode_otlp(body.as_bytes(), Some("application/json"))?,
            &tenant,
        ),
    )
    .await?;
    let reader = Connection::reader(&fixture.database.url, DATABASE)?;
    let params = SpanDetailParams {
        access: admin_access?,
        trace_id: trace_id.to_owned(),
        trace_ref: String::new(),
        span_id: span_id.to_owned(),
    };
    let detail = fetch::<SpanDetail>(&fixture.database.client, &reader, &params)
        .await?
        .into_iter()
        .next()
        .ok_or("missing span")?;
    assert_eq!(
        (
            detail.event_timestamps_ns,
            detail.event_names,
            detail.event_attributes
        ),
        (
            vec![
                "1700000000250000001".to_owned(),
                "1700000000500000002".to_owned()
            ],
            vec!["exception".to_owned(), "checkpoint".to_owned()],
            vec![
                BTreeMap::from([
                    ("exception.stacktrace".to_owned(), "frame".to_owned()),
                    ("exception.type".to_owned(), "ValueError".to_owned()),
                ]),
                BTreeMap::new(),
            ],
        )
    );
    Ok(())
}

#[rstest]
#[case::root_span("SpanAttributes")]
#[case::root_resource("ResourceAttributes")]
#[tokio::test]
async fn eval_traces_stay_out_of_production_sampling_and_dashboards(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] attribute_field: &str,
) -> TestResult {
    use litellm_traces_clickhouse::query::lens::{
        ExecutionSource, LensAccessParams, LensAgents, LensAgentsParams, LensAvailability,
        LensAvailabilityParams, LensSample, LensSampleParams, TraceAgents, TraceAgentsParams,
    };
    let fixture = migrated_database?;
    let now_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000;
    let start_ms = now_ms - 10_000;
    let end_ms = now_ms + 60_000;
    let trace_rows = [
        ("eval-trace", "eval-root", "", "eval-agent", true),
        (
            "eval-trace",
            "eval-child",
            "eval-root",
            "eval-child-agent",
            false,
        ),
        (
            "eval-trace",
            "eval-managed",
            "eval-root",
            "eval-agent",
            false,
        ),
        (
            "eval-trace",
            "eval-provider",
            "eval-root",
            "eval-agent",
            false,
        ),
        (
            "eval-trace",
            "eval-gateway",
            "eval-root",
            "eval-agent",
            false,
        ),
        (
            "eval-trace",
            "eval-legacy",
            "eval-root",
            "eval-agent",
            false,
        ),
        (
            "eval-trace",
            "eval-transport",
            "eval-root",
            "eval-agent",
            false,
        ),
        (
            "eval-trace",
            "eval-attempt",
            "eval-root",
            "eval-agent",
            false,
        ),
        (
            "production-trace",
            "production-root",
            "",
            "production-agent",
            false,
        ),
    ]
    .into_iter()
    .map(|(trace_id, span_id, parent, agent, eval)| {
        let mut row = BTreeMap::from([
            ("Timestamp".into(), serde_json::json!(start_ms * 1_000_000)),
            ("Duration".into(), serde_json::json!(1_000_000)),
            ("TraceId".into(), serde_json::json!(trace_id)),
            ("SpanId".into(), serde_json::json!(span_id)),
            ("ParentSpanId".into(), serde_json::json!(parent)),
            ("SpanName".into(), serde_json::json!(span_id)),
            ("ObservationType".into(), serde_json::json!("llm")),
            ("AgentName".into(), serde_json::json!(agent)),
            ("TeamId".into(), serde_json::json!("team-lens")),
            (
                "ApiKeyHash".into(),
                serde_json::json!(if trace_id == "production-trace" {
                    "key-production"
                } else {
                    "key-lens"
                }),
            ),
            (
                "LiteLLMRequestId".into(),
                serde_json::json!(if span_id == "eval-child" {
                    "eval-response"
                } else {
                    ""
                }),
            ),
            (
                "CallKeys".into(),
                serde_json::json!(match span_id {
                    "eval-managed" => vec![litellm_traces::CallKey::ProviderResponse(
                        "eval-managed-response".into()
                    )],
                    "eval-provider" => vec![litellm_traces::CallKey::ProviderRequest(
                        "eval-provider-request".into()
                    )],
                    "eval-gateway" => vec![litellm_traces::CallKey::LiteLlmRequest(
                        "eval-gateway-call".into()
                    )],
                    "eval-legacy" => vec![litellm_traces::CallKey::LiteLlmRequest(
                        "eval-legacy-request".into()
                    )],
                    "eval-transport" => vec![litellm_traces::CallKey::Transport],
                    "eval-attempt" => vec![litellm_traces::CallKey::GatewayAttempt],
                    _ => Vec::new(),
                }),
            ),
            (
                attribute_field.into(),
                if eval {
                    serde_json::json!({"deployment.environment":"lens-eval"})
                } else {
                    serde_json::json!({})
                },
            ),
        ]);
        if matches!(span_id, "eval-transport" | "eval-attempt") {
            row.entry("SpanAttributes".into())
                .or_insert_with(|| serde_json::json!({}))["lens.original_trace_id"] =
                serde_json::json!(format!("original-{span_id}"));
        }
        row
    })
    .collect();
    let writer = Connection::writer(&fixture.database.url)?;
    insert_rows(
        &fixture.database.client,
        &writer,
        fixtures::DATABASE,
        InsertTable::OtelTraces,
        trace_rows,
    )
    .await?;
    let spend_rows = [
        ("eval-by-trace", "eval-trace", "", serde_json::json!({})),
        (
            "eval-by-response",
            "",
            "eval-response",
            serde_json::json!({}),
        ),
        (
            "eval-by-managed-response",
            "",
            "resp_cmVzcG9uc2VfaWQ6ZXZhbC1tYW5hZ2VkLXJlc3BvbnNlO21vZGVsOmZpeHR1cmU=",
            serde_json::json!({}),
        ),
        ("eval-by-provider-request", "", "", serde_json::json!({})),
        ("eval-by-gateway-call", "", "", serde_json::json!({})),
        ("eval-legacy-request", "", "", serde_json::json!({})),
        (
            "eval-transport-request",
            "original-eval-transport",
            "",
            serde_json::json!({}),
        ),
        (
            "eval-attempt-request",
            "original-eval-attempt",
            "",
            serde_json::json!({}),
        ),
        (
            "eval-by-metadata",
            "",
            "",
            serde_json::json!({"requester_metadata":{"deployment.environment":"lens-eval"}}),
        ),
        (
            "production-request",
            "",
            "eval-response",
            serde_json::json!({}),
        ),
    ]
    .into_iter()
    .map(|(id, trace_id, response_id, metadata)| {
        BTreeMap::from([
            ("request_id".into(), serde_json::json!(id)),
            ("trace_id".into(), serde_json::json!(trace_id)),
            (
                "span_id".into(),
                serde_json::json!(match id {
                    "eval-transport-request" => "eval-transport",
                    "eval-attempt-request" => "eval-attempt",
                    _ => "",
                }),
            ),
            ("response_id".into(), serde_json::json!(response_id)),
            ("team_id".into(), serde_json::json!("team-lens")),
            (
                "api_key".into(),
                serde_json::json!(if id == "production-request" {
                    "key-production"
                } else {
                    "key-lens"
                }),
            ),
            (
                "provider_request_id".into(),
                serde_json::json!(if id == "eval-by-provider-request" {
                    "eval-provider-request"
                } else {
                    ""
                }),
            ),
            (
                "litellm_call_id".into(),
                serde_json::json!(if id == "eval-by-gateway-call" {
                    "eval-gateway-call"
                } else {
                    ""
                }),
            ),
            ("start_time".into(), serde_json::json!(start_ms)),
            ("end_time".into(), serde_json::json!(start_ms + 1)),
            ("metadata".into(), serde_json::json!(metadata.to_string())),
        ])
    })
    .collect();
    insert_rows(
        &fixture.database.client,
        &writer,
        fixtures::DATABASE,
        InsertTable::SpendLogs,
        spend_rows,
    )
    .await?;
    let connection =
        Connection::configured(&fixture.database.url, fixtures::DATABASE, "default", "")?;
    let availability = fetch::<LensAvailability>(
        &fixture.database.client,
        &connection,
        &LensAvailabilityParams {
            access: LensAccessParams {
                all_teams: false,
                team: "team-lens".into(),
                key_hash: "key-lens".into(),
            },
        },
    )
    .await?;
    assert_eq!(availability.len(), 1);
    assert_eq!(availability[0].traces, 0);
    assert_eq!(availability[0].requests, 0);
    let sampled = fetch::<LensSample>(
        &fixture.database.client,
        &connection,
        &LensSampleParams {
            exclude_internal: 0,
            taxonomy: Default::default(),
            profile: String::new(),
            access: LensAccessParams {
                all_teams: false,
                team: "team-lens".into(),
                key_hash: String::new(),
            },
            source: ExecutionSource::Both,
            start: start_ms as u64,
            end: end_ms as u64,
            agent_name: String::new(),
            service: String::new(),
            filter_keys: Vec::new(),
            filter_values: Vec::new(),
            selected_team: String::new(),
            execution_ids: Vec::new(),
            sample_cap: 0,
            sample_percent: 100.0,
            preview: 0,
            after: String::new(),
            limit: 100,
            offset: 0,
        },
    )
    .await?;
    let sampled_ids: std::collections::BTreeSet<_> =
        sampled.iter().map(|row| row.trace_id.as_str()).collect();
    assert_eq!(
        sampled_ids,
        std::collections::BTreeSet::from(["production-trace"])
    );
    let access = contracts::ReadAccessParams {
        all_teams: false,
        user_id: String::new(),
        team_ids: vec!["team-lens".into()],
    };
    let listed = fetch::<ListTraces>(
        &fixture.database.client,
        &connection,
        &ListTracesParams(contracts::ListTracesParams {
            access: access.clone(),
            agent: String::new(),
            include_internal: true,
            by_last_activity: false,
            start_ms,
            end_ms,
            cursor_ms: 0,
            cursor_trace_id: String::new(),
            limit: 100,
        }),
    )
    .await?;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].0.trace_id, "production-trace");
    let agents = fetch::<TraceAgents>(
        &fixture.database.client,
        &connection,
        &TraceAgentsParams {
            all_teams: false,
            user_id: String::new(),
            team_ids: vec!["team-lens".into()],
            start_ms,
            end_ms,
            limit: 100,
        },
    )
    .await?;
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].agent_name, "production-agent");
    assert_eq!(agents[0].runs, 1);
    let discovered = fetch::<LensAgents>(
        &fixture.database.client,
        &connection,
        &LensAgentsParams {
            access: LensAccessParams {
                all_teams: false,
                team: "team-lens".into(),
                key_hash: String::new(),
            },
        },
    )
    .await?;
    assert_eq!(discovered.len(), 1);
    assert_eq!(discovered[0].agent_name, "production-agent");
    let explicit = fetch::<TraceSpans>(
        &fixture.database.client,
        &connection,
        &TraceSpansParams {
            access,
            trace_id: "eval-trace".into(),
            trace_ref: String::new(),
        },
    )
    .await?;
    assert_eq!(explicit.len(), 8);
    Ok(())
}
