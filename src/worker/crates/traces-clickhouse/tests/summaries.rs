use litellm_traces::query::named::{ListTracesParams, ReadAccessParams};
use litellm_traces_cache::{TraceReader, TraceStore};
use litellm_traces_clickhouse::{
    ClickHouseTraces, Config, Connection, InsertTable, insert_rows, summaries,
};
use rstest::rstest;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[path = "queries/support.rs"]
mod fixtures;
mod support;

use fixtures::{
    DATABASE, SeededDatabase, migrated_database, seed_interleaved_agent_runs,
    seed_runs_with_and_without_calls, seed_runs_with_staggered_ends, seeded_database,
};
use support::TestResult;

fn access(all_teams: bool, user_id: &str, teams: &[&str]) -> ReadAccessParams {
    ReadAccessParams {
        all_teams,
        user_id: user_id.into(),
        team_ids: teams.iter().map(|team| (*team).into()).collect(),
    }
}

fn list_params(access: ReadAccessParams) -> ListTracesParams {
    ListTracesParams {
        access,
        agent: String::new(),
        include_internal: true,
        by_last_activity: false,
        start_ms: 0,
        end_ms: 2_000_000_000_000,
        cursor_ms: 0,
        cursor_trace_id: String::new(),
        limit: 50,
    }
}

fn span(user: &str, id: &str) -> BTreeMap<String, Value> {
    BTreeMap::from([
        ("Timestamp".into(), json!(1_790_000_000_000_000_000_i64)),
        ("TraceId".into(), json!("shared-trace")),
        ("SpanId".into(), json!(id)),
        ("SpanName".into(), json!(format!("{user} step"))),
        ("InputPreview".into(), json!(format!("{user} input"))),
        ("ObservationType".into(), json!("llm")),
        ("TeamId".into(), json!("team")),
        ("ApiKeyHash".into(), json!("key")),
        ("UserId".into(), json!(user)),
        ("Duration".into(), json!(1_000_000)),
        ("LiteLLMRequestId".into(), json!(format!("response-{id}"))),
        ("CallEvidence".into(), json!("complete")),
    ])
}

fn cost(user: &str) -> BTreeMap<String, Value> {
    BTreeMap::from([
        ("request_id".into(), json!("request-first")),
        ("response_id".into(), json!("response-first")),
        ("team_id".into(), json!("team")),
        ("api_key".into(), json!("key")),
        ("user".into(), json!(user)),
        ("start_time".into(), json!(1_790_000_000_000_i64)),
        ("end_time".into(), json!(1_790_000_000_001_i64)),
        ("spend".into(), json!(0.25)),
    ])
}

#[rstest]
#[case::request(json!({"lens.capture.source":"gateway"}), "Read the file", "Read the file", 1)]
#[case::repeated_greeting(json!({"lens.capture.source":"gateway"}), "hello", "hello", 1)]
#[case::grouped_chat(json!({"lens.capture.source":"gateway","lens.original_trace_id":"request"}), "Read the file", "hello", 1)]
#[case::application_trace(json!({}), "Read the file", "hello", 0)]
#[tokio::test]
async fn list_and_detail_title_the_gateway_request_from_its_current_question(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] attributes: Value,
    #[case] current: &str,
    #[case] expected: &str,
    #[case] tools: u64,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let input = json!([
        {"role":"user","content":"hello"},
        {"role":"assistant","content":"Hi"},
        {"role":"user","content":current},
        {"role":"assistant","content":"","tool_calls":[{"id":"read","name":"read_file"}]},
        {"role":"tool","tool_call_id":"read","content":"Found it"}
    ]);
    let output = json!([{"role":"assistant","tool_calls":[{"id":"test","name":"functions.exec_command","arguments":{"cmd":"cargo test"}}]}]);
    let row = span("owner", "call")
        .into_iter()
        .chain([
            ("Input".into(), json!(input.to_string())),
            ("InputPreview".into(), json!("hello")),
            ("Output".into(), json!(output.to_string())),
            ("SpanAttributes".into(), attributes),
        ])
        .collect();
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![row],
    )
    .await?;
    let scope = access(true, "", &[]);
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    summaries::project(client, &config, 16, &mut None).await?;
    let page = store
        .summary_page(&list_params(scope.clone()))
        .await?
        .unwrap();
    assert_eq!(page.data[0].input_preview, expected);
    let summary = &page.data[0];
    assert_eq!(summary.tool_calls, tools);
    assert_eq!(
        summary.task_types.first().map(|t| t.kind),
        (tools > 0).then_some(litellm_traces::TraceTaskKind::Testing)
    );
    let trace = TraceReader::new(usize::MAX)
        .get_trace(&store, &scope, &summary.trace_id, &summary.trace_ref)
        .await?
        .unwrap();
    assert_eq!(trace.summary.input_preview, expected);
    Ok(())
}

