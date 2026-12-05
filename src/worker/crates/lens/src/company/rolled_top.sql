WITH ranked AS (
    SELECT Trace AS raw, sum(ifNull(Spend,0)) AS spend
    FROM lens_company_usage
    WHERE Derived=0 AND Kind='trace' AND Day >= toDate({start:String}) AND Day <= toDate({end:String})
      AND Ended >= toDate({start:String}) AND Started <= toDate({end:String})
      AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR (User={user:String} AND NOT Shared))
    GROUP BY raw ORDER BY spend DESC, raw LIMIT {top_limit:UInt64}
)
SELECT hex(b.raw) AS ref, c.id AS id, c.title AS title,
       multiIf(notEmpty(w.Category), w.Category, {modeled:UInt8}=1 AND toUnixTimestamp64Milli(w.AnalyzedAt)>0, 'Not classified', 'Awaiting analysis') AS work,
       b.model AS model, b.spend AS spend, b.input AS input, b.output AS output, b.cached AS cached, b.calls AS calls, b.priced AS priced, toUInt64(1) AS sessions
FROM (
    SELECT Trace AS raw, arrayStringConcat(arraySort(groupUniqArray(toString(Model))), ', ') AS model,
           sum(ifNull(Spend,0)) AS spend, sum(PromptTokens) AS input, sum(CompletionTokens) AS output, sum(CacheReadTokens) AS cached,
           sum(Calls) AS calls, sum(Priced) AS priced
    FROM lens_company_usage
    WHERE Derived=0 AND Kind='ledger' AND Day >= toDate({start:String}) AND Day <= toDate({end:String})
      AND Ended >= toDate({start:String}) AND Started <= toDate({end:String})
      AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR (User={user:String} AND NOT Shared))
      AND Trace IN (SELECT raw FROM ranked)
    GROUP BY raw
) AS b
INNER JOIN (
    SELECT SHA256(concat(TeamId,char(0),ApiKeyHash,char(0),TraceId)) AS raw, TraceId AS id, ifNull(RootName,'') AS title
    FROM agent_traces_by_key FINAL
    WHERE EndTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR TeamId={team:String})
      AND raw IN (SELECT raw FROM ranked)
) AS c ON b.raw=c.raw
LEFT JOIN (SELECT toFixedString(unhex(TraceRef),32) AS raw, Category, AnalyzedAt
           FROM lens_company_work FINAL WHERE Revision={revision:UInt64} AND raw IN (SELECT raw FROM ranked)) AS w ON b.raw=w.raw
ORDER BY spend DESC, ref
SETTINGS output_format_json_quote_64bit_integers=0
