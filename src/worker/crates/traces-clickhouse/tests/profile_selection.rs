use litellm_storage_clickhouse::fetch;
use litellm_traces_clickhouse::{
    Config, InsertTable, insert_rows,
    profiles::{
        AssignmentOutcome, BucketingCandidate, BucketingParams, MappedRuns, TaskAssignment,
        assignment_start, bucketing_candidates, discovery_eligible, discovery_samples,
        mapping_candidates, record_assignment,
    },
    query::profiles::{ProfileRuns, ProfileRunsParams},
};
use rstest::{fixture, rstest};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[path = "queries/support.rs"]
mod fixtures;
mod support;
use fixtures::{DATABASE, SeededDatabase, migrated_database};
use support::TestResult;

const MINUTE_MS: i64 = 60_000;
const DAY_MS: i64 = 24 * 60 * MINUTE_MS;

/// Assignments expire with the run's start, so fixture runs must stay inside the 7-day retention
/// whenever the suite runs.
static START_MS: std::sync::LazyLock<i64> = std::sync::LazyLock::new(|| {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64;
    now / MINUTE_MS * MINUTE_MS - 6 * 60 * MINUTE_MS
});

fn span(
    trace: &str,
    minute: i64,
    input: &str,
    attributes: Value,
    tenant: (&str, &str),
    agent: &str,
) -> BTreeMap<String, Value> {
    BTreeMap::from([
        (
            "Timestamp".into(),
            json!((*START_MS + minute * MINUTE_MS) * 1_000_000),
        ),
        ("TraceId".into(), json!(trace)),
        ("SpanId".into(), json!(format!("{trace}-root"))),
        ("ParentSpanId".into(), json!("")),
        ("SpanName".into(), json!("agent")),
        ("ObservationType".into(), json!("agent")),
        ("AgentName".into(), json!(agent)),
        ("TeamId".into(), json!(tenant.0)),
        ("ApiKeyHash".into(), json!(tenant.1)),
        ("Duration".into(), json!(1_000_000)),
        ("Input".into(), json!(input)),
        ("ResourceAttributes".into(), json!({})),
        ("SpanAttributes".into(), attributes),
    ])
}

#[fixture]
async fn runs(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
) -> TestResult<SeededDatabase> {
    let fixture = migrated_database?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let team = ("team", "key");
    insert_rows(
        &fixture.database.client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![
            span(
                "first",
                0,
                "Fix the login bug",
                json!({}),
                team,
                "assistant",
            ),
            span(
                "second",
                10,
                "Write release notes",
                json!({}),
                team,
                "assistant",
            ),
            span(
                "third",
                20,
                "Summarize this PR",
                json!({}),
                team,
                "assistant",
            ),
            span(
                "first",
                30,
                "Same trace id, other team",
                json!({}),
                ("other", "key"),
                "assistant",
            ),
            span(
                "recorded",
                5,
                "Billing question",
                json!({"task_category": "Billing"}),
                team,
                "assistant",
            ),
            span("silent", 15, "", json!({}), team, "assistant"),
            span(
                "elsewhere",
                25,
                "Not this agent",
                json!({}),
                team,
                "planner",
            ),
            span(
                "expiring",
                -(7 * 24 * 60) + 5 * 60 + 30,
                "Older than the retention allows",
                json!({}),
                team,
                "assistant",
            ),
        ],
    )
    .await?;
    Ok(fixture)
}

fn whole_hour() -> (i64, i64) {
    (*START_MS, *START_MS + 60 * MINUTE_MS)
}

fn traces(rows: &[litellm_traces_clickhouse::profiles::BucketingCandidate]) -> Vec<String> {
    rows.iter()
        .map(|row| format!("{}/{}", row.team_id, row.trace_id))
        .collect()
}

#[rstest]
#[case::capped(2, vec!["other/first", "team/third"])]
#[case::everything(500, vec!["other/first", "team/third", "team/second", "team/first"])]
#[tokio::test]
async fn the_preview_count_and_the_discovery_sample_select_the_same_runs(
    #[future(awt)] runs: TestResult<SeededDatabase>,
    #[case] limit: u32,
    #[case] expected: Vec<&str>,
) -> TestResult {
    let fixture = runs?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let params = BucketingParams::windows("assistant", &[whole_hour()], limit);

    let eligible = discovery_eligible(&fixture.database.client, &config, &params).await?;
    let sample = discovery_samples(&fixture.database.client, &config, &params).await?;

    assert_eq!(eligible, 4);
    assert_eq!(traces(&sample), expected);
    Ok(())
}