#[rstest]
#[case::cli("gateway", "claude-cli/1 (external, cli)", "", "provider", "model", ("claude-code", "provider/model"))]
#[case::agent_sdk("gateway", "claude-cli/1 (external, sdk-py, agent-sdk/1)", "", "provider", "custom/model", ("claude-agent-sdk", "custom/model"))]
#[case::plain_client("gateway", "client/1", "", "", "model", ("", "model"))]
#[case::explicit_framework("gateway", "claude-cli/1", "openai-codex", "provider", "model", ("openai-codex", "provider/model"))]
#[case::other_exporter("", "claude-cli/1", "", "provider", "model", ("", "model"))]
#[tokio::test]
async fn gateway_client_and_provider_labels_agree_on_stored_trace_reads(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] source: &str,
    #[case] client_name: &str,
    #[case] framework: &str,
    #[case] provider: &str,
    #[case] model: &str,
    #[case] expected: (&str, &str),
) -> TestResult {
    let (expected_framework, expected_model) = expected;
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let row = span("owner", "call").into_iter().chain([
        ("Model".into(), json!(model)), ("Framework".into(), json!(framework)),
        ("SpanAttributes".into(), json!({"metadata.user_agent":client_name, "gen_ai.system":provider, "lens.capture.source":source})),
    ]).collect();
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![row],
    )
    .await?;
    let scope = access(true, "", &[]);
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    summaries::project(client, &config, 16, &mut None).await?;
    let page = store
        .summary_page(&list_params(scope.clone()))
        .await?
        .unwrap();
    let summary = &page.data[0];
    let frameworks: Vec<_> = (!expected_framework.is_empty())
        .then_some(expected_framework)
        .into_iter()
        .collect();
    assert_eq!(summary.frameworks, frameworks);
    assert_eq!(summary.models, [expected_model]);
    let trace = TraceReader::new(usize::MAX)
        .get_trace(&store, &scope, &summary.trace_id, &summary.trace_ref)
        .await?
        .unwrap();
    assert_eq!(trace.summary.frameworks, frameworks);
    assert_eq!(trace.spans[0].model.as_deref(), Some(expected_model));
    Ok(())
}

