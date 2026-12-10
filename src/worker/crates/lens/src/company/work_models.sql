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
    FROM lens_visible_spans s
    INNER JOIN (SELECT team, owner_key, id, ref, started FROM captures) c
      ON s.TeamId=c.team AND s.ApiKeyHash=c.owner_key AND s.TraceId=c.id
    WHERE s.Timestamp >= toDateTime({start:String},'UTC') AND s.Timestamp < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR s.TeamId={team:String})
      AND s.ObservationType='llm'
), described_calls AS (
    SELECT ref, response_id, max(effort) AS call_effort, max(served_tier) AS served, max(requested_tier) AS requested
    FROM span_calls
    WHERE notEmpty(response_id) AND (notEmpty(effort) OR notEmpty(served_tier) OR notEmpty(requested_tier))
    GROUP BY ref, response_id
), unbilled_calls AS (
    SELECT ref, max(model) AS call_model, max(effort) AS call_effort,
           max(served_tier) AS served, max(requested_tier) AS requested
    FROM span_calls
    WHERE started >= toDateTime({start:String},'UTC')
      AND ref NOT IN (SELECT ref FROM work_bills WHERE notEmpty(ref))
    GROUP BY ref, started, response_id, call_id
    HAVING notEmpty(call_model)
), calls AS (
    SELECT l.ref AS ref, toString(l.model) AS model, t.call_effort AS effort,
           coalesce(nullIf(t.served,''),
                    nullIf(l.billed_tier,''),
                    t.requested) AS tier, l.weight AS weight
    FROM work_bills l
    LEFT JOIN described_calls t ON l.ref=t.ref AND l.response_id=t.response_id
    WHERE notEmpty(l.model)
    UNION ALL
    SELECT ref, call_model AS model, call_effort AS effort,
           if(empty(served), requested, served) AS tier, toUInt64(1) AS weight
    FROM unbilled_calls
), variants AS (
    SELECT multiIf(notEmpty(w.Category), w.Category, empty(c.ref), 'Gateway only',
                   {modeled:UInt8}=1 AND toUnixTimestamp64Milli(w.AnalyzedAt)>0, 'Not classified',
                   'Awaiting analysis') AS work,
           model, effort, tier, sum(weight) AS calls
    FROM calls c
    LEFT JOIN (SELECT * FROM lens_company_work FINAL WHERE Revision={revision:UInt64}) w ON c.ref=w.TraceRef
    GROUP BY work, model, effort, tier
)
SELECT work, argMax(tuple(model,effort,tier),tuple(calls,model,effort,tier)) AS model
FROM variants GROUP BY work