#[rstest]
#[tokio::test]
async fn windows_select_runs_by_when_they_started(
    #[future(awt)] runs: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = runs?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let windows = [
        (*START_MS, *START_MS + 5 * MINUTE_MS),
        (*START_MS + 15 * MINUTE_MS, *START_MS + 25 * MINUTE_MS),
    ];

    let sample = discovery_samples(
        &fixture.database.client,
        &config,
        &BucketingParams::windows("assistant", &windows, 500),
    )
    .await?;

    assert_eq!(traces(&sample), vec!["team/third", "team/first"]);
    Ok(())
}

#[rstest]
#[tokio::test]
async fn classification_skips_runs_its_version_settled_while_rediscovery_still_samples_them(
    #[future(awt)] runs: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = runs?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let classify = |version: u32| BucketingParams {
        taxonomy_id: "tax".into(),
        taxonomy_version: version,
        require_input: 0,
        max_attempts: 3,
        ..BucketingParams::windows("assistant", &[whole_hour()], 20)
    };
    let before = bucketing_candidates(&fixture.database.client, &config, &classify(1)).await?;
    let third = before
        .iter()
        .find(|row| row.trace_id == "third")
        .expect("third run")
        .clone();
    record_assignment(
        &fixture.database.client,
        &config,
        &TaskAssignment {
            candidate: &third,
            agent: "assistant",
            taxonomy_id: "tax",
            taxonomy_version: 1,
            task_id: "notes",
            outcome: AssignmentOutcome::Assigned,
        }
        .record(third.start_ms, 1),
    )
    .await?;

    let settled = bucketing_candidates(&fixture.database.client, &config, &classify(1)).await?;
    let next_version =
        bucketing_candidates(&fixture.database.client, &config, &classify(2)).await?;
    let rediscovery = discovery_eligible(
        &fixture.database.client,
        &config,
        &BucketingParams::windows("assistant", &[whole_hour()], 500),
    )
    .await?;
    let retained = fetch::<ProfileRuns>(
        &fixture.database.client,
        config.storage().reader(),
        &ProfileRunsParams {
            all_teams: true,
            user_id: String::new(),
            team_ids: Vec::new(),
            agent: "assistant".into(),
            start_ms: whole_hour().0,
            end_ms: whole_hour().1,
            taxonomy_id: "tax".into(),
            taxonomy_version: 2,
            window_starts: vec![whole_hour().0],
            window_ends: vec![whole_hour().1],
            limit: 100,
        },
    )
    .await?;
    let waiting = retained
        .iter()
        .find(|row| row.team_id == "team" && row.trace_id == "third")
        .expect("assigned run");
    assert_eq!(waiting.profile_id, "task:notes");
    assert!(waiting.classification_pending);

    assert_eq!(
        traces(&before),
        vec![
            "team/first",
            "team/second",
            "team/silent",
            "team/third",
            "other/first"
        ]
    );
    assert_eq!(
        traces(&settled),
        vec!["team/first", "team/second", "team/silent", "other/first"]
    );
    assert_eq!(traces(&next_version), traces(&before));
    assert_eq!(rediscovery, 4);
    let missing_points = mapping_candidates(
        &fixture.database.client,
        &config,
        &BucketingParams::windows("assistant", &[whole_hour()], 20),
        MappedRuns {
            team_ids: vec!["other".into(), "team".into()],
            api_key_hashes: vec!["key".into(), "different-key".into()],
            trace_ids: vec!["first".into(), "third".into()],
        },
        3,
    )
    .await?;
    assert_eq!(traces(&missing_points), vec!["team/third", "team/second"]);
    Ok(())
}

