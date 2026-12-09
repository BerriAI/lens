CREATE TABLE IF NOT EXISTS {database}.lens_activity_deletion_previews
(
    JobId UUID,
    CutoffMs Int64,
    Traces UInt64,
    SpendRows UInt64,
    LogRows UInt64
)
ENGINE = MergeTree
ORDER BY JobId
TTL toDateTime(intDiv(CutoffMs, 1000)) + INTERVAL 1 DAY
