use litellm_storage_clickhouse::fetch;
use litellm_traces_clickhouse::{
    Config, InsertTable, insert_rows,
    query::lens::{
        ExecutionSource, LensAccessParams, LensFindingSource, LensFindingSourceParams, LensSample,
        LensSampleParams, PromptPickup, PromptPickupParams,
    },
};
use rstest::{fixture, rstest};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[path = "queries/support.rs"]
mod fixtures;
mod support;
use fixtures::{DATABASE, SeededDatabase, migrated_database};
use support::TestResult;

#[rstest]
#[tokio::test]
async fn prompt_pickup_accepts_teamless_legacy_spans_but_excludes_other_teams(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult<()> {
    let fixture = migrated_database?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?;
    let offset = i64::try_from(at.as_nanos())? - 1_790_000_000_000_000_000_i64;
    let id = "agent-config/cGF5bWVudHMtdGVhbQ/Y2FyZC1kZWxpdmVyeQ";
    let span = |version: &str, team: &str, config_id: &str| {
        row(
            version,
            version,
            "",
            offset,
            json!({}),
            json!({"lens.config.id": config_id, "lens.config.version": version}),
            (team, "key"),
        )
    };
    insert_rows(
        &fixture.database.client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![
            span("1", "payments-team", id),
            span("2", "", id),
            span("3", "other-team", id),
            span("4", "", "another-config"),
        ],
    )
    .await?;
    let observed = fetch::<PromptPickup>(
        &fixture.database.client,
        config.storage().reader(),
        &PromptPickupParams {
            config_id: id.into(),
            team: "payments-team".into(),
        },
    )
    .await?;
    let mut versions: Vec<_> = observed.into_iter().map(|row| row.version).collect();
    versions.sort_unstable();
    assert_eq!(versions, [1, 2]);
    Ok(())
}

fn row(
    trace: &str,
    span: &str,
    parent: &str,
    time: i64,
    resource: Value,
    attributes: Value,
    tenant: (&str, &str),
) -> BTreeMap<String, Value> {
    BTreeMap::from([
        (
            "Timestamp".into(),
            json!(1_790_000_000_000_000_000_i64 + time),
        ),
        ("TraceId".into(), json!(trace)),
        ("SpanId".into(), json!(span)),
        ("ParentSpanId".into(), json!(parent)),
        ("SpanName".into(), json!("agent")),
        ("ObservationType".into(), json!("agent")),
        ("AgentName".into(), json!("assistant")),
        ("TeamId".into(), json!(tenant.0)),
        ("ApiKeyHash".into(), json!(tenant.1)),
        ("Duration".into(), json!(1_000_000)),
        ("ResourceAttributes".into(), resource),
        ("SpanAttributes".into(), attributes),
    ])
}

#[fixture]
async fn profiled_database(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult<SeededDatabase> {
    let fixture = migrated_database?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    insert_rows(
        &fixture.database.client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![
            row(
                "coding",
                "root",
                "",
                10,
                json!({"task_category":"Workflows","scenario":"Research"}),
                json!({"task_category":" Coding "}),
                ("team", "key"),
            ),
            row(
                "coding",
                "child",
                "root",
                0,
                json!({}),
                json!({"task_category":"Workflows"}),
                ("team", "key"),
            ),
            row(
                "workflows",
                "root",
                "",
                20,
                json!({"scenario":" Workflows "}),
                json!({}),
                ("team", "key"),
            ),
            row(
                "workflows",
                "child",
                "root",
                0,
                json!({}),
                json!({"task_category":"Coding"}),
                ("team", "key"),
            ),
            row(
                "earliest",
                "root",
                "",
                0,
                json!({"task_category":" ","scenario":""}),
                json!({}),
                ("team", "key"),
            ),
            row(
                "earliest",
                "first-child",
                "root",
                1,
                json!({"scenario":"Coding"}),
                json!({}),
                ("team", "key"),
            ),
            row(
                "earliest",
                "second-child",
                "root",
                2,
                json!({}),
                json!({"task_category":"Workflows"}),
                ("team", "key"),
            ),
            row(
                "resource-priority",
                "root",
                "",
                0,
                json!({"task_category":"Coding"}),
                json!({"scenario":"Workflows"}),
                ("team", "key"),
            ),
            row(
                "unclassified",
                "root",
                "",
                0,
                json!({"scenario":" "}),
                json!({}),
                ("team", "key"),
            ),
            row(
                "named-unclassified",
                "root",
                "",
                0,
                json!({}),
                json!({"task_category":"unclassified"}),
                ("team", "key"),
            ),
            row(
                "coding",
                "foreign-root",
                "",
                0,
                json!({}),
                json!({"task_category":"Workflows"}),
                ("foreign", "key"),
            ),
            row(
                "coding",
                "other-key-root",
                "",
                0,
                json!({}),
                json!({"task_category":"Workflows"}),
                ("team", "other-key"),
            ),
        ],
    )
    .await?;
    Ok(fixture)
}

fn access() -> LensAccessParams {
    LensAccessParams {
        all_teams: false,
        team: "team".into(),
        key_hash: "key".into(),
    }
}
fn parameters(profile: &str, preview: u8) -> LensSampleParams {
    LensSampleParams {
        exclude_internal: 0,
        taxonomy: Default::default(),
        profile: profile.into(),
        access: access(),
        source: ExecutionSource::Traces,
        start: 1_789_999_000_000,
        end: 2_000_000_000_000,
        agent_name: "assistant".into(),
        service: String::new(),
        filter_keys: Vec::new(),
        filter_values: Vec::new(),
        selected_team: String::new(),
        execution_ids: Vec::new(),
        sample_cap: 0,
        sample_percent: 100.0,
        preview,
        after: String::new(),
        limit: 100,
        offset: 0,
    }
}

#[rstest]
#[case::all("",vec!["coding","earliest","named-unclassified","resource-priority","unclassified","workflows"])]
#[case::coding("Coding",vec!["coding","earliest","resource-priority"])]
#[case::workflows("Workflows",vec!["workflows"])]
#[case::not_configured("Not configured",vec!["unclassified"])]
#[case::unclassified_includes_unconfigured_runs("Unclassified",vec!["unclassified"])]
#[case::unknown("Not recorded",vec![])]
#[case::recorded_id("recorded:Coding",vec!["coding","earliest","resource-priority"])]
#[case::not_configured_id("unconfigured",vec!["unclassified"])]
#[case::unclassified_id_includes_unconfigured_runs("unclassified",vec!["unclassified"])]
#[case::recorded_category_named_like_an_id("recorded:unclassified",vec!["named-unclassified"])]
#[tokio::test]
async fn preview_and_actual_sampling_use_profile_precedence_and_tenant_identity(
    #[future(awt)] profiled_database: TestResult<SeededDatabase>,
    #[case] profile: &str,
    #[case] expected: Vec<&str>,
    #[values(0, 1)] preview: u8,
) -> TestResult {
    let fixture = profiled_database?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let rows = fetch::<LensSample>(
        &fixture.database.client,
        config.storage().reader(),
        &parameters(profile, preview),
    )
    .await?;
    let actual: std::collections::BTreeSet<_> =
        rows.iter().map(|row| row.trace_id.as_str()).collect();
    let expected: std::collections::BTreeSet<_> = expected.into_iter().collect();
    assert_eq!(rows.len(), expected.len());
    assert_eq!(actual, expected);
    Ok(())
}

#[rstest]
#[case::matches("Coding", true)]
#[case::different("Workflows", false)]
#[case::unknown("Not recorded", false)]
#[case::recorded_id("recorded:Coding", true)]
#[case::other_id("recorded:Workflows", false)]
#[tokio::test]
async fn imported_finding_sources_must_belong_to_the_selected_profile(
    #[future(awt)] profiled_database: TestResult<SeededDatabase>,
    #[case] profile: &str,
    #[case] expected: bool,
) -> TestResult {
    let fixture = profiled_database?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let rows = fetch::<LensSample>(
        &fixture.database.client,
        config.storage().reader(),
        &parameters("Coding", 1),
    )
    .await?;
    let coding = rows.iter().find(|row| row.trace_id == "coding").unwrap();
    let found = fetch::<LensFindingSource>(
        &fixture.database.client,
        config.storage().reader(),
        &LensFindingSourceParams {
            taxonomy: Default::default(),
            profile: profile.into(),
            access: access(),
            trace_id: "coding".into(),
            trace_ref: coding.trace_ref.clone(),
            agent_name: "assistant".into(),
            selected_team: String::new(),
            service: String::new(),
            filter_keys: Vec::new(),
            filter_values: Vec::new(),
        },
    )
    .await?;
    assert_eq!(!found.is_empty(), expected);
    Ok(())
}

#[rstest]
#[case::not_configured("Not configured", true)]
#[case::not_configured_id("unconfigured", true)]
#[case::unclassified_label("Unclassified", true)]
#[case::unclassified_id("unclassified", true)]
#[case::recorded("Coding", false)]
#[tokio::test]
async fn unconfigured_finding_sources_also_match_the_unclassified_profile(
    #[future(awt)] profiled_database: TestResult<SeededDatabase>,
    #[case] profile: &str,
    #[case] expected: bool,
) -> TestResult {
    let fixture = profiled_database?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let rows = fetch::<LensSample>(
        &fixture.database.client,
        config.storage().reader(),
        &parameters("Not configured", 1),
    )
    .await?;
    let run = rows
        .iter()
        .find(|row| row.trace_id == "unclassified")
        .unwrap();
    let found = fetch::<LensFindingSource>(
        &fixture.database.client,
        config.storage().reader(),
        &LensFindingSourceParams {
            taxonomy: Default::default(),
            profile: profile.into(),
            access: access(),
            trace_id: "unclassified".into(),
            trace_ref: run.trace_ref.clone(),
            agent_name: "assistant".into(),
            selected_team: String::new(),
            service: String::new(),
            filter_keys: Vec::new(),
            filter_values: Vec::new(),
        },
    )
    .await?;
    assert_eq!(!found.is_empty(), expected);
    Ok(())
}