#[rstest]
#[case::span("litellm", json!({"session.id":"s"}), json!({}))]
#[case::resource("sdk", json!({}), json!({"session.id":"s"}))]
#[case::codex("codex_cli_rs", json!({"conversation.id":"s"}), json!({}))]
#[case::custom("sdk", json!({"chat_id":"s"}), json!({"lens.session.attribute":"chat_id"}))]
#[tokio::test]
async fn chats_only_finds_an_older_chat_before_paging(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[values(false, true)] projected: bool,
    #[case] scope: &str,
    #[case] attributes: Value,
    #[case] resource: Value,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let row = |id: &str, timestamp: i64, scope: &str, attributes: Value, resource: Value| {
        span("owner", id)
            .into_iter()
            .chain([
                ("TraceId".into(), json!(id)),
                ("Timestamp".into(), json!(timestamp)),
                ("ScopeName".into(), json!(scope)),
                ("SpanAttributes".into(), attributes),
                ("ResourceAttributes".into(), resource),
            ])
            .collect()
    };
    let start = 1_790_000_000_000_000_000;
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![
            row("chat", start, scope, attributes, resource),
            row(
                "request",
                start + 1_000_000,
                "sdk",
                json!({"session.id":"  "}),
                json!({}),
            ),
            row(
                "hidden",
                start + 2_000_000,
                "litellm",
                json!({"session.id":"hidden","metadata.user_agent":"lens-signals"}),
                json!({}),
            ),
        ],
    )
    .await?;
    if projected {
        summaries::project(client, &config, 16, &mut None).await?;
    }
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    let params = ListTracesParams {
        limit: 1,
        ..list_params(access(true, "", &[]))
    };
    let reader = TraceReader::new(usize::MAX);
    let all = reader
        .list_traces(
            &store,
            &params.access,
            "",
            true,
            false,
            params.start_ms,
            params.end_ms,
            None,
            1,
        )
        .await?;
    assert_eq!(all.data[0].trace_id, "request");
    let chats = store.with_chats_only(true);
    assert_eq!(chats.summary_page(&params).await?.is_some(), projected);
    let page = reader
        .list_traces(
            &chats,
            &params.access,
            "",
            true,
            false,
            params.start_ms,
            params.end_ms,
            None,
            1,
        )
        .await?;
    assert_eq!(page.data[0].trace_id, "chat");
    let next = reader
        .list_traces(
            &chats,
            &params.access,
            "",
            true,
            false,
            params.start_ms,
            params.end_ms,
            page.next_cursor.as_deref(),
            1,
        )
        .await?;
    assert!(next.data.is_empty());
    Ok(())
}

#[rstest]
#[tokio::test]
async fn internal_lens_calls_stay_out_of_the_trace_list(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[values(false, true)] projected: bool,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let call = |trace: &str, id: &str, attributes: Value| {
        span("owner", id)
            .into_iter()
            .chain([
                ("TraceId".into(), json!(trace)),
                ("ScopeName".into(), json!("litellm")),
                ("SpanAttributes".into(), attributes),
            ])
            .collect()
    };
    let child = |trace: &str, id: &str, parent: &str| {
        let row: BTreeMap<String, Value> = call(trace, id, json!({"gen_ai.operation.name":"chat"}));
        row.into_iter()
            .chain([("ParentSpanId".into(), json!(parent))])
            .collect()
    };
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![
            call(
                "internal",
                "a",
                json!({"metadata.user_agent":"lens-signals", "http.route":"/v1/decisions"}),
            ),
            call(
                "embedding",
                "e",
                json!({"user_agent.original":"lens-signals", "http.route":"/v1/embeddings"}),
            ),
            call(
                "tagged",
                "f",
                json!({"metadata.tags":r#"["litellm-lens-profiles"]"#}),
            ),
            call(
                "ordinary",
                "b",
                json!({"metadata.user_agent":"sdk", "http.route":"/v1/decisions"}),
            ),
            call(
                "mixed",
                "c",
                json!({"metadata.user_agent":"lens-signals", "http.route":"/v1/chat/completions"}),
            ),
            call("mixed", "d", json!({"metadata.user_agent":"sdk"})),
            call(
                "gateway",
                "g",
                json!({"http.user_agent":"lens-signals", "http.route":"/v1/decisions"}),
            ),
            child("gateway", "h", "g"),
            child("gateway", "i", "h"),
        ],
    )
    .await?;
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    let params = list_params(access(true, "", &[]));
    let runs = store.list_runs(&params).await?;
    assert!(runs.iter().all(|run| run.trace_id != "gateway"));
    let mixed = runs.iter().find(|run| run.trace_id == "mixed").unwrap();
    assert_eq!((mixed.span_count, mixed.llm_calls), (1, 1));
    if projected {
        summaries::project(client, &config, 16, &mut None).await?;
    }
    let page = TraceReader::new(usize::MAX)
        .list_traces(
            &store,
            &params.access,
            "",
            true,
            false,
            params.start_ms,
            params.end_ms,
            None,
            50,
        )
        .await?;
    let mut ids: Vec<_> = page.data.iter().map(|r| r.trace_id.as_str()).collect();
    ids.sort_unstable();
    assert_eq!(ids, ["mixed", "ordinary"]);
    let mixed = page
        .data
        .iter()
        .find(|row| row.trace_id == "mixed")
        .unwrap();
    assert_eq!(mixed.llm_calls, 1);
    let reader = TraceReader::new(usize::MAX);
    let trace = reader
        .get_trace(&store, &params.access, "mixed", &mixed.trace_ref)
        .await?
        .unwrap();
    assert_eq!(
        trace
            .spans
            .iter()
            .map(|s| s.span_id.as_str())
            .collect::<Vec<_>>(),
        ["d"]
    );
    assert_eq!(trace.summary.llm_calls, 1);
    assert!(
        reader
            .get_trace(&store, &params.access, "internal", "")
            .await?
            .is_none()
    );
    assert!(
        reader
            .get_trace(&store, &params.access, "gateway", "")
            .await?
            .is_none()
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn a_late_evaluation_marker_excludes_an_existing_summary(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![span("owner", "first")],
    )
    .await?;
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 1);
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    let params = list_params(access(true, "", &[]));
    assert_eq!(store.summary_page(&params).await?.unwrap().data.len(), 1);

    let marker = span("owner", "evaluation")
        .into_iter()
        .chain([
            (
                "Timestamp".into(),
                json!(time::OffsetDateTime::now_utc().unix_timestamp_nanos() as i64),
            ),
            (
                "SpanAttributes".into(),
                json!({"deployment.environment": "lens-eval"}),
            ),
        ])
        .collect();
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![marker],
    )
    .await?;
    assert!(store.summary_page(&params).await?.unwrap().data.is_empty());
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 0);
    Ok(())
}

