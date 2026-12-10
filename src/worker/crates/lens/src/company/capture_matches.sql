, candidate_matches AS (
    SELECT c.ref AS ref, c.id AS id, c.team AS team, c.owner_key AS owner_key,
           c.started AS started, c.ended AS ended, c.calls AS calls,
           c.started < toDateTime({start:String},'UTC') AS crosses_start,
           c.tools AS tools, c.errors AS errors, c.input AS trace_input, c.output AS trace_output,
           w.Scores AS scores, multiIf(NOT c.work_session, 'Not classified', notEmpty(w.Category), w.Category,
               {modeled:UInt8}=1 AND toUnixTimestamp64Milli(w.AnalyzedAt)>0,'Not classified','Awaiting analysis') AS work
    FROM captures AS c
    LEFT JOIN (SELECT TraceRef, Scores, Category, AnalyzedAt FROM lens_company_work FINAL WHERE Revision={revision:UInt64}) AS w
        ON c.ref=w.TraceRef
)
SELECT ref, id, crosses_start
FROM candidate_matches c
WHERE if({kind:String}='work', work={key:String}, has(/*FLAGS*/,{key:String}))
