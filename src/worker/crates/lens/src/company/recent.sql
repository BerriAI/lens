SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS reference
FROM agent_traces_by_key FINAL
WHERE EndTs BETWEEN now() - INTERVAL 30 DAY AND now64(9)
  AND /*WORK_SESSION*/
  AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
ORDER BY EndTs DESC, reference
LIMIT {limit:UInt64}
