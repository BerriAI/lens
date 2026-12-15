use litellm_storage_clickhouse::{Connection, Storage};
use rstest::rstest;

#[rstest]
#[case::http("http://localhost:8123", true)]
#[case::https("https://localhost:8443", true)]
#[case::tcp("tcp://localhost:9000", false)]
#[case::missing_host("http://", false)]
fn accepts_only_clickhouse_http_urls(#[case] value: &str, #[case] expected: bool) {
    assert_eq!(Connection::parse(value).is_ok(), expected);
}

#[test]
fn storage_uses_one_url_for_writes_and_bounded_reads() {
    let storage =
        Storage::new("litellm".to_owned(), "http://localhost:8123").expect("valid ClickHouse URLs");

    assert_eq!(storage.database(), "litellm");
    assert_eq!(storage.writer().url().host_str(), Some("localhost"));
    assert_eq!(storage.writer().url().port(), Some(8123));
    assert_eq!(storage.reader().url().port(), Some(8123));
    assert_eq!(
        storage
            .reader()
            .url()
            .query_pairs()
            .find(|(key, _)| key == "database")
            .unwrap()
            .1,
        "litellm"
    );
}

#[rstest]
#[case::empty("")]
#[case::injection("db; DROP DATABASE default")]
fn storage_rejects_invalid_database(#[case] database: &str) {
    assert!(Storage::new(database.to_owned(), "http://localhost:8123").is_err());
}

#[rstest]
#[case::default("", "120")]
#[case::unbounded("0", "120")]
#[case::longer_than_lease("900", "120")]
#[case::shorter_operator_limit("7.5", "7.5")]
fn backfill_queries_respect_both_server_and_worker_deadlines(
    #[case] original: &str,
    #[case] expected: &str,
) {
    let connection = Connection::writer(&format!(
        "http://localhost:8123/?max_execution_time={original}&max_threads=2"
    ))
    .unwrap();
    let bounded = connection.for_backfill(std::time::Duration::from_secs(120));
    let values: Vec<_> = bounded
        .url()
        .query_pairs()
        .filter(|(key, _)| key == "max_execution_time")
        .map(|(_, value)| value)
        .collect();
    assert_eq!(values, [expected]);
    assert!(
        bounded
            .url()
            .query_pairs()
            .any(|(key, value)| key == "max_threads" && value == "2")
    );
}

#[rstest]
#[case::missing("lens_replicas=")]
#[case::one("lens_replicas=1")]
#[case::duplicate("lens_replicas=2&lens_replicas=3")]
#[case::partial_quorum("insert_quorum=1&lens_replicas=2")]
#[case::ignore_failures("lens_replicas=2&distributed_ddl_output_mode=never_throw")]
fn rejects_unsafe_replication_settings(#[case] query: &str) {
    assert!(Connection::writer(&format!("http://localhost:8123/?{query}")).is_err());
}