#[rstest]
#[tokio::test]
async fn only_unassigned_runs_inside_a_window_are_pending(
    #[future(awt)] runs: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = runs?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let rows = fetch::<ProfileRuns>(
        &fixture.database.client,
        config.storage().reader(),
        &ProfileRunsParams {
            all_teams: true,
            user_id: String::new(),
            team_ids: Vec::new(),
            agent: "assistant".into(),
            start_ms: *START_MS,
            end_ms: *START_MS + 60 * MINUTE_MS,
            taxonomy_id: "tax".into(),
            taxonomy_version: 1,
            window_starts: vec![*START_MS + 15 * MINUTE_MS],
            window_ends: vec![i64::MAX],
            limit: 100,
        },
    )
    .await?;
    let profile = |team: &str, trace: &str| {
        rows.iter()
            .find(|row| row.team_id == team && row.trace_id == trace)
            .map(|row| row.profile_id.clone())
    };

    assert_eq!(profile("team", "third").as_deref(), Some("pending"));
    assert_eq!(profile("other", "first").as_deref(), Some("pending"));
    assert_eq!(profile("team", "second").as_deref(), Some("unclassified"));
    assert_eq!(
        profile("team", "recorded").as_deref(),
        Some("recorded:Billing")
    );
    Ok(())
}

#[rstest]
#[tokio::test]
async fn runs_past_retention_are_never_sampled_or_classified(
    #[future(awt)] runs: TestResult<SeededDatabase>,
) -> TestResult {
    let fixture = runs?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 7)?;
    let since_last_week = [(*START_MS - 8 * DAY_MS, *START_MS + 60 * MINUTE_MS)];
    let discovery = BucketingParams::windows("assistant", &since_last_week, 500);
    let classify = BucketingParams {
        taxonomy_id: "tax".into(),
        taxonomy_version: 1,
        require_input: 0,
        max_attempts: 3,
        ..BucketingParams::windows("assistant", &since_last_week, 20)
    };

    let stored = fetch::<ProfileRuns>(
        &fixture.database.client,
        config.storage().reader(),
        &ProfileRunsParams {
            all_teams: true,
            user_id: String::new(),
            team_ids: Vec::new(),
            agent: "assistant".into(),
            start_ms: since_last_week[0].0,
            end_ms: since_last_week[0].1,
            taxonomy_id: String::new(),
            taxonomy_version: 0,
            window_starts: Vec::new(),
            window_ends: Vec::new(),
            limit: 100,
        },
    )
    .await?;
    let eligible = discovery_eligible(&fixture.database.client, &config, &discovery).await?;
    let sample = discovery_samples(&fixture.database.client, &config, &discovery).await?;
    let candidates = bucketing_candidates(&fixture.database.client, &config, &classify).await?;

    assert!(stored.iter().any(|row| row.trace_id == "expiring"));
    assert_eq!(eligible, 4);
    assert!(!traces(&sample).contains(&"team/expiring".to_owned()));
    assert!(!traces(&candidates).contains(&"team/expiring".to_owned()));
    Ok(())
}

const FIRST_START_MS: i64 = 1_769_990_400_000;
const LATE_SPAN_MS: i64 = 1_769_731_200_000;

async fn execute(fixture: &SeededDatabase, sql: String) -> TestResult<String> {
    Ok(fixture
        .database
        .client
        .post(&fixture.database.url)
        .query(&[("date_time_input_format", "best_effort")])
        .body(sql)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?)
}

fn spanning(
    trace: &str,
    timestamp_ms: i64,
    span_id: &str,
    parent: &str,
) -> BTreeMap<String, Value> {
    let mut row = span(
        trace,
        0,
        "Plan the release",
        json!({}),
        ("team", "key"),
        "assistant",
    );
    row.insert("Timestamp".into(), json!(timestamp_ms * 1_000_000));
    row.insert("SpanId".into(), json!(span_id));
    row.insert("ParentSpanId".into(), json!(parent));
    row
}

fn reclassify(version: u32) -> BucketingParams {
    BucketingParams {
        taxonomy_id: "tax".into(),
        taxonomy_version: version,
        require_input: 0,
        max_attempts: 3,
        ..BucketingParams::windows(
            "assistant",
            &[(LATE_SPAN_MS - 15 * DAY_MS, FIRST_START_MS + 15 * DAY_MS)],
            20,
        )
    }
}

async fn assign(
    fixture: &SeededDatabase,
    config: &Config,
    version: u32,
    task_id: &str,
) -> TestResult<(BucketingCandidate, Option<i64>)> {
    let client = &fixture.database.client;
    let candidate = bucketing_candidates(client, config, &reclassify(version))
        .await?
        .into_iter()
        .find(|row| row.trace_id == "boundary")
        .expect("boundary run is a candidate");
    let stored = assignment_start(client, config, &candidate).await?;
    let assignment = TaskAssignment {
        candidate: &candidate,
        agent: "assistant",
        taxonomy_id: "tax",
        taxonomy_version: version,
        task_id,
        outcome: AssignmentOutcome::Assigned,
    };
    let computed_at = (FIRST_START_MS + i64::from(version) * DAY_MS).unsigned_abs();
    let start_ms = stored.unwrap_or(candidate.start_ms);
    let record = assignment.record(start_ms, computed_at);
    record_assignment(client, config, &record).await?;
    Ok((candidate, stored))
}

