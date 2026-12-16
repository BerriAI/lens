use super::{
    Change, ClickHouseState, Head,
    transport::{decode, encode},
};
use crate::Error;
use chrono::Utc;
use serde_json::json;
use std::{collections::BTreeMap, time::Duration};

const LEASE: &str = "state-compaction";
const KEYS_PER_MUTATION: usize = 500;

impl ClickHouseState {
    pub async fn sweep(&self, interval: Duration, grace: Duration) -> Result<usize, Error> {
        let previous = self.read(LEASE).await?;
        let now = Utc::now();
        if previous.value["until"]
            .as_i64()
            .is_some_and(|until| until > now.timestamp_millis())
        {
            return Ok(0);
        }
        let value = json!({"until": (now + interval).timestamp_millis()});
        match self.commit(vec![Change { previous, value }]).await {
            Err(Error::StateConflict) => return Ok(0),
            outcome => outcome?,
        }
        let heads = self.superseded().await?;
        tokio::time::sleep(grace).await;
        self.discard_older(&heads).await?;
        Ok(heads.len())
    }

    pub async fn superseded(&self) -> Result<Vec<Head>, Error> {
        let body = self
            .command(
                "SELECT h.key AS key, h.revision AS revision, h.digest AS digest \
                 FROM lens_state_heads AS h INNER JOIN ( \
                     SELECT key, min(revision) AS oldest, count() AS versions \
                     FROM lens_state_blobs GROUP BY key \
                 ) AS b USING (key) \
                 WHERE b.oldest < h.revision AND ( \
                     SELECT count() FROM system.mutations \
                     WHERE database = currentDatabase() AND NOT is_done AND table IN \
                     ('lens_schedule', 'lens_jobs', 'lens_workers', 'lens_state_blobs') \
                 ) = 0 \
                 ORDER BY b.versions DESC LIMIT 10000 FORMAT JSONEachRow",
                &[],
                String::new(),
            )
            .await?;
        decode(&body)
    }

    pub async fn discard_older(&self, heads: &[Head]) -> Result<(), Error> {
        for batch in heads.chunks(KEYS_PER_MUTATION) {
            let keys: Vec<_> = batch.iter().map(|head| &head.key).collect();
            let revisions: Vec<_> = batch.iter().map(|head| head.revision).collect();
            self.delete_versions(
                "ALTER TABLE {table:Identifier} DELETE WHERE revision < transform(key, \
                 JSONExtract({keys:String}, 'Array(String)'), \
                 JSONExtract({revisions:String}, 'Array(UInt64)'), toUInt64(0)) \
                 SETTINGS mutations_sync=0",
                &[("keys", encode(&keys)?), ("revisions", encode(&revisions)?)],
            )
            .await?;
        }
        Ok(())
    }

    async fn delete_versions(
        &self,
        query: &'static str,
        parameters: &[(&str, String)],
    ) -> Result<(), Error> {
        for table in [
            "lens_schedule",
            "lens_jobs",
            "lens_workers",
            "lens_state_blobs",
        ] {
            let parameters: Vec<_> = std::iter::once(("table", table.to_owned()))
                .chain(parameters.iter().cloned())
                .collect();
            match self
                .command(
                    "EXISTS TABLE {table:Identifier}",
                    &parameters[..1],
                    String::new(),
                )
                .await?
                .trim()
            {
                "0" => continue,
                "1" => (),
                _ => return Err(Error::InvalidResponse),
            }
            self.command(query, &parameters, String::new()).await?;
        }
        Ok(())
    }

    pub async fn compact(&self, keys: &[&str]) -> Result<(), Error> {
        if keys.is_empty() {
            return Ok(());
        }
        if keys.len() > 100 {
            return Err(Error::InvalidState);
        }
        let changes = self
            .read_many(keys)
            .await?
            .into_iter()
            .map(|previous| Change {
                value: previous.value.clone(),
                previous,
            })
            .collect();
        let prepared = self.prepare(changes).await?;
        self.publish(&prepared).await?;
        let versions: BTreeMap<_, _> = prepared
            .blobs
            .iter()
            .map(|blob| (&blob.head.key, blob.head.revision))
            .collect();
        let digests: BTreeMap<_, _> = prepared
            .blobs
            .iter()
            .map(|blob| (&blob.head.key, &blob.head.digest))
            .collect();
        self.delete_versions(
            "ALTER TABLE {table:Identifier} DELETE WHERE \
             key IN JSONExtract({keys:String}, 'Array(String)') AND \
             (revision < JSONExtract({versions:String}, 'Map(String, UInt64)')[key] OR \
             (revision = JSONExtract({versions:String}, 'Map(String, UInt64)')[key] AND \
             digest != JSONExtract({digests:String}, 'Map(String, String)')[key])) \
             SETTINGS mutations_sync=2",
            &[
                ("keys", encode(&keys)?),
                ("versions", encode(&versions)?),
                ("digests", encode(&digests)?),
            ],
        )
        .await
    }
}
