AND (TeamId, ApiKeyHash, TraceId) IN (
    SELECT TeamId, ApiKeyHash, TraceId
    FROM otel_traces
    WHERE Timestamp < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND Timestamp + toIntervalNanosecond(Duration) >= toDateTime({start:String},'UTC')
    GROUP BY TeamId, ApiKeyHash, TraceId
    HAVING groupUniqArrayIf(SpanAttributes['litellm.org_id'], notEmpty(SpanAttributes['litellm.org_id'])) = [{organization:String}]
)
