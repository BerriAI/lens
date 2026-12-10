use std::time::{Duration, SystemTime, UNIX_EPOCH};

use lens_contract::investigations::Scope;
use litellm_storage_clickhouse::execute_statement;
use litellm_traces_clickhouse::{Connection, QueryReaders, ensure_schema, query_sql};
use rstest::{fixture, rstest};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

mod support;

fn reference(team: &str, key: &str, trace: &str) -> String {
    format!("{:X}", Sha256::digest(format!("{team}\0{key}\0{trace}")))
}

struct Database {
    instance: support::ClickHouseDatabase,
    name: String,
    admin: Connection,
    readers: QueryReaders,
    reader: Connection,
    scope: Scope,
}

impl Database {
    async fn close(self) -> support::TestResult {
        execute_statement(
            &self.instance.client,
            &self.admin,
            &format!("DROP DATABASE `{}` SYNC", self.name),
            Duration::from_secs(10),
        )
        .await?;
        Ok(())
    }
}

#[fixture]
async fn database() -> support::TestResult<Database> {
    let instance = support::database().await?;
    let name = format!(
        "report_query_test_{}",
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
    );
    let admin = Connection::writer(&instance.url)?;
    ensure_schema(&instance.client, &admin, &name, 7).await?;
    for sql in [
        format!(
            "INSERT INTO `{name}`.otel_traces (TeamId, ApiKeyHash, TraceId, SpanId, Timestamp, SpanAttributes) VALUES ('team-a', 'key-a', 'shared', 'lens-call', now(), map('metadata.user_agent', 'lens-signals'))"
        ),
        format!(
            "INSERT INTO `{name}`.otel_traces (TeamId, ApiKeyHash, TraceId, SpanId, Timestamp) VALUES \
            ('team-a', 'key-a', 'shared', 'allowed', now()), \
            ('team-a', 'key-b', 'shared', 'wrong-key', now()), \
            ('team-b', 'key-a', 'shared', 'wrong-team', now()), \
            ('team-a', 'key-a', 'unselected', 'unselected', now()), \
            ('team-a', 'key-a', 'evaluation', 'evaluation', now())"
        ),
        format!(
            "INSERT INTO `{name}`.otel_logs (TeamId, ApiKeyHash, TraceId, SpanId, Timestamp, Body, RecordId) VALUES \
            ('team-a', 'key-a', 'shared', 'allowed', now(), 'visible', 'log-1'), \
            ('team-a', 'key-b', 'shared', 'wrong-key', now(), 'hidden', 'log-2'), \
            ('team-b', 'key-a', 'shared', 'wrong-team', now(), 'hidden', 'log-3'), \
            ('team-a', 'key-a', 'unselected', 'unselected', now(), 'hidden', 'log-4'), \
            ('team-a', 'key-a', 'evaluation', 'evaluation', now(), 'hidden', 'log-5')"
        ),
        format!(
            "INSERT INTO `{name}`.lens_eval_traces (TeamId, ApiKeyHash, TraceId, StartTs) VALUES ('team-a', 'key-a', 'evaluation', now())"
        ),
    ] {
        execute_statement(&instance.client, &admin, &sql, Duration::from_secs(10)).await?;
    }
    let readers = QueryReaders::new(admin.clone(), name.clone());
    let scope = Scope {
        team_id: "team-a".into(),
        api_key_hash: "key-a".into(),
        all_teams: false,
    };
    let references = [
        reference("team-a", "key-a", "shared"),
        reference("team-a", "key-b", "shared"),
        reference("team-b", "key-a", "shared"),
        reference("team-a", "key-a", "evaluation"),
    ];
    let reader = readers
        .connection_for_traces(&instance.client, &scope, &references, "test-report-secret")
        .await?;
    Ok(Database {
        instance,
        name,
        admin,
        readers,
        reader,
        scope,
    })
}

