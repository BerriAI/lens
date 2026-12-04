CREATE TABLE IF NOT EXISTS {database}.lens_trace_deletion_targets
AS {database}.lens_trace_deletion_previews
ENGINE = MergeTree
PARTITION BY JobId
ORDER BY (TeamId, ApiKeyHash, TraceId)
