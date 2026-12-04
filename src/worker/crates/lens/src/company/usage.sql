WITH captures AS (
    SELECT TeamId AS team, ApiKeyHash AS owner_key, TraceId AS id,
           hex(SHA256(concat(team,char(0),owner_key,char(0),id))) AS ref,
           ifNull(RootName,'') AS title, UserIds AS owners, StartTs AS started, EndTs AS ended, RequestIds AS requests,
           ToolCount AS tools,ErrorCount AS errors,InputTokens AS input, OutputTokens AS output, LlmCount AS calls, Models AS models
    FROM agent_traces_by_key FINAL
    WHERE EndTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR TeamId={team:String})
      AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
      AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),AgentNames)
), request_links AS (
    SELECT team, owner_key, arrayJoin(arrayDistinct(requests)) AS request, any(ref) AS linked_ref
    FROM captures WHERE notEmpty(requests) GROUP BY team,owner_key,request HAVING uniqExact(ref)=1
), ledger AS (
    SELECT l.team_id AS team,l.user AS user, toString(toDate(l.start_time,'UTC')) AS day,
           coalesce(nullIf(l.model,''),l.model_group) AS model,
           coalesce(nullIf(c.ref,''),nullIf(k.linked_ref,''),'') AS ref,
           if(ref!='', ref, hex(SHA256(toJSONString(tuple(l.team_id,l.api_key,l.user,coalesce(nullIf(l.session_id,''),l.request_id)))))) AS session,
           count() AS calls, count(l.spend) AS priced, sum(ifNull(l.spend,0)) AS spend,
           sum(l.prompt_tokens) AS input, sum(l.completion_tokens) AS output, sum(l.cache_read_tokens) AS cached,
           sumIf(ifNull(l.spend,0),l.status='failure') AS failed_cost,
           sum(greatest(toInt64(least(h.InputHints[l.response_id][1],l.prompt_tokens))-l.cache_read_tokens,0)) AS cache_candidate,
           sum(greatest(toInt64(least(h.InputHints[l.response_id][2],l.prompt_tokens))-l.cache_read_tokens,0)) AS page_candidate
    FROM (SELECT * FROM spend_logs FINAL
          WHERE start_time >= toDateTime({start:String},'UTC') AND start_time < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
            AND (empty({team:String}) OR team_id={team:String}) AND (empty({user:String}) OR user={user:String})
            AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),request_tags)) AS l
    LEFT JOIN captures c ON l.team_id=c.team AND l.api_key=c.owner_key AND l.trace_id=c.id
    LEFT JOIN request_links k ON l.team_id=k.team AND l.api_key=k.owner_key AND l.response_id=k.request
    LEFT JOIN (SELECT TraceRef,InputHints FROM lens_company_work FINAL) h ON coalesce(nullIf(c.ref,''),k.linked_ref)=h.TraceRef
    GROUP BY team,user,day,model,ref,session
), rows AS (
    SELECT * FROM ledger
    UNION ALL
    SELECT team, if(length(owners)=1,owners[1],'') AS user, toString(toDate(started,'UTC')) AS day,
           if(length(models)=1,models[1],'') AS model, ref, ref AS session, calls, 0 AS priced,
           0.0 AS spend, input,output,0 AS cached,0.0 AS failed_cost,0 AS cache_candidate,0 AS page_candidate
    FROM captures WHERE ref NOT IN (SELECT ref FROM ledger WHERE ref!='')
      AND started >= toDateTime({start:String},'UTC') AND started < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
)
SELECT rows.team AS team, rows.user AS user, rows.day AS day, rows.model AS model, rows.ref AS ref, rows.session AS session, rows.calls AS calls, rows.priced AS priced, rows.spend AS spend, rows.input AS input, rows.output AS output, rows.cached AS cached, rows.failed_cost AS failed_cost, rows.cache_candidate AS cache_candidate,rows.page_candidate AS page_candidate,c.title AS title,c.id AS id,c.input AS trace_input,c.output AS trace_output,c.tools AS tools,c.errors AS errors, ifNull(w.Category,'') AS work, w.Scores AS scores, w.Routine AS routine, w.Offline AS offline,
       toUnixTimestamp64Milli(w.AnalyzedAt) AS analyzed
FROM rows LEFT JOIN captures c ON rows.ref=c.ref LEFT JOIN (SELECT * FROM lens_company_work FINAL WHERE Revision={revision:UInt64}) AS w ON rows.ref=w.TraceRef
SETTINGS output_format_json_quote_64bit_integers=0
