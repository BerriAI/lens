use super::*;
use rstest::fixture;
use std::time::Duration;

const HOUR: Duration = Duration::from_secs(3600);
const REVISIONS: &str = "SELECT groupArray(revision) FROM ( \
    SELECT revision FROM lens_state_blobs FINAL WHERE key = 'lens' ORDER BY revision)";
const UNFINISHED: &str =
    "SELECT count() FROM system.mutations WHERE database = currentDatabase() AND NOT is_done";

async fn settled(database: &Database) {
    tokio::time::timeout(Duration::from_secs(30), async {
        while database.sql(UNFINISHED).await.trim() != "0" {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("ClickHouse finishes the submitted mutations");
}

async fn advance(database: &Database, key: &str, value: Value) -> Snapshot {
    let previous = database.store.read(key).await.unwrap();
    database
        .store
        .commit(vec![change(previous, value)])
        .await
        .unwrap();
    database.store.read(key).await.unwrap()
}

#[fixture]
async fn repeated_workload(#[future(awt)] database: Database) -> Database {
    let keys: Vec<_> = (0..100)
        .map(|index| format!("workload/{index:03}"))
        .collect();
    let references: Vec<_> = keys.iter().map(String::as_str).collect();
    for revision in 0..10 {
        let changes = database
            .store
            .read_many(&references)
            .await
            .unwrap()
            .into_iter()
            .map(|previous| {
                change(
                    previous,
                    json!({"revision": revision, "payload": "x".repeat(1024)}),
                )
            })
            .collect();
        database.store.commit(changes).await.unwrap();
    }
    database
}

#[fixture]
async fn long_keys(#[future(awt)] database: Database) -> Database {
    let keys: Vec<_> = (0..1000)
        .map(|index| format!("{}/{index:04}", "k".repeat(200)))
        .collect();
    for batch in keys.chunks(100).chain(keys.chunks(100)) {
        let references: Vec<_> = batch.iter().map(String::as_str).collect();
        let changes = database
            .store
            .read_many(&references)
            .await
            .unwrap()
            .into_iter()
            .map(|previous| {
                let value = json!(previous.head.revision);
                change(previous, value)
            })
            .collect();
        database.store.commit(changes).await.unwrap();
    }
    database
}

#[rstest]
#[tokio::test]
async fn compaction_bounds_history_for_a_full_batch(#[future(awt)] repeated_workload: Database) {
    let database = repeated_workload;
    let keys = database.store.keys("workload/", "", 100).await.unwrap();
    let references: Vec<_> = keys.iter().map(String::as_str).collect();
    let before: Vec<_> = database
        .store
        .read_many(&references)
        .await
        .unwrap()
        .into_iter()
        .map(|snapshot| snapshot.value)
        .collect();
    assert_eq!(keys.len(), 100);
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs FINAL")
            .await
            .trim(),
        "1000"
    );
    database.store.compact(&references).await.unwrap();
    database.store.compact(&references).await.unwrap();
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs FINAL")
            .await
            .trim(),
        "100"
    );
    assert_eq!(
        database
            .store
            .read_many(&references)
            .await
            .unwrap()
            .into_iter()
            .map(|snapshot| snapshot.value)
            .collect::<Vec<_>>(),
        before
    );
}

#[rstest]
#[case::empty(0, false)]
#[case::over_limit(101, true)]
#[tokio::test]
async fn compaction_checks_batch_size_before_writing(
    #[future(awt)] database: Database,
    #[case] count: usize,
    #[case] invalid: bool,
) {
    let keys: Vec<_> = (0..count).map(|index| format!("key/{index}")).collect();
    let references: Vec<_> = keys.iter().map(String::as_str).collect();
    let result = database.store.compact(&references).await;
    assert_eq!(matches!(result, Err(Error::InvalidState)), invalid);
    assert_eq!(result.is_ok(), !invalid);
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs")
            .await
            .trim(),
        "0"
    );
    assert!(database.store.keys("", "", 1).await.unwrap().is_empty());
}

#[rstest]
#[tokio::test]
async fn compaction_keeps_current_values_and_fences_prepared_losers(
    #[future(awt)] database: Database,
) {
    database
        .store
        .commit(vec![initial("lens", json!({"result":"saved"}))])
        .await
        .unwrap();
    let before = database.store.read("lens").await.unwrap();
    let pending = database
        .store
        .prepare(vec![change(before.clone(), json!("loser"))])
        .await
        .unwrap();
    database.independent().compact(&["lens"]).await.unwrap();
    assert_eq!(
        database.store.read("lens").await.unwrap().value,
        before.value
    );
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs FINAL")
            .await
            .trim(),
        "1"
    );
    assert!(matches!(
        database.store.publish(&pending).await,
        Err(Error::StateConflict)
    ));
    let resolved = database.store.resolve(&[before.head]).await.unwrap();
    assert_eq!(resolved[0].value, before.value);
}

