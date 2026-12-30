CREATE TABLE IF NOT EXISTS {database}.lens_outcome_links
(
    TraceRef String,
    Source LowCardinality(String),
    ExternalId String,
    Method LowCardinality(String),
    LinkedAt DateTime64(3)
)
ENGINE = ReplacingMergeTree(LinkedAt)
ORDER BY (TraceRef, Source, ExternalId)
TTL toDateTime(LinkedAt) + INTERVAL {retention_days} DAY
SETTINGS materialize_ttl_recalculate_only = 1
