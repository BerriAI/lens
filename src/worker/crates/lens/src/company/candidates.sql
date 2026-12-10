WITH hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS reference,
     has({sample:Array(String)}, reference) AS sampled
SELECT reference, sampled,
    TraceId AS id, TeamId AS team, SpanCount AS spans,
    toUnixTimestamp64Milli(toDateTime64(StartTs,3)) AS started,
    toUnixTimestamp64Milli(toDateTime64(EndTs,3)) AS updated
FROM (SELECT * FROM lens_visible_runs SETTINGS final=1)
WHERE (sampled OR EndTs >= fromUnixTimestamp64Milli({since:Int64}))
  AND (EndTs < now() - INTERVAL 30 MINUTE OR (({modeled:UInt8}=1 OR sampled) AND reference NOT IN (
      SELECT TraceRef FROM lens_company_work
      WHERE Revision={revision:UInt64}
  )))
  AND /*WORK_SESSION*/
  AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
  AND (sampled OR (updated,reference)>({after_ms:Int64},{after_ref:String}))
  AND (reference, updated) NOT IN
      (SELECT TraceRef, LastActivityMs FROM lens_company_work FINAL
       WHERE Revision = {revision:UInt64} AND (LastActivityMs >= {after_ms:Int64} OR TraceRef IN {sample:Array(String)}))
ORDER BY sampled DESC, updated, reference
LIMIT {limit:UInt64}
