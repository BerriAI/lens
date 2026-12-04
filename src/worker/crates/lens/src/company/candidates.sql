SELECT
    hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS reference,
    TraceId AS id, TeamId AS team, ApiKeyHash AS owner_key,
    toUnixTimestamp64Milli(toDateTime64(StartTs,3)) AS started,
    toUnixTimestamp64Milli(toDateTime64(EndTs,3)) AS updated
FROM agent_traces_by_key FINAL
WHERE EndTs >= fromUnixTimestamp64Milli({since:Int64})
  AND EndTs < now() - INTERVAL 30 MINUTE
  AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
  AND (updated,reference)>({after_ms:Int64},{after_ref:String})
  AND (reference, updated) NOT IN
      (SELECT TraceRef, LastActivityMs FROM lens_company_work FINAL WHERE Revision = {revision:UInt64})
ORDER BY updated, reference
LIMIT 48