#[rstest]
#[tokio::test]
async fn abandoned_first_write_cannot_publish_after_reclamation(#[future(awt)] database: Database) {
    let pending = database
        .store
        .prepare(vec![initial("abandoned", json!("uncommitted"))])
        .await
        .unwrap();
    database
        .independent()
        .compact(&["abandoned"])
        .await
        .unwrap();
    assert!(
        database
            .store
            .read("abandoned")
            .await
            .unwrap()
            .value
            .is_null()
    );
    assert!(matches!(
        database.store.publish(&pending).await,
        Err(Error::StateConflict)
    ));
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs FINAL")
            .await
            .trim(),
        "1"
    );
}

#[rstest]
#[case::same_client(false)]
#[case::independent_client(true)]
#[tokio::test]
async fn deleted_revision_cannot_resolve_to_changed_content(
    #[future(awt)] database: Database,
    #[case] independent: bool,
) {
    database
        .store
        .commit(vec![initial("lens", json!("old"))])
        .await
        .unwrap();
    let before = database.store.read("lens").await.unwrap();
    database
        .store
        .commit(vec![change(before.clone(), json!("new"))])
        .await
        .unwrap();
    let compactor = if independent {
        database.independent()
    } else {
        database.store.clone()
    };
    compactor.compact(&["lens"]).await.unwrap();
    assert!(matches!(
        database.store.resolve(&[before.head]).await,
        Err(Error::StateUnavailable)
    ));
    assert_eq!(
        database.store.read("lens").await.unwrap().value,
        json!("new")
    );
}

#[rstest]
#[tokio::test]
async fn compaction_preserves_unselected_keys_and_new_writes(#[future(awt)] database: Database) {
    database
        .store
        .commit(vec![
            initial("selected", json!(1)),
            initial("retained", json!(2)),
        ])
        .await
        .unwrap();
    let retained = database.store.read("retained").await.unwrap();
    database.store.compact(&["selected"]).await.unwrap();
    assert_eq!(database.store.read("retained").await.unwrap(), retained);
    let current = database.store.read("selected").await.unwrap();
    database
        .store
        .commit(vec![change(current, json!(3))])
        .await
        .unwrap();
    database.store.compact(&["selected"]).await.unwrap();
    assert_eq!(
        database.store.read("selected").await.unwrap().value,
        json!(3)
    );
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs FINAL")
            .await
            .trim(),
        "2"
    );
}

#[rstest]
#[tokio::test]
async fn concurrent_compaction_preserves_atomic_counters(#[future(awt)] database: Database) {
    database
        .store
        .commit(vec![initial("counter", json!(0))])
        .await
        .unwrap();
    let (writes, compacted) = tokio::join!(
        increment_concurrently(&database, "counter", 12),
        database.store.compact(&["counter"]),
    );
    assert_eq!(writes.len(), 12);
    assert!(compacted.is_ok() || matches!(compacted, Err(Error::StateConflict)));
    assert_eq!(
        database.store.read("counter").await.unwrap().value,
        json!(12)
    );
    database.store.compact(&["counter"]).await.unwrap();
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs FINAL")
            .await
            .trim(),
        "1"
    );
}

#[rstest]
#[tokio::test]
async fn sweep_removes_superseded_versions_and_keeps_every_current_value(
    #[future(awt)] repeated_workload: Database,
) {
    let database = repeated_workload;
    database
        .store
        .commit(vec![initial("settings", json!("never changed"))])
        .await
        .unwrap();
    let keys = database.store.keys("", "", 200).await.unwrap();
    let references: Vec<_> = keys.iter().map(String::as_str).collect();
    let before = database.store.read_many(&references).await.unwrap();
    assert_eq!(
        database.store.sweep(HOUR, Duration::ZERO).await.unwrap(),
        100
    );
    settled(&database).await;
    assert_eq!(
        database
            .sql("SELECT count(), uniqExact(key) FROM lens_state_blobs WHERE key != 'state-compaction'")
            .await
            .trim(),
        "101\t101"
    );
    assert_eq!(
        database.independent().read_many(&references).await.unwrap(),
        before
    );
}

#[rstest]
#[tokio::test]
async fn sweep_covers_more_key_names_than_one_request_can_carry(
    #[future(awt)] long_keys: Database,
) {
    let database = long_keys;
    assert_eq!(
        database.store.sweep(HOUR, Duration::ZERO).await.unwrap(),
        1000
    );
    settled(&database).await;
    assert_eq!(
        database
            .sql("SELECT count(), min(revision) FROM lens_state_blobs WHERE key != 'state-compaction'")
            .await
            .trim(),
        "1000\t2"
    );
}

