WITH captures AS (
    SELECT TeamId AS team, ApiKeyHash AS owner_key, TraceId AS id,
           hex(SHA256(concat(team,char(0),owner_key,char(0),id))) AS ref,
           ifNull(RootName,'') AS title, UserIds AS owners, StartTs AS started, toUnixTimestamp64Milli(toDateTime64(StartTs,3)) AS started_ms, EndTs AS ended, RequestIds AS requests,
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
           count() AS calls, countIf(notEmpty(l.model)) AS model_calls, count(l.spend) AS priced, sum(ifNull(l.spend,0)) AS spend,
           sum(l.prompt_tokens) AS input, sum(l.completion_tokens) AS output, sum(l.cache_read_tokens) AS cached,
           sumIf(ifNull(l.spend,0),l.status='failure') AS failed_cost,
           sum(greatest(toInt64(least(h.InputHints[l.response_id][1],l.prompt_tokens))-l.cache_read_tokens,0)) AS cache_candidate,
           sum(greatest(toInt64(least(h.InputHints[l.response_id][2],l.prompt_tokens))-l.cache_read_tokens,0)) AS page_candidate
    FROM (SELECT * FROM spend_logs FINAL
          WHERE start_time >= toDateTime({start:String},'UTC') AND start_time < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
            AND (empty({team:String}) OR team_id={team:String}) AND (empty({user:String}) OR user={user:String})
            AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),request_tags)) AS l
    LEFT JOIN (SELECT team, owner_key, id, ref FROM captures) c ON l.team_id=c.team AND l.api_key=c.owner_key AND l.trace_id=c.id
    LEFT JOIN request_links k ON l.team_id=k.team AND l.api_key=k.owner_key AND l.response_id=k.request
    LEFT JOIN (SELECT TraceRef,InputHints FROM lens_company_work FINAL) h ON coalesce(nullIf(c.ref,''),k.linked_ref)=h.TraceRef
    GROUP BY team,user,day,model,ref,session
), combined AS (
    SELECT *, 1 AS billed FROM ledger
    UNION ALL
    SELECT team, if(length(owners)=1,owners[1],'') AS user, toString(toDate(started,'UTC')) AS day,
           if(length(models)=1,models[1],'') AS model, ref, ref AS session, calls,
           if(notEmpty(model),calls,0) AS model_calls, 0 AS priced,
           0.0 AS spend, input,output,0 AS cached,0.0 AS failed_cost,0 AS cache_candidate,0 AS page_candidate, 0 AS billed
    FROM captures
    WHERE started >= toDateTime({start:String},'UTC') AND started < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
), rows AS (
    SELECT * FROM (SELECT *, max(billed) OVER (PARTITION BY ref) AS has_spend FROM combined)
    WHERE billed=1 OR has_spend=0
), prices AS (
    SELECT p.1 AS priced_model, p.2 AS unit, p.3 AS cache_read, p.4 AS batch_in, p.5 AS batch_out,
           p.6 AS alt, p.7 AS alt_in, p.8 AS alt_out, p.9 AS alt_cache
    FROM (SELECT arrayJoin(JSONExtract({prices:String},
        'Array(Tuple(String,Nullable(Float64),Nullable(Float64),Nullable(Float64),Nullable(Float64),String,Nullable(Float64),Nullable(Float64),Nullable(Float64)))')) AS p)
), joined AS (
    SELECT toString(rows.team) AS team, rows.user AS user, rows.day AS day, toString(rows.model) AS model, rows.ref AS ref, rows.session AS session,
           rows.calls AS calls, rows.model_calls AS model_calls, rows.priced AS priced, rows.spend AS spend, rows.input AS input, rows.output AS output, rows.cached AS cached,
           rows.failed_cost AS failed_cost, rows.cache_candidate AS cache_candidate, rows.page_candidate AS page_candidate,
           c.title AS title, c.id AS id, c.started_ms AS started_ms, c.input AS trace_input, c.output AS trace_output, c.tools AS tools, c.errors AS errors,
           w.Scores AS scores, w.Routine AS routine, w.Offline AS offline, toUnixTimestamp64Milli(w.AnalyzedAt) AS analyzed,
           multiIf(notEmpty(w.Category), w.Category, empty(rows.ref), 'Gateway only',
                   {modeled:UInt8}=1 AND analyzed>0, 'Not classified', 'Awaiting analysis') AS work,
           p.unit AS unit, p.cache_read AS cache_read, p.alt AS alt,
           rows.spend>0 AND notEmpty(rows.ref) AS eligible, eligible AND rows.priced=rows.calls AS exact,
           rows.input*p.batch_in + rows.output*p.batch_out AS batch_cost,
           greatest(toInt64(rows.input)-toInt64(rows.cached),0)*p.alt_in + rows.cached*if(rows.cached=0,p.alt_in,p.alt_cache) + rows.output*p.alt_out AS trial
    FROM rows LEFT JOIN (SELECT ref, title, id, started_ms, input, output, tools, errors FROM captures) c ON rows.ref=c.ref
    LEFT JOIN (SELECT * FROM lens_company_work FINAL WHERE Revision={revision:UInt64}) AS w ON rows.ref=w.TraceRef
    LEFT JOIN prices p ON toString(rows.model)=p.priced_model
), scored AS (
    SELECT *,
           if(eligible AND failed_cost>0, failed_cost, 0.) AS s_failures,
           if(exact AND isNotNull(unit) AND page_candidate>0, least(assumeNotNull(unit)*page_candidate, spend), 0.) AS s_pages,
           if(exact AND cache_candidate>0 AND position(model,'gpt')>0 AND isNotNull(unit) AND isNotNull(cache_read) AND unit>cache_read,
              least(assumeNotNull(unit-cache_read)*cache_candidate, spend), 0.) AS s_cache,
           if(exact AND offline AND isNotNull(batch_cost) AND batch_cost<spend, spend-assumeNotNull(batch_cost), 0.) AS s_batch,
           if(exact AND routine AND notEmpty(alt) AND alt!=model AND isNotNull(trial) AND trial<spend, spend-assumeNotNull(trial), 0.) AS s_model,
           greatest(s_failures, s_pages, s_cache) AS metadata_best, greatest(metadata_best, s_batch, s_model) AS best,
           if(empty(team),'Unattributed',team) AS team_label, if(empty(user),'Unattributed',user) AS user_label,
           if(empty(model),'Unattributed',model) AS model_label,
           /*FLAGS*/ AS flags
    FROM joined
)
