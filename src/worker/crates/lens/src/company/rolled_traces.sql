, billed AS (
    SELECT Trace AS raw, 1 AS billed, sum(ifNull(Spend,0)) AS spend, sum(Calls) AS l_calls, sum(Priced) AS priced,
           sum(PromptTokens) AS l_input, sum(CompletionTokens) AS l_output, sum(CacheReadTokens) AS cached
    FROM lens_company_usage
    WHERE Derived=0 AND Kind='trace' AND Day >= toDate({start:String}) AND Day <= toDate({end:String})
      AND Ended >= toDate({start:String}) AND Started <= toDate({end:String})
      AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR (User={user:String} AND NOT Shared))
    GROUP BY raw
), per_trace AS (
    SELECT team, billed, spend, priced, cached, calls, input, output, analyzed, work, /*FLAGS*/ AS flags
    FROM (
        SELECT toString(c.team) AS team, b.billed AS billed, b.spend AS spend, b.priced AS priced, b.cached AS cached,
               if(billed=1, b.l_calls, c.calls) AS calls, if(billed=1, b.l_input, c.input) AS input, if(billed=1, b.l_output, c.output) AS output,
               c.raw AS ref, c.tools AS tools, c.errors AS errors, c.input AS trace_input, c.output AS trace_output, w.Scores AS scores,
               toUnixTimestamp64Milli(w.AnalyzedAt) AS analyzed,
               multiIf(notEmpty(w.Category), w.Category, {modeled:UInt8}=1 AND analyzed>0, 'Not classified', 'Awaiting analysis') AS work
        FROM captures c
        LEFT JOIN (SELECT toFixedString(unhex(TraceRef),32) AS raw, Category, Scores, AnalyzedAt
                   FROM lens_company_work FINAL WHERE Revision={revision:UInt64}) AS w ON c.raw=w.raw
        LEFT JOIN billed b ON c.raw=b.raw
        WHERE b.billed=1 OR (c.started >= toDateTime({start:String},'UTC') AND c.started < toDateTime({end:String},'UTC') + INTERVAL 1 DAY)
    )
), folded AS (
    SELECT team, work, flags, sum(spend) AS spend, sum(input) AS input, sum(output) AS output, sum(cached) AS cached,
           sum(calls) AS calls, sum(priced) AS priced, count() AS sessions, max(analyzed) AS updated
    FROM per_trace GROUP BY team, work, flags
)
SELECT f.1 AS dim, f.2 AS label,
       sum(g.spend) AS spend, sum(g.input) AS input, sum(g.output) AS output, sum(g.cached) AS cached, sum(g.calls) AS calls, sum(g.priced) AS priced,
       sum(g.sessions) AS sessions, sessions AS traces, toUInt64(0) AS users, 0. AS dollars, CAST(([],[]),'Tuple(Array(String),Array(Float64))') AS team_dollars,
       emptyArrayString() AS teams, max(g.updated) AS updated, 0. AS savings, 0. AS metadata_savings
FROM folded AS g ARRAY JOIN arrayConcat([('totals',''),('teams',if(empty(g.team),'Unattributed',g.team)),('work',g.work)], arrayMap(x -> ('signals',x), g.flags)) AS f
GROUP BY dim, label
SETTINGS output_format_json_quote_64bit_integers=0
