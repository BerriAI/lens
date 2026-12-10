, pending AS (
    SELECT team, owner_key, id, started, ended
    FROM captures
    WHERE work_session AND ref NOT IN (SELECT TraceRef FROM lens_company_work FINAL WHERE Revision={revision:UInt64} AND notEmpty(Category))
      AND ({modeled:UInt8}=0 OR (ref,toUnixTimestamp64Milli(toDateTime64(ended,3))) NOT IN (
          SELECT TraceRef, LastActivityMs FROM lens_company_work FINAL WHERE Revision={revision:UInt64}))
), /*WORK_TEXT*/
SELECT uniqExact((TeamId, ApiKeyHash, TraceId)) AS sessions
FROM (
    SELECT TeamId, ApiKeyHash, TraceId, SpanId
    FROM lens_visible_spans
    WHERE (TeamId,ApiKeyHash,TraceId) IN (SELECT team,owner_key,id FROM pending)
      AND Timestamp BETWEEN (SELECT min(started) FROM pending) AND (SELECT max(ended) FROM pending)
    GROUP BY TeamId, ApiKeyHash, TraceId, SpanId
    HAVING argMax(notEmpty(workExcerpt(Input,Output,ObservationType)), EngineReceivedMs)
)
SETTINGS output_format_json_quote_64bit_integers=0
