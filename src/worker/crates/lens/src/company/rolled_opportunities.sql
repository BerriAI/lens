WITH work AS (
    SELECT toFixedString(unhex(TraceRef),32) AS raw, Routine AS routine, Offline AS offline
    FROM lens_company_work FINAL WHERE Revision={revision:UInt64} AND (Routine OR Offline)
), hints AS (
    SELECT toFixedString(unhex(TraceRef),32) AS raw, InputHints FROM lens_company_work FINAL WHERE notEmpty(InputHints)
), billed AS (
    SELECT Trace AS raw, toString(TeamId) AS team, User AS user, toString(Model) AS model, Calls AS calls, Priced AS priced, ifNull(Spend,0) AS spend,
           PromptTokens AS input, CompletionTokens AS output, CacheReadTokens AS cached, FailedSpend AS failed_cost,
           toInt64(0) AS cache_candidate, toInt64(0) AS page_candidate
    FROM lens_company_usage
    WHERE Derived=0 AND Kind='ledger' AND Day >= toDate({start:String}) AND Day <= toDate({end:String})
      AND Ended >= toDate({start:String}) AND Started <= toDate({end:String})
      AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR (User={user:String} AND NOT Shared))
      AND (FailedSpend>0 OR Trace IN (SELECT raw FROM work)) AND Trace NOT IN (SELECT raw FROM hints)
    UNION ALL
    SELECT l.Trace AS raw, toString(l.TeamId) AS team, l.User AS user, toString(l.Model) AS model, count() AS calls, count(l.Spend) AS priced, sum(ifNull(l.Spend,0)) AS spend,
           sum(l.PromptTokens) AS input, sum(l.CompletionTokens) AS output, sum(l.CacheReadTokens) AS cached, sumIf(ifNull(l.Spend,0),l.Failed) AS failed_cost,
           sum(greatest(toInt64(least(h.InputHints[l.ResponseId][1],l.PromptTokens))-l.CacheReadTokens,0)) AS cache_candidate,
           sum(greatest(toInt64(least(h.InputHints[l.ResponseId][2],l.PromptTokens))-l.CacheReadTokens,0)) AS page_candidate
    FROM lens_company_usage AS l INNER JOIN hints AS h ON l.Trace=h.raw
    WHERE l.Derived=0 AND l.Kind='linked' AND l.Day >= toDate({start:String}) AND l.Day <= toDate({end:String})
      AND l.Ended >= toDate({start:String}) AND l.Started <= toDate({end:String})
      AND (empty({team:String}) OR l.TeamId={team:String}) AND (empty({user:String}) OR (l.User={user:String} AND NOT l.Shared))
    GROUP BY l.Trace, l.TeamId, l.User, l.Day, l.Model
), prices AS (
    SELECT p.1 AS priced_model, p.2 AS unit, p.3 AS cache_read, p.4 AS batch_in, p.5 AS batch_out,
           p.6 AS alt, p.7 AS alt_in, p.8 AS alt_out, p.9 AS alt_cache
    FROM (SELECT arrayJoin(JSONExtract({prices:String},
        'Array(Tuple(String,Nullable(Float64),Nullable(Float64),Nullable(Float64),Nullable(Float64),String,Nullable(Float64),Nullable(Float64),Nullable(Float64)))')) AS p)
), joined AS (
    SELECT b.raw AS raw, b.team AS team, b.user AS user, b.model AS model, b.spend AS spend, b.cached AS cached,
           b.failed_cost AS failed_cost, b.cache_candidate AS cache_candidate, b.page_candidate AS page_candidate,
           w.routine AS routine, w.offline AS offline, p.unit AS unit, p.cache_read AS cache_read, p.alt AS alt,
           b.spend>0 AS eligible, eligible AND b.priced=b.calls AS exact,
           b.input*p.batch_in + b.output*p.batch_out AS batch_cost,
           greatest(toInt64(b.input)-toInt64(b.cached),0)*p.alt_in + b.cached*if(b.cached=0,p.alt_in,p.alt_cache) + b.output*p.alt_out AS trial
    FROM billed b LEFT JOIN work w ON b.raw=w.raw LEFT JOIN prices p ON b.model=p.priced_model
), scored AS (
    SELECT raw, team, user,
           if(eligible AND failed_cost>0, failed_cost, 0.) AS s_failures,
           if(exact AND isNotNull(unit) AND page_candidate>0, least(assumeNotNull(unit)*page_candidate, spend), 0.) AS s_pages,
           if(exact AND cache_candidate>0 AND position(model,'gpt')>0 AND isNotNull(unit) AND isNotNull(cache_read) AND unit>cache_read,
              least(assumeNotNull(unit-cache_read)*cache_candidate, spend), 0.) AS s_cache,
           if(exact AND offline AND isNotNull(batch_cost) AND batch_cost<spend, spend-assumeNotNull(batch_cost), 0.) AS s_batch,
           if(exact AND routine AND notEmpty(alt) AND alt!=model AND isNotNull(trial) AND trial<spend, spend-assumeNotNull(trial), 0.) AS s_model,
           greatest(s_failures, s_pages, s_cache) AS metadata_best, greatest(metadata_best, s_batch, s_model) AS best, alt
    FROM joined
)
SELECT f.1 AS dim, f.2 AS label, 0. AS spend, toUInt64(0) AS input, toUInt64(0) AS output, toUInt64(0) AS cached, toUInt64(0) AS calls, toUInt64(0) AS priced,
       toUInt64(0) AS sessions, uniqExactIf(raw, dim='opportunities') AS traces, uniqExactIf(user, dim='opportunities') AS users,
       sum(f.3) AS dollars, sumMapIf([team],[f.3],dim='opportunities') AS team_dollars, emptyArrayString() AS teams,
       toInt64(0) AS updated, sumIf(best, dim='totals') AS savings, sumIf(metadata_best, dim='totals') AS metadata_savings
FROM scored ARRAY JOIN arrayConcat([('totals','',0.)],
    arrayFilter(x -> x.3>0, [('opportunities','failures',s_failures),('opportunities','pages',s_pages),('opportunities','cache',s_cache),
                             ('opportunities','batch',s_batch),('opportunities',concat('model:',alt),s_model)])) AS f
WHERE best>0
GROUP BY dim, label
SETTINGS output_format_json_quote_64bit_integers=0