#[rstest]
#[tokio::test]
async fn summary_pages_hide_runs_without_model_or_tool_calls_before_pagination(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let (start_ms, end_ms) = seed_runs_with_and_without_calls(&fixture).await?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    summaries::project(&fixture.database.client, &config, 16, &mut None).await?;
    let store = ClickHouseTraces::new(
        fixture.database.client.clone(),
        config.storage().reader().clone(),
    );
    let access = access(true, "", &[]);
    let reader = TraceReader::new(usize::MAX);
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
#[case::start_from_spans(false, false, ["newest-start-middle-end", "middle-start-earliest-end", "oldest-start-latest-end"])]
#[case::start_from_summaries(true, false, ["newest-start-middle-end", "middle-start-earliest-end", "oldest-start-latest-end"])]
#[case::last_activity_from_spans(false, true, ["oldest-start-latest-end", "newest-start-middle-end", "middle-start-earliest-end"])]
#[case::last_activity_from_summaries(true, true, ["oldest-start-latest-end", "newest-start-middle-end", "middle-start-earliest-end"])]
#[tokio::test]
async fn cursor_pages_follow_the_requested_sort_within_the_start_window(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] projected: bool,
    #[case] by_last_activity: bool,
    #[case] expected: [&str; 3],
) -> TestResult {
    let fixture = migrated_database?;
    let (start_ms, end_ms) = seed_runs_with_staggered_ends(&fixture).await?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    if projected {
        summaries::project(&fixture.database.client, &config, 16, &mut None).await?;
    }
    let store = ClickHouseTraces::new(
        fixture.database.client.clone(),
        config.storage().reader().clone(),
    );
    let reader = TraceReader::new(usize::MAX);
    let access = access(true, "", &[]);
    let params = ListTracesParams {
        access: access.clone(),
        agent: String::new(),
        include_internal: true,
        by_last_activity,
        start_ms,
        end_ms,
        cursor_ms: 0,
        cursor_trace_id: String::new(),
        limit: 1,
    };
    assert_eq!(store.summary_page(&params).await?.is_some(), projected);
    let list = |cursor: Option<String>| {
        let (reader, store, access) = (&reader, &store, &access);
        async move {
            reader
                .list_traces(
                    store,
                    access,
                    "",
                    true,
                    by_last_activity,
                    start_ms,
                    end_ms,
                    cursor.as_deref(),
                    1,
                )
                .await
        }
    };
    let first = list(None).await?;
    let second = list(first.next_cursor.clone()).await?;
    let third = list(second.next_cursor.clone()).await?;
    let rest = list(third.next_cursor.clone()).await?;
    assert_eq!(
        [&first, &second, &third].map(|page| page.data[0].trace_id.as_str()),
        expected
    );
    assert!(rest.data.is_empty());
    let latest_end = [&first, &second, &third]
        .into_iter()
        .find(|page| page.data[0].trace_id == "oldest-start-latest-end")
        .ok_or("missing run")?;
    assert_eq!(
        latest_end.data[0].last_activity_time,
        litellm_traces::iso_time(start_ms + 9_000)
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn summary_pages_filter_agents_before_pagination(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let (start_ms, end_ms) = seed_interleaved_agent_runs(&fixture).await?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    summaries::project(&fixture.database.client, &config, 16, &mut None).await?;
    let store = ClickHouseTraces::new(
        fixture.database.client.clone(),
        config.storage().reader().clone(),
    );
    let reader = TraceReader::new(usize::MAX);
    let access = access(true, "", &[]);
    let params = ListTracesParams {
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
    assert!(store.summary_page(&params).await?.is_some());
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
async fn oversized_summary_does_not_block_projection_of_other_traces(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let oversized = span("owner", "first")
        .into_iter()
        .chain([("InputPreview".into(), json!("x".repeat(2 * 1024 * 1024)))])
        .collect();
    let smaller = span("owner", "second")
        .into_iter()
        .chain([
            ("TraceId".into(), json!("smaller-trace")),
            ("Timestamp".into(), json!(1_789_999_999_000_000_000_i64)),
        ])
        .collect();
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![oversized, smaller],
    )
    .await?;
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    let scope = access(true, "", &[]);
    let rows = store.list_runs(&list_params(scope.clone())).await?;

    assert_eq!(summaries::project(client, &config, 1, &mut None).await?, 1);
    assert!(store.summaries(&scope, &rows).await?.is_empty());
    assert_eq!(summaries::project(client, &config, 1, &mut None).await?, 1);
    let saved = store.summaries(&scope, &rows).await?;
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].trace_id, "smaller-trace");
    assert_eq!(saved[0].span_count, 1);
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 0);
    Ok(())
}