#[rstest]
#[tokio::test]
async fn sweep_keeps_versions_superseded_after_it_looked(#[future(awt)] database: Database) {
    advance(&database, "lens", json!("first")).await;
    let observed = advance(&database, "lens", json!("second")).await;
    let heads = database.store.superseded().await.unwrap();
    let current = advance(&database, "lens", json!("third")).await;
    let pending = database
        .store
        .prepare(vec![change(current.clone(), json!("fourth"))])
        .await
        .unwrap();
    database.independent().discard_older(&heads).await.unwrap();
    settled(&database).await;
    assert_eq!(database.sql(REVISIONS).await.trim(), "[2,3,4]");
    let reader = database.independent();
    assert_eq!(
        reader
            .resolve(std::slice::from_ref(&observed.head))
            .await
            .unwrap(),
        vec![observed]
    );
    assert_eq!(reader.read("lens").await.unwrap(), current);
    database.store.publish(&pending).await.unwrap();
    assert_eq!(reader.read("lens").await.unwrap().value, json!("fourth"));
}

#[rstest]
#[tokio::test]
async fn sweep_spares_versions_superseded_during_its_grace_period(
    #[future(awt)] database: Database,
) {
    advance(&database, "lens", json!("first")).await;
    advance(&database, "lens", json!("second")).await;
    let store = database.independent();
    let sweep = tokio::spawn(async move { store.sweep(HOUR, Duration::from_secs(6)).await });
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(!sweep.is_finished());
    advance(&database, "lens", json!("third")).await;
    assert_eq!(sweep.await.unwrap().unwrap(), 1);
    settled(&database).await;
    assert_eq!(database.sql(REVISIONS).await.trim(), "[2,3]");
}

#[rstest]
#[tokio::test]
async fn sweep_never_loses_concurrent_writes(#[future(awt)] database: Database) {
    advance(&database, "counter", json!(0)).await;
    advance(&database, "counter", json!(1)).await;
    let (writes, ()) = tokio::join!(increment_concurrently(&database, "counter", 12), async {
        let store = database.independent();
        for _ in 0..10 {
            let heads = store.superseded().await.unwrap();
            store.discard_older(&heads).await.unwrap();
        }
    });
    assert_eq!(writes.len(), 12);
    settled(&database).await;
    assert_eq!(
        database.independent().read("counter").await.unwrap().value,
        json!(13)
    );
}

#[rstest]
#[tokio::test]
async fn only_one_replica_sweeps_per_interval(#[future(awt)] database: Database) {
    advance(&database, "lens", json!("first")).await;
    advance(&database, "lens", json!("second")).await;
    let (first, second) = (database.independent(), database.independent());
    let (left, right) = tokio::join!(
        first.sweep(HOUR, Duration::ZERO),
        second.sweep(HOUR, Duration::ZERO)
    );
    assert_eq!(left.unwrap() + right.unwrap(), 1);
    settled(&database).await;
    advance(&database, "lens", json!("third")).await;
    assert_eq!(second.sweep(HOUR, Duration::ZERO).await.unwrap(), 0);
    settled(&database).await;
    assert_eq!(database.sql(REVISIONS).await.trim(), "[2,3]");
}

#[rstest]
#[tokio::test]
async fn sweep_interrupted_during_the_grace_period_resumes_after_its_lease(
    #[future(awt)] database: Database,
) {
    advance(&database, "lens", json!("first")).await;
    let current = advance(&database, "lens", json!("second")).await;
    let lease = Duration::from_secs(5);
    let interrupted = tokio::time::timeout(
        Duration::from_secs(2),
        database.independent().sweep(lease, HOUR),
    )
    .await;
    assert!(interrupted.is_err());
    assert_eq!(database.sql(UNFINISHED).await.trim(), "0");
    assert_eq!(database.sql(REVISIONS).await.trim(), "[1,2]");
    let restarted = database.independent();
    assert_eq!(restarted.sweep(HOUR, Duration::ZERO).await.unwrap(), 0);
    tokio::time::sleep(lease).await;
    assert!(restarted.sweep(HOUR, Duration::ZERO).await.unwrap() > 0);
    settled(&database).await;
    assert_eq!(database.sql(REVISIONS).await.trim(), "[2]");
    assert_eq!(restarted.read("lens").await.unwrap(), current);
}

#[rstest]
#[tokio::test]
async fn submitted_sweep_finishes_after_a_storage_restart(
    #[future(awt)] isolated_database: Database,
) {
    let database = isolated_database;
    let replaced = advance(&database, "lens", json!("first")).await;
    let current = advance(&database, "lens", json!("second")).await;
    database.sql("SYSTEM STOP MERGES lens_state_blobs").await;
    assert_eq!(database.store.sweep(HOUR, Duration::ZERO).await.unwrap(), 1);
    assert_eq!(database.sql(REVISIONS).await.trim(), "[1,2]");
    assert!(database.store.superseded().await.unwrap().is_empty());
    let restarted = database.restart().await;
    tokio::time::timeout(Duration::from_secs(30), async {
        while restarted
            .resolve(std::slice::from_ref(&replaced.head))
            .await
            != Err(Error::StateUnavailable)
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the mutation submitted before the restart completes");
    assert_eq!(restarted.read("lens").await.unwrap(), current);
}
