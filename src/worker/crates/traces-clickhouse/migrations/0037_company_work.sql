CREATE TABLE IF NOT EXISTS {database}.lens_company_work
(
    TraceRef String,
    StartTs DateTime64(3),
    LastActivityMs Int64,
    Revision UInt64,
    Category String,
    Scores Map(String,Float64),
    InputHints Map(String,Array(UInt64)),
    Routine Bool,
    Offline Bool,
    AnalyzedAt DateTime64(3)
)
ENGINE = ReplacingMergeTree(AnalyzedAt)
ORDER BY TraceRef
TTL toDateTime(StartTs) + INTERVAL {retention_days} DAY
SETTINGS materialize_ttl_recalculate_only = 1