#[rstest]
#[case::cooling_down(0, 0)]
#[case::retry_due(120_000, 1)]
#[tokio::test]
async fn deferred_projections_retry_only_after_the_cooldown(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] age_ms: u64,
    #[case] expected: usize,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![span("owner", "first")],
    )
    .await?;
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    let scope = access(true, "", &[]);
    let rows = store.list_runs(&list_params(scope.clone())).await?;
    let computed_at =
        (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as u64 - age_ms;
    let marker = json!({
        "TeamId": "team", "ApiKeyHash": "key", "TraceId": "shared-trace",
        "TraceRef": rows[0].trace_ref, "ScopeUserId": "", "SourceSpanCount": 0,
        "StartTs": "2026-09-21 14:13:20.000", "ComputedAt": computed_at,
        "ResolutionVersion": 0, "SpendKeys": [], "Summary": ""
    });
    client
        .post(config.storage().writer().url().clone())
        .body(format!(
            "INSERT INTO {DATABASE}.lens_trace_summaries FORMAT JSONEachRow\n{marker}"
        ))
        .send()
        .await?
        .error_for_status()?;

    assert_eq!(
        summaries::project(client, &config, 16, &mut None).await?,
        expected
    );
    assert_eq!(store.summaries(&scope, &rows).await?.len(), expected);
    Ok(())
}

