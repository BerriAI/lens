use std::borrow::Cow;
use url::Url;

use crate::{Connection, Error};

pub(super) fn configure(mut url: Url) -> Result<(Url, Option<u32>), Error> {
    let mut counts = url.query_pairs().filter(|(key, _)| key == "lens_replicas");
    let Some((_, value)) = counts.next() else {
        return Ok((url, None));
    };
    let count = value
        .parse::<u32>()
        .ok()
        .filter(|n| *n >= 2)
        .ok_or(Error::InvalidUrl)?;
    if counts.next().is_some()
        || url.query_pairs().any(|(key, _)| {
            matches!(
                key.as_ref(),
                "insert_quorum"
                    | "distributed_ddl_output_mode"
                    | "database_replicated_allow_only_replicated_engine"
            )
        })
    {
        return Err(Error::InvalidUrl);
    }
    let pairs: Vec<_> = url
        .query_pairs()
        .filter(|(key, _)| key != "lens_replicas")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    url.query_pairs_mut()
        .clear()
        .extend_pairs(pairs)
        .append_pair("distributed_ddl_output_mode", "none")
        .append_pair("database_replicated_allow_only_replicated_engine", "1")
        .append_pair("insert_quorum", &count.to_string());
    Ok((url, Some(count)))
}

impl Connection {
    pub(super) fn statement<'a>(&self, sql: &'a str) -> Cow<'a, str> {
        if self.replicas.is_none() || !sql.trim_start().starts_with("CREATE TABLE ") {
            return Cow::Borrowed(sql);
        }
        Cow::Owned(
            sql.replace("ENGINE = ", "ENGINE=")
                .replace("ENGINE=MergeTree", "ENGINE=ReplicatedMergeTree")
                .replace(
                    "ENGINE=ReplacingMergeTree",
                    "ENGINE=ReplicatedReplacingMergeTree",
                )
                .replace(
                    "ENGINE=AggregatingMergeTree",
                    "ENGINE=ReplicatedAggregatingMergeTree",
                )
                .replace(
                    "non_replicated_deduplication_window",
                    "replicated_deduplication_window",
                ),
        )
    }
}
