INSERT INTO {db}.lens_company_usage_rows
WITH captures AS (
    SELECT TeamId AS team, ApiKeyHash AS owner_key, TraceId AS id,
           SHA256(concat(team,char(0),owner_key,char(0),id)) AS trace, RequestIds AS requests, arrayDistinct(UserIds) AS owners,
           toDate(StartTs,'UTC') AS started, toDate(EndTs,'UTC') AS ended
    FROM {db}.agent_traces_by_key FINAL
    WHERE EndTs >= toDateTime({day:String},'UTC') - INTERVAL 1 DAY AND StartTs < toDateTime({day:String},'UTC') + INTERVAL 2 DAY
      AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),AgentNames)
), request_links AS (
    SELECT sipHash128(team,owner_key,arrayJoin(arrayDistinct(requests))) AS request, min(trace) AS linked, any(owners) AS owners
    FROM captures WHERE notEmpty(requests) GROUP BY request HAVING linked=max(trace)
)
SELECT l.team_id, l.user, coalesce(nullIf(l.model,''),l.model_group), notEmpty(l.model),
       JSONExtractString(l.metadata,'usage_object','service_tier'),
       if(l.traced, SHA256(concat(l.team_id,char(0),l.api_key,char(0),l.trace_id)), k.linked) AS trace,
       trace!=toFixedString('',32) AS linked,
       linked AND NOT if(l.traced, l.solo, k.owners=[l.user]),
       l.response_id, l.spend, l.prompt_tokens, l.completion_tokens, l.cache_read_tokens, l.status='failure',
       reinterpretAsUInt128(murmurHash3_128(l.team_id,l.api_key,l.user,coalesce(nullIf(l.session_id,''),l.request_id))),
       s.started, s.ended
FROM (
    SELECT *,
           notEmpty(trace_id) AND sipHash128(team_id,api_key,trace_id) IN (SELECT sipHash128(team,owner_key,id) FROM captures) AS traced,
           sipHash128(team_id,api_key,trace_id,user) IN (SELECT sipHash128(team,owner_key,id,owners[1]) FROM captures WHERE length(owners)=1) AS solo
    FROM {db}.spend_logs FINAL
    PREWHERE start_time >= toDateTime({day:String},'UTC') AND start_time < toDateTime({day:String},'UTC') + INTERVAL 1 DAY
    WHERE NOT arrayExists(x -> startsWith(x,'litellm-lens'),request_tags)
) AS l
LEFT JOIN request_links k ON sipHash128(l.team_id,l.api_key,l.response_id)=k.request AND NOT l.traced
LEFT JOIN (SELECT trace, started, ended FROM captures) AS s ON trace=s.trace
