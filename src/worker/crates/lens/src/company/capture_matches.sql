, candidate_matches AS (
    SELECT c.ref AS ref, c.id AS id, c.started_ms AS started,
           c.started < toDateTime({start:String},'UTC') AS crosses_start,
           c.tools AS tools, c.errors AS errors, c.input AS trace_input, c.output AS trace_output,
           w.Scores AS scores, multiIf(notEmpty(w.Category), w.Category,
               {modeled:UInt8}=1 AND toUnixTimestamp64Milli(w.AnalyzedAt)>0,'Not classified','Awaiting analysis') AS work
    FROM captures AS c
    LEFT JOIN (SELECT TraceRef, Scores, Category, AnalyzedAt FROM lens_company_work FINAL WHERE Revision={revision:UInt64}) AS w
        ON c.ref=w.TraceRef
)
SELECT ref, id, crosses_start
FROM candidate_matches
WHERE if({kind:String}='work', work={key:String}, has(/*FLAGS*/,{key:String}))
ORDER BY started DESC, ref LIMIT {limit:UInt64} OFFSET {offset:UInt64}
SETTINGS output_format_json_quote_64bit_integers=0
