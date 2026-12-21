use super::*;
use rstest::fixture;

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

#[fixture]
async fn history_over_several_batches(#[future(awt)] database: Database) -> Database {
    let keys: Vec<_> = (0..250)
        .map(|index| format!("history/{index:03}"))
        .collect();
    for revision in 0..3 {
        for batch in keys.chunks(100) {
            let references: Vec<_> = batch.iter().map(String::as_str).collect();
            let changes = database
                .store
                .read_many(&references)
                .await
                .unwrap()
                .into_iter()
                .map(|previous| change(previous, json!({"revision": revision})))
                .collect();
            database.store.commit(changes).await.unwrap();
        }
    }
    database
}

async fn unfinished_mutations(database: &Database) -> String {
    database
        .sql(&format!(
            "SELECT count() FROM system.mutations \
             WHERE database = '{}' AND table = 'lens_state_blobs' AND NOT is_done",
            database.name
        ))
        .await
        .trim()
        .to_owned()
}

#[rstest]
#[tokio::test]
async fn reclamation_rewrites_each_table_once_for_any_number_of_keys(
    #[future(awt)] history_over_several_batches: Database,
) {
    let database = history_over_several_batches;
    let keys = database.store.keys("history/", "", 1000).await.unwrap();
    for batch in keys.chunks(100) {
        let references: Vec<_> = batch.iter().map(String::as_str).collect();
        database.store.fence(&references).await.unwrap();
    }
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs")
            .await
            .trim(),
        "1000"
    );
    database.store.reclaim().await.unwrap();
    assert_eq!(
        database
            .sql("SELECT count(), uniqExact(key), min(revision), max(revision) FROM lens_state_blobs FORMAT CSV")
            .await
            .trim(),
        "250,250,4,4"
    );
    assert_eq!(
        database
            .sql(&format!(
                "SELECT count() FROM system.mutations \
                 WHERE database = '{}' AND table = 'lens_state_blobs'",
                database.name
            ))
            .await
            .trim(),
        "1"
    );
    let references: Vec<_> = keys[200..].iter().map(String::as_str).collect();
    assert!(
        database
            .store
            .read_many(&references)
            .await
            .unwrap()
            .into_iter()
            .all(|snapshot| snapshot.value == json!({"revision": 2}))
    );
}

#[rstest]
#[tokio::test]
async fn reclamation_waits_for_a_mutation_that_outlasts_one_request(
    #[future(awt)] history_over_several_batches: Database,
) {
    let database = history_over_several_batches;
    database
        .sql(&format!(
            "SYSTEM STOP MERGES `{}`.lens_state_blobs",
            database.name
        ))
        .await;
    let store = database.independent();
    let reclamation = tokio::spawn(async move { store.reclaim().await });
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        while unfinished_mutations(&database).await != "1" {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    assert!(!reclamation.is_finished());
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs")
            .await
            .trim(),
        "750"
    );
    database
        .sql(&format!(
            "SYSTEM START MERGES `{}`.lens_state_blobs",
            database.name
        ))
        .await;
    reclamation.await.unwrap().unwrap();
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs")
            .await
            .trim(),
        "250"
    );
}

#[rstest]
#[tokio::test]
async fn reclamation_keeps_a_prepared_write_that_publishes_afterwards(
    #[future(awt)] database: Database,
) {
    database
        .store
        .commit(vec![initial("lens", json!("old"))])
        .await
        .unwrap();
    let before = database.store.read("lens").await.unwrap();
    database
        .store
        .commit(vec![change(before, json!("current"))])
        .await
        .unwrap();
    let loser = database
        .store
        .prepare(vec![change(
            database.store.read("lens").await.unwrap(),
            json!("loser"),
        )])
        .await
        .unwrap();
    database.store.fence(&["lens"]).await.unwrap();
    assert!(matches!(
        database.store.publish(&loser).await,
        Err(Error::StateConflict)
    ));
    let current = database.store.read("lens").await.unwrap();
    let pending = database
        .store
        .prepare(vec![change(current, json!("next"))])
        .await
        .unwrap();
    database.independent().reclaim().await.unwrap();
    assert_eq!(
        database
            .sql("SELECT groupArray(revision) FROM (SELECT revision FROM lens_state_blobs ORDER BY revision)")
            .await
            .trim(),
        "[3,4]"
    );
    assert_eq!(
        database.store.read("lens").await.unwrap().value,
        json!("current")
    );
    database.store.publish(&pending).await.unwrap();
    assert_eq!(
        database.independent().read("lens").await.unwrap().value,
        json!("next")
    );
}

#[rstest]
#[tokio::test]
async fn failed_reclamation_reports_the_cause_and_leaves_no_mutation_behind(
    #[future(awt)] history_over_several_batches: Database,
) {
    let database = history_over_several_batches;
    database
        .sql(&format!(
            "SYSTEM STOP MERGES `{}`.lens_state_blobs",
            database.name
        ))
        .await;
    let store = database.independent();
    let reclamation = tokio::spawn(async move { store.reclaim().await });
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        while unfinished_mutations(&database).await != "1" {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    database
        .sql(&format!(
            "RENAME TABLE `{0}`.lens_state_heads TO `{0}`.lens_state_heads_moved",
            database.name
        ))
        .await;
    database
        .sql(&format!(
            "SYSTEM START MERGES `{}`.lens_state_blobs",
            database.name
        ))
        .await;
    assert!(matches!(
        reclamation.await.unwrap(),
        Err(Error::MutationFailed(reason)) if reason.contains("lens_state_heads")
    ));
    assert_eq!(unfinished_mutations(&database).await, "0");
    assert_eq!(
        database
            .sql("SELECT count() FROM lens_state_blobs")
            .await
            .trim(),
        "750"
    );
}
