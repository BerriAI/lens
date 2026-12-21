use super::{
    Change, ClickHouseState, PreparedCommit,
    transport::{decode, encode},
};
use crate::Error;
use serde::Deserialize;
use std::{collections::BTreeMap, time::Duration};

const COMPACTED: [&str; 4] = [
    "lens_state_blobs",
    "lens_schedule",
    "lens_jobs",
    "lens_workers",
];

#[derive(Deserialize)]
struct Pending {
    mutations: u64,
    failure: String,
}

impl ClickHouseState {
    pub async fn compact(&self, keys: &[&str]) -> Result<(), Error> {
        if keys.is_empty() {
            return Ok(());
        }
        if keys.len() > 100 {
            return Err(Error::InvalidState);
        }
        let prepared = self.republish(keys).await?;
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
        for table in COMPACTED {
            if !self.exists(table).await? {
                continue;
            }
            self.command(
                "ALTER TABLE {table:Identifier} DELETE WHERE \
             key IN JSONExtract({keys:String}, 'Array(String)') AND \
             (revision < JSONExtract({versions:String}, 'Map(String, UInt64)')[key] OR \
             (revision = JSONExtract({versions:String}, 'Map(String, UInt64)')[key] AND \
             digest != JSONExtract({digests:String}, 'Map(String, String)')[key])) \
             SETTINGS mutations_sync=2",
                &[
                    ("table", table.into()),
                    ("keys", encode(&keys)?),
                    ("versions", encode(&versions)?),
                    ("digests", encode(&digests)?),
                ],
                String::new(),
            )
            .await?;
        }
        Ok(())
    }

    pub async fn fence(&self, keys: &[&str]) -> Result<(), Error> {
        if keys.is_empty() {
            return Ok(());
        }
        if keys.len() > 100 {
            return Err(Error::InvalidState);
        }
        self.republish(keys).await.map(|_| ())
    }

    pub async fn reclaim(&self) -> Result<(), Error> {
        let database = self
            .command("SELECT currentDatabase()", &[], String::new())
            .await?
            .trim()
            .to_owned();
        for table in COMPACTED {
            if !self.exists(table).await? {
                continue;
            }
            self.command(
                "ALTER TABLE {table:Identifier} DELETE WHERE \
                 key IN (SELECT key FROM {database:Identifier}.lens_state_heads) AND \
                 (key, revision, toString(digest)) NOT IN \
                 (SELECT key, revision, digest FROM {database:Identifier}.lens_state_heads) AND \
                 (key, revision) NOT IN \
                 (SELECT key, revision + 1 FROM {database:Identifier}.lens_state_heads) \
                 SETTINGS mutations_sync=0, allow_nondeterministic_mutations=1",
                &[("table", table.into()), ("database", database.clone())],
                String::new(),
            )
            .await?;
            self.finish(table).await?;
        }
        Ok(())
    }

    async fn finish(&self, table: &str) -> Result<(), Error> {
        loop {
            let body = self
                .command(
                    "SELECT count() AS mutations, anyIf(latest_fail_reason, latest_fail_reason != '') AS failure \
                     FROM system.mutations \
                     WHERE database = currentDatabase() AND table = {table:String} AND NOT is_done \
                     FORMAT JSONEachRow",
                    &[("table", table.into())],
                    String::new(),
                )
                .await?;
            let pending = decode::<Pending>(&body)?
                .pop()
                .ok_or(Error::InvalidResponse)?;
            if !pending.failure.is_empty() {
                self.command(
                    "KILL MUTATION WHERE database = currentDatabase() AND table = {table:String} \
                     AND NOT is_done FORMAT Null",
                    &[("table", table.into())],
                    String::new(),
                )
                .await?;
                return Err(Error::MutationFailed(pending.failure));
            }
            if pending.mutations == 0 {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    async fn exists(&self, table: &str) -> Result<bool, Error> {
        match self
            .command(
                "EXISTS TABLE {table:Identifier}",
                &[("table", table.into())],
                String::new(),
            )
            .await?
            .trim()
        {
            "0" => Ok(false),
            "1" => Ok(true),
            _ => Err(Error::InvalidResponse),
        }
    }

    async fn republish(&self, keys: &[&str]) -> Result<PreparedCommit, Error> {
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
        Ok(prepared)
    }
}