#[rstest]
#[case::administrator(access(true, "", &[]))]
#[case::team(access(false, "", &["team"]))]
#[case::owner(access(false, "owner", &[]))]
#[case::other_user(access(false, "other", &[]))]
#[tokio::test]
async fn summaries_preserve_user_visibility_within_a_shared_trace(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] scope: ReadAccessParams,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![span("owner", "first")],
    )
    .await?;
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![span("other", "second")],
    )
    .await?;
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::SpendLogs,
        vec![cost("other")],
    )
    .await?;
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    let before = TraceReader::new(usize::MAX)
        .list_traces(
            &store,
            &scope,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?;
    assert_eq!(before.data.len(), 1);

    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 1);
    let rows = store.list_runs(&list_params(scope.clone())).await?;
    assert_eq!(store.summaries(&scope, &rows).await?, before.data);
    assert_eq!(
        store.summary_page(&list_params(scope)).await?.unwrap().data,
        before.data
    );
    Ok(())
}

#[rstest]
#[case::alias("response_id", "different-response")]
#[case::owner("user", "other")]
#[tokio::test]
async fn cost_corrections_invalidate_previous_aliases_and_owners(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] field: &str,
    #[case] replacement: &str,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let scope = access(false, "owner", &[]);
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![span("owner", "first")],
    )
    .await?;
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::SpendLogs,
        vec![cost("owner")],
    )
    .await?;
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 1);
    let rows = store.list_runs(&list_params(scope.clone())).await?;
    assert_eq!(store.summaries(&scope, &rows).await?[0].spend, Some(0.25));
    let corrected = cost("owner")
        .into_iter()
        .chain([
            (field.into(), json!(replacement)),
            ("end_time".into(), json!(1_790_000_000_002_i64)),
        ])
        .collect();
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::SpendLogs,
        vec![corrected],
    )
    .await?;
    assert!(store.summaries(&scope, &rows).await?.is_empty());
    assert!(
        store
            .summary_page(&list_params(scope.clone()))
            .await?
            .is_none()
    );
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 1);
    let updated = store.summaries(&scope, &rows).await?;
    assert_eq!(updated.len(), 1);
    assert_eq!(updated[0].spend, None);
    assert_eq!(updated[0].priced_calls, 0);
    Ok(())
}

#[rstest]
#[tokio::test]
async fn late_spans_and_costs_refresh_persisted_totals(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let scope = access(true, "", &[]);
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![span("owner", "first")],
    )
    .await?;
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 1);
    let rows = store.list_runs(&list_params(scope.clone())).await?;
    assert_eq!(store.summaries(&scope, &rows).await?[0].spend, None);
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 0);

    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::SpendLogs,
        vec![cost("owner")],
    )
    .await?;
    assert!(store.summaries(&scope, &rows).await?.is_empty());
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 1);
    let priced = store.summaries(&scope, &rows).await?;
    assert_eq!(priced[0].spend, Some(0.25));
    assert_eq!(priced[0].priced_calls, 1);

    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![span("owner", "late")],
    )
    .await?;
    let rows = store.list_runs(&list_params(scope.clone())).await?;
    assert!(store.summaries(&scope, &rows).await?.is_empty());
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 1);
    let updated = store.summaries(&scope, &rows).await?;
    assert_eq!(updated[0].span_count, 2);
    assert_eq!(updated[0].spend, Some(0.25));
    assert_eq!(updated[0].llm_calls, 2);
    assert_eq!(summaries::project(client, &config, 16, &mut None).await?, 0);
    Ok(())
}

