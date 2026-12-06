INSERT INTO lens_trace_deletion_previews
SELECT {job:UUID}, {cutoff:Int64}, {service:String}, TeamId, ApiKeyHash, TraceId
FROM (
    SELECT TeamId, ApiKeyHash, TraceId FROM otel_traces
    WHERE EngineReceivedMs <= {cutoff:Int64}
      AND ({service:String} = '' OR ServiceName = {service:String})
    UNION ALL
    SELECT TeamId, ApiKeyHash, TraceId FROM agent_traces_by_key
    WHERE StartTs <= fromUnixTimestamp64Milli({cutoff:Int64})
      AND ({service:String} = '' OR ServiceName = {service:String})
)
WHERE (TeamId, ApiKeyHash, TraceId) NOT IN (SELECT TeamId, ApiKeyHash, TraceId FROM lens_eval_traces)
GROUP BY TeamId, ApiKeyHash, TraceId
