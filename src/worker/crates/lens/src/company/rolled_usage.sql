, traces AS (
    SELECT c.raw AS raw, c.ref AS ref, c.team AS team, c.id AS id, c.title AS title, c.owners AS owners, c.started AS started, c.started_ms AS started_ms,
           c.work_session AS work_session, c.tools AS tools, c.errors AS errors, c.input AS trace_input, c.output AS trace_output, c.calls AS trace_calls, c.models AS models,
           w.Category AS category, w.Scores AS scores, w.Routine AS routine, w.Offline AS offline, w.Difficulty AS difficulty, toUnixTimestamp64Milli(w.AnalyzedAt) AS analyzed
    FROM (SELECT toFixedString(unhex(TraceRef),32) AS raw, Category, Scores, Routine, Offline, Difficulty, AnalyzedAt
          FROM lens_company_work FINAL WHERE Revision={revision:UInt64}) AS w
    RIGHT JOIN captures c ON w.raw=c.raw
), billed AS (
    SELECT l.raw AS raw, l.user AS l_user, l.date AS l_date, l.model AS l_model, 1 AS billed,
           count() AS l_calls, count(l.spend) AS priced, sum(ifNull(l.spend,0)) AS spend,
           sum(l.prompt_tokens) AS l_input, sum(l.completion_tokens) AS l_output, sum(l.cache_read_tokens) AS cached,
           sumIf(ifNull(l.spend,0),l.failed) AS failed_cost,
           sum(greatest(toInt64(least(h.InputHints[l.response_id][1],l.prompt_tokens))-l.cache_read_tokens,0)) AS cache_candidate,
           sum(greatest(toInt64(least(h.InputHints[l.response_id][2],l.prompt_tokens))-l.cache_read_tokens,0)) AS page_candidate
    FROM linked_rows AS l
    LEFT JOIN (SELECT toFixedString(unhex(TraceRef),32) AS raw, InputHints FROM lens_company_work FINAL WHERE notEmpty(InputHints)) AS h ON l.raw=h.raw
    GROUP BY raw, l_user, l_date, l_model
), ledger AS (
    SELECT b.l_user AS l_user, b.l_date AS l_date, b.l_model AS l_model, b.billed AS billed, b.l_calls AS l_calls, b.priced AS priced, b.spend AS spend,
           b.l_input AS l_input, b.l_output AS l_output, b.cached AS cached, b.failed_cost AS failed_cost,
           b.cache_candidate AS cache_candidate, b.page_candidate AS page_candidate,
           t.raw AS raw, t.ref AS ref, t.team AS team, t.id AS id, t.title AS title, t.owners AS owners, t.started AS started, t.started_ms AS started_ms, t.work_session AS work_session, t.tools AS tools, t.errors AS errors, t.trace_input AS trace_input, t.trace_output AS trace_output, t.trace_calls AS trace_calls, t.models AS models, t.category AS category, t.scores AS scores, t.routine AS routine, t.offline AS offline, t.difficulty AS difficulty, t.analyzed AS analyzed
    FROM billed b RIGHT JOIN traces t ON b.raw=t.raw
    WHERE b.billed=1 OR (t.work_session AND t.started >= toDateTime({start:String},'UTC') AND t.started < toDateTime({end:String},'UTC') + INTERVAL 1 DAY)
), prices AS (
    SELECT p.1 AS priced_model, p.2 AS unit, p.3 AS cache_read, p.4 AS batch_in, p.5 AS batch_out,
           p.6 AS alt, p.7 AS alt_in, p.8 AS alt_out, p.9 AS alt_cache
    FROM (SELECT arrayJoin(JSONExtract({prices:String},
        'Array(Tuple(String,Nullable(Float64),Nullable(Float64),Nullable(Float64),Nullable(Float64),String,Nullable(Float64),Nullable(Float64),Nullable(Float64)))')) AS p)
), joined AS (
    SELECT toString(g.team) AS team, if(billed=1, l_user, if(length(owners)=1,owners[1],'')) AS user,
           toString(if(billed=1, l_date, toDate(started,'UTC'))) AS day,
           if(billed=1, toString(l_model), if(length(models)=1,models[1],'')) AS model, g.ref AS ref, g.ref AS session, reinterpretAsUInt128(g.raw) AS sid,
           if(billed=1, l_calls, trace_calls) AS calls, g.priced AS priced, g.spend AS spend,
           if(billed=1, l_input, trace_input) AS input, if(billed=1, l_output, trace_output) AS output, g.cached AS cached,
           g.failed_cost AS failed_cost, g.cache_candidate AS cache_candidate, g.page_candidate AS page_candidate,
           g.title AS title, g.id AS id, g.started_ms AS started_ms, g.trace_input AS trace_input, g.trace_output AS trace_output, g.tools AS tools, g.errors AS errors,
           g.scores AS scores, g.routine AS routine, g.offline AS offline, g.difficulty AS difficulty, g.analyzed AS analyzed,
           multiIf(NOT g.work_session, 'Not classified', notEmpty(g.category), g.category, {modeled:UInt8}=1 AND analyzed>0, 'Not classified', 'Awaiting analysis') AS work,
           p.unit AS unit, p.cache_read AS cache_read, p.alt AS alt,
           g.spend>0 AS eligible, eligible AND g.priced=calls AS exact,
           input*p.batch_in + output*p.batch_out AS batch_cost,
           greatest(toInt64(input)-toInt64(cached),0)*p.alt_in + cached*if(cached=0,p.alt_in,p.alt_cache) + output*p.alt_out AS trial
    FROM ledger g LEFT JOIN prices p ON model=p.priced_model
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