#[rstest]
#[case::administrator(true, "")]
#[case::team_a(false, "team-a")]
#[case::team_b(false, "team-b")]
#[case::unauthorized(false, "team-none")]
#[tokio::test]
async fn persistent_summaries_match_resolved_lists_after_a_reader_restart(
    #[future(awt)] seeded_database: TestResult<SeededDatabase>,
    #[case] all_teams: bool,
    #[case] team_id: &str,
    #[values(1, 50)] limit: u32,
) -> TestResult {
    let fixture = seeded_database?;
    let config = Config::new(DATABASE.to_owned(), &fixture.database.url, 7)?;
    let access = ReadAccessParams {
        all_teams,
        user_id: String::new(),
        team_ids: vec![team_id.to_owned()],
    };
    let store = ClickHouseTraces::new(
        fixture.database.client.clone(),
        Connection::reader(&fixture.database.url, DATABASE)?,
    );
    let before = TraceReader::new(usize::MAX)
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            limit,
        )
        .await?;
    let before_next = if let Some(cursor) = before.next_cursor.as_deref() {
        Some(
            TraceReader::new(usize::MAX)
                .list_traces(
                    &store,
                    &access,
                    "",
                    true,
                    false,
                    0,
                    2_000_000_000_000,
                    Some(cursor),
                    limit,
                )
                .await?,
        )
    } else {
        None
    };

    assert!(summaries::project(&fixture.database.client, &config, 16, &mut None).await? > 0);

    let rows = store
        .list_runs(&ListTracesParams {
            access: access.clone(),
            agent: String::new(),
            include_internal: true,
            by_last_activity: false,
            start_ms: 0,
            end_ms: 2_000_000_000_000,
            cursor_ms: 0,
            cursor_trace_id: String::new(),
            limit,
        })
        .await?;
    let persisted = store.summaries(&access, &rows).await?;
    assert_eq!(persisted.len(), before.data.len());
    let params = ListTracesParams {
        limit,
        ..list_params(access.clone())
    };
    assert_eq!(
        store.summary_page(&params).await?.unwrap().data,
        before.data
    );
    assert_eq!(
        summaries::project(&fixture.database.client, &config, 16, &mut None).await?,
        0
    );

    let after = TraceReader::new(usize::MAX)
        .list_traces(
            &store,
            &access,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            limit,
        )
        .await?;
    assert_eq!(after, before);
    if let Some(cursor) = after.next_cursor.as_deref() {
        let after_next = TraceReader::new(usize::MAX)
            .list_traces(
                &store,
                &access,
                "",
                true,
                false,
                0,
                2_000_000_000_000,
                Some(cursor),
                limit,
            )
            .await?;
        assert_eq!(Some(after_next), before_next);
    }
    Ok(())
}

#[rstest]
#[tokio::test]
async fn projection_advances_past_fresh_pages_and_revisits_late_updates(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    litellm_storage_clickhouse::execute_statement(client, config.storage().writer(),
        "INSERT INTO trace_test.agent_traces_by_key (TeamId, ApiKeyHash, TraceId, StartTs, EndTs, SpanCount)
         SELECT 'team', 'key', leftPad(toString(number), 4, '0'), now64(9), now64(9), 1 FROM numbers(256)",
        std::time::Duration::from_secs(10)).await?;
    litellm_storage_clickhouse::execute_statement(client, config.storage().writer(),
        "INSERT INTO trace_test.lens_trace_summaries (TeamId, ApiKeyHash, TraceId, TraceRef, ScopeUserId, SourceSpanCount, StartTs, ComputedAt, ResolutionVersion, SpendKeys, Summary)
         SELECT TeamId, ApiKeyHash, TraceId, hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))), '', 1, now64(3), 1, 7, [], '{}' FROM trace_test.agent_traces_by_key",
        std::time::Duration::from_secs(10)).await?;
    let last = span("owner", "last")
        .into_iter()
        .chain([("TraceId".into(), json!("zz-last"))])
        .collect();
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![last],
    )
    .await?;
    let mut cursor = None;
    assert_eq!(
        summaries::project(client, &config, 16, &mut cursor).await?,
        0
    );
    assert!(cursor.is_some());
    assert_eq!(
        summaries::project(client, &config, 16, &mut cursor).await?,
        1
    );
    assert!(cursor.is_none());
    let updated = span("owner", "new")
        .into_iter()
        .chain([("TraceId".into(), json!("0000"))])
        .collect();
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![updated],
    )
    .await?;
    assert_eq!(
        summaries::project(client, &config, 16, &mut cursor).await?,
        1
    );
    assert_eq!(
        summaries::project(client, &config, 16, &mut cursor).await?,
        0
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn projection_keeps_unprocessed_candidates_when_a_page_exceeds_the_write_batch(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let spans = (0..17)
        .map(|index| {
            span("owner", &format!("span-{index}"))
                .into_iter()
                .chain([("TraceId".into(), json!(format!("trace-{index:02}")))])
                .collect()
        })
        .collect();
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        spans,
    )
    .await?;
    let mut cursor = None;
    assert_eq!(
        summaries::project(client, &config, 16, &mut cursor).await?,
        16
    );
    assert!(cursor.is_some());
    assert_eq!(
        summaries::project(client, &config, 16, &mut cursor).await?,
        1
    );
    assert!(cursor.is_none());
    assert_eq!(
        summaries::project(client, &config, 16, &mut cursor).await?,
        0
    );
    Ok(())
}