#[rstest]
#[case::traces("SELECT SpanId AS id FROM otel_traces")]
#[case::logs("SELECT SpanId AS id FROM otel_logs")]
#[case::cte(
    "WITH evidence AS (SELECT * FROM otel_traces) SELECT SpanId AS id FROM evidence WHERE 1=1"
)]
#[case::merge("SELECT SpanId AS id FROM merge('{database}', '^otel_traces$')")]
#[case::union(
    "SELECT SpanId AS id FROM otel_traces UNION DISTINCT SELECT SpanId AS id FROM otel_logs"
)]
#[case::join(
    "SELECT t.SpanId AS id FROM otel_traces t INNER JOIN otel_logs l USING (TeamId, ApiKeyHash, TraceId, SpanId)"
)]
#[tokio::test]
async fn report_queries_enforce_selected_tenant_traces(
    #[future(awt)] database: support::TestResult<Database>,
    #[case] sql: &str,
) -> support::TestResult {
    let database = database?;
    let sql = sql.replace("{database}", &database.name);
    let result: Value =
        serde_json::from_str(&query_sql(&database.instance.client, &database.reader, &sql).await?)?;
    assert_eq!(result["data"], json!([{"id":"allowed"}]));
    database.close().await
}

#[rstest]
#[tokio::test]
async fn report_queries_aggregate_and_describe_selected_evidence(
    #[future(awt)] database: support::TestResult<Database>,
) -> support::TestResult {
    let database = database?;
    let aggregate: Value = serde_json::from_str(
        &query_sql(
            &database.instance.client,
            &database.reader,
            "SELECT count() AS spans, uniqExact(TraceId) AS traces FROM otel_traces",
        )
        .await?,
    )?;
    assert_eq!(aggregate["data"], json!([{"spans":1,"traces":1}]));
    let described: Value = serde_json::from_str(
        &query_sql(
            &database.instance.client,
            &database.reader,
            "DESCRIBE TABLE otel_traces",
        )
        .await?,
    )?;
    assert!(!described["data"].as_array().unwrap().is_empty());
    database.close().await
}

#[rstest]
#[case::spend("SELECT * FROM spend_logs")]
#[case::evaluations("SELECT * FROM lens_eval_traces")]
#[case::profiles("SELECT * FROM lens_task_profiles")]
#[case::index("SELECT * FROM agent_traces_by_key")]
#[case::users("SELECT * FROM system.users")]
#[case::row_limit_override("SELECT 1 SETTINGS max_result_rows=0")]
#[case::byte_limit_override("SELECT 1 SETTINGS max_result_bytes=0")]
#[case::memory_override("SELECT 1 SETTINGS max_memory_usage=0")]
#[case::time_override("SELECT 1 SETTINGS max_execution_time=0")]
#[case::row_limit("SELECT number FROM numbers(1001)")]
#[case::byte_limit("SELECT repeat('x', 1048577) AS oversized")]
#[case::write("INSERT INTO otel_traces (TraceId) VALUES ('write-attempt')")]
#[tokio::test]
async fn report_readers_reject_forbidden_queries(
    #[future(awt)] database: support::TestResult<Database>,
    #[case] sql: &str,
) -> support::TestResult {
    let database = database?;
    assert!(
        query_sql(&database.instance.client, &database.reader, sql)
            .await
            .is_err()
    );
    database.close().await
}

#[rstest]
#[tokio::test]
async fn report_readers_keep_different_samples_separate(
    #[future(awt)] database: support::TestResult<Database>,
) -> support::TestResult {
    let database = database?;
    let other = database
        .readers
        .connection_for_traces(
            &database.instance.client,
            &database.scope,
            &[reference("team-a", "key-a", "unselected")],
            "test-report-secret",
        )
        .await?;
    let result: Value = serde_json::from_str(
        &query_sql(
            &database.instance.client,
            &other,
            "SELECT SpanId AS id FROM otel_traces",
        )
        .await?,
    )?;
    assert_eq!(result["data"], json!([{"id":"unselected"}]));
    database.close().await
}

#[rstest]
#[case::empty(vec![])]
#[case::invalid(vec!["' OR 1=1".into()])]
#[tokio::test]
async fn report_readers_require_valid_selected_references(
    #[future(awt)] database: support::TestResult<Database>,
    #[case] references: Vec<String>,
) -> support::TestResult {
    let database = database?;
    assert!(
        database
            .readers
            .connection_for_traces(
                &database.instance.client,
                &database.scope,
                &references,
                "test-report-secret"
            )
            .await
            .is_err()
    );
    database.close().await
}