async fn resolved(fixture: &SeededDatabase, config: &Config, version: u32) -> TestResult<String> {
    let rows = fetch::<ProfileRuns>(
        &fixture.database.client,
        config.storage().reader(),
        &ProfileRunsParams {
            all_teams: true,
            user_id: String::new(),
            team_ids: Vec::new(),
            agent: "assistant".into(),
            start_ms: LATE_SPAN_MS - DAY_MS,
            end_ms: FIRST_START_MS + DAY_MS,
            taxonomy_id: "tax".into(),
            taxonomy_version: version,
            window_starts: vec![LATE_SPAN_MS - DAY_MS],
            window_ends: vec![i64::MAX],
            limit: 10,
        },
    )
    .await?;
    Ok(rows
        .into_iter()
        .find(|row| row.trace_id == "boundary")
        .map(|row| row.profile_id)
        .unwrap_or_default())
}

#[rstest]
#[case::attempt_stored_before_monthly_partitions("lens_task_profile_assignments")]
#[case::attempt_stored_monthly("lens_task_profile_assignments_monthly")]
#[tokio::test]
async fn retries_and_reclassification_keep_the_first_stored_month_after_a_late_earlier_span(
    #[future(awt)] migrated_database: TestResult<SeededDatabase>,
    #[case] first_attempt_table: &str,
) -> TestResult {
    let fixture = migrated_database?;
    let config = Config::new(DATABASE.into(), &fixture.database.url, 3650)?;
    insert_rows(
        &fixture.database.client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![spanning("boundary", FIRST_START_MS, "boundary-root", "")],
    )
    .await?;
    execute(
        &fixture,
        format!(
            "INSERT INTO {DATABASE}.{first_attempt_table} FORMAT JSONEachRow {}",
            json!({
                "TeamId": "team", "ApiKeyHash": "key", "TraceId": "boundary",
                "AgentName": "assistant", "TaxonomyId": "tax", "TaxonomyVersion": 1, "TaskId": "",
                "Outcome": "failed", "Attempts": 1, "StartTs": "2026-02-02T00:00:00Z",
                "ComputedAt": FIRST_START_MS + MINUTE_MS
            })
        ),
    )
    .await?;
    insert_rows(
        &fixture.database.client,
        config.storage().writer(),
        DATABASE,
        InsertTable::OtelTraces,
        vec![spanning(
            "boundary",
            LATE_SPAN_MS,
            "boundary-late",
            "boundary-root",
        )],
    )
    .await?;

    let (retry, retry_start) = assign(&fixture, &config, 1, "release").await?;
    let (_, next_version_start) = assign(&fixture, &config, 2, "notes").await?;
    let other_team = BucketingCandidate {
        team_id: "other".into(),
        ..retry.clone()
    };
    let unscoped = assignment_start(&fixture.database.client, &config, &other_team).await?;
    let settled = bucketing_candidates(&fixture.database.client, &config, &reclassify(1)).await?;
    let partitions = execute(
        &fixture,
        format!(
            "SELECT arraySort(groupUniqArray(_partition_id)) AS months, count() AS rows \
             FROM {DATABASE}.lens_task_profile_assignments_monthly \
             WHERE TraceId = 'boundary' FORMAT JSONEachRow"
        ),
    )
    .await?;

    assert_eq!(retry.start_ms, LATE_SPAN_MS);
    assert_eq!(retry.attempts, 1);
    assert_eq!(retry_start, Some(FIRST_START_MS));
    assert_eq!(next_version_start, Some(FIRST_START_MS));
    assert_eq!(unscoped, None);
    assert!(settled.iter().all(|row| row.trace_id != "boundary"));
    assert_eq!(
        serde_json::from_str::<Value>(partitions.trim())?["months"],
        json!(["202602"])
    );
    assert_eq!(resolved(&fixture, &config, 1).await?, "task:release");
    assert_eq!(resolved(&fixture, &config, 2).await?, "task:notes");
    Ok(())
}
