CREATE TABLE IF NOT EXISTS {database}.lens_outcomes
(
    Source LowCardinality(String),
    ExternalId String,
    Status LowCardinality(String),
    Url String,
    Title String,
    UpdatedAt DateTime64(3)
)
ENGINE = ReplacingMergeTree(UpdatedAt)
ORDER BY (Source, ExternalId)
TTL toDateTime(UpdatedAt) + INTERVAL {retention_days} DAY
SETTINGS materialize_ttl_recalculate_only = 1