fn call(
    trace: &str,
    id: &str,
    response: &str,
    keys: &[&str],
    evidence: &str,
) -> BTreeMap<String, Value> {
    span("owner", id)
        .into_iter()
        .chain([
            ("TraceId".into(), json!(trace)),
            ("LiteLLMRequestId".into(), json!(response)),
            ("CallKeys".into(), json!(keys)),
            ("CallEvidence".into(), json!(evidence)),
        ])
        .collect()
}

#[rstest]
#[case::every_call_recorded_by_the_agent(&["response-1", "response-2"], "complete", &["agent"])]
#[case::a_call_the_agent_did_not_record(&["response-1"], "complete", &["agent", "gateway"])]
#[case::agent_spans_that_cannot_take_the_cost(
    &["response-1", "response-2"],
    "partial",
    &["agent", "gateway"]
)]
#[case::no_agent_spans(&[], "complete", &["gateway"])]
#[tokio::test]
async fn a_gateway_trace_is_listed_only_for_calls_no_agent_trace_recorded(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] agent_responses: &[&str],
    #[case] agent_evidence: &str,
    #[case] listed: &[&str],
) -> TestResult {
    let fixture = migrated_database?;
    let client = &fixture.database.client;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let gateway = ["response-1", "response-2"].map(|response| {
        let request = format!("litellm_request:request-{response}");
        let provider = format!("provider_response:{response}");
        call(
            "gateway",
            &format!("gateway-{response}"),
            response,
            &[&request, &provider],
            "complete",
        )
    });
    let agent = agent_responses.iter().map(|response| {
        let provider = format!("provider_response:{response}");
        call(
            "agent",
            &format!("agent-{response}"),
            response,
            &[&provider],
            agent_evidence,
        )
    });
    insert_rows(
        client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        gateway.into_iter().chain(agent).collect(),
    )
    .await?;
    let store = ClickHouseTraces::new(client.clone(), config.storage().reader().clone());
    let scope = access(true, "", &[]);
    let mut resolved: Vec<_> = TraceReader::new(usize::MAX)
        .list_traces(
            &store,
            &scope,
            "",
            true,
            false,
            0,
            2_000_000_000_000,
            None,
            50,
        )
        .await?
        .data
        .into_iter()
        .map(|trace| trace.trace_id)
        .collect();
    resolved.sort();
    assert_eq!(resolved, listed);

    summaries::project(client, &config, 16, &mut None).await?;
    let mut persisted: Vec<_> = store
        .summary_page(&list_params(scope))
        .await?
        .unwrap()
        .data
        .into_iter()
        .map(|trace| trace.trace_id)
        .collect();
    persisted.sort();
    assert_eq!(persisted, listed);
    Ok(())
}
