, span_calls AS (
    SELECT c.ref AS ref, c.started AS started, s.LiteLLMRequestId AS response_id,
           if(empty(response_id), concat('span:',s.SpanId), concat('response:',response_id)) AS call_id,
           toString(s.Model) AS model,
           s.SpanAttributes['llm.invocation_parameters'] AS invocation,
           coalesce(nullIf(s.SpanAttributes['gen_ai.request.reasoning_effort'],''),
                    nullIf(JSONExtractString(invocation,'reasoning','effort'),''),
                    nullIf(JSONExtractString(invocation,'reasoning_effort'),''),
                    s.SpanAttributes['effort']) AS effort,
           s.SpanAttributes['gen_ai.openai.response.service_tier'] AS served_tier,
           coalesce(nullIf(s.SpanAttributes['gen_ai.openai.request.service_tier'],''),
                    JSONExtractString(invocation,'service_tier')) AS requested_tier
    FROM otel_traces s
    INNER JOIN (SELECT team, owner_key, id, ref, started FROM captures) c
      ON s.TeamId=c.team AND s.ApiKeyHash=c.owner_key AND s.TraceId=c.id
    WHERE s.Timestamp >= toDateTime({start:String},'UTC') AND s.Timestamp < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR s.TeamId={team:String})
      AND s.ObservationType='llm'
), trace_calls AS (
    SELECT ref, started, response_id, call_id,
           max(model) AS model,
           max(effort) AS effort, max(served_tier) AS served_tier, max(requested_tier) AS requested_tier
    FROM span_calls GROUP BY ref, started, response_id, call_id
), calls AS (
    SELECT l.ref AS ref, toString(l.model) AS model, t.effort AS effort,
           coalesce(nullIf(t.served_tier,''),
                    nullIf(JSONExtractString(l.metadata,'usage_object','service_tier'),''),
                    t.requested_tier) AS tier
    FROM linked_spend l
    LEFT JOIN (SELECT * FROM trace_calls WHERE notEmpty(response_id)) t ON l.ref=t.ref AND l.response_id=t.response_id
    WHERE notEmpty(l.model)
    UNION ALL
    SELECT t.ref, t.model, t.effort,
           if(empty(t.served_tier), t.requested_tier, t.served_tier) AS tier
    FROM trace_calls t
    LEFT ANTI JOIN (SELECT DISTINCT ref FROM linked_spend WHERE notEmpty(ref)) l ON t.ref=l.ref
    WHERE t.started >= toDateTime({start:String},'UTC') AND notEmpty(model)
), variants AS (
    SELECT multiIf(notEmpty(w.Category), w.Category, empty(c.ref), 'Gateway only',
                   {modeled:UInt8}=1 AND toUnixTimestamp64Milli(w.AnalyzedAt)>0, 'Not classified',
                   'Awaiting analysis') AS work,
           model, effort, tier, count() AS calls
    FROM calls c
    LEFT JOIN (SELECT * FROM lens_company_work FINAL WHERE Revision={revision:UInt64}) w ON c.ref=w.TraceRef
    GROUP BY work, model, effort, tier
)
SELECT work, argMax(tuple(model,effort,tier),tuple(calls,model,effort,tier)) AS model
FROM variants GROUP BY work
