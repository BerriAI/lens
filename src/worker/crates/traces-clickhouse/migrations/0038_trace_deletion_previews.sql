CREATE TABLE IF NOT EXISTS {database}.lens_trace_deletion_previews
(
    JobId UUID,
    CutoffMs Int64,
    Service LowCardinality(String),
    TeamId LowCardinality(String),
    ApiKeyHash String,
    TraceId String
)
ENGINE = MergeTree
PARTITION BY JobId
ORDER BY (TeamId, ApiKeyHash, TraceId)
TTL toDateTime(intDiv(CutoffMs, 1000)) + INTERVAL 1 DAY
