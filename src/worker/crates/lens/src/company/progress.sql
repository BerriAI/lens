WITH captures AS (
    SELECT hex(SHA256(concat(TeamId,char(0),ApiKeyHash,char(0),TraceId))) AS ref,
           toUnixTimestamp64Milli(toDateTime64(EndTs,3)) AS updated
    FROM agent_traces_by_key FINAL
    WHERE EndTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR TeamId={team:String})
      AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
      AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),AgentNames)
), completed AS (
    SELECT TraceRef, LastActivityMs, Category, AnalyzedAt
    FROM lens_company_work FINAL
    WHERE Revision={revision:UInt64} AND LastActivityMs >= toUnixTimestamp64Milli(toDateTime64({start:String},3,'UTC'))
      AND StartTs < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
), session_status AS (
    SELECT c.ref, c.updated, w.Category AS category, w.AnalyzedAt AS analyzed,
           w.AnalyzedAt > toDateTime64(0,3) AS done,
           has({sample:Array(String)},c.ref) AS sampled,
           c.updated < {since:Int64} AND NOT sampled AS history,
           c.updated >= toUnixTimestamp64Milli(toDateTime64(now() - INTERVAL 30 MINUTE,3))
             AND (NOT sampled OR c.ref IN (
                 SELECT TraceRef FROM lens_company_work WHERE Revision={revision:UInt64} AND TraceRef IN {sample:Array(String)}
             )) AS active
    FROM captures c LEFT JOIN completed w ON c.ref=w.TraceRef AND c.updated=w.LastActivityMs
)
SELECT countIf(done AND notEmpty(category)) AS categorized, countIf(done AND empty(category)) AS no_content,
       countIf(NOT done AND history) AS excluded, countIf(NOT done AND NOT history AND active) AS waiting_idle,
       countIf(NOT done AND NOT history AND NOT active) AS queued,
       countIf(done AND analyzed >= now()-INTERVAL 10 MINUTE) AS recent,
       uniqExactIf(toStartOfMinute(analyzed),done AND analyzed>=now()-INTERVAL 10 MINUTE) AS active_minutes,
       toUnixTimestamp(maxIf(analyzed,done)) AS last_completed
FROM session_status
SETTINGS output_format_json_quote_64bit_integers=0, join_use_nulls=0
