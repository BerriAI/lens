SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS reference
FROM agent_traces_by_key FINAL
WHERE EndTs >= now() - INTERVAL 30 DAY AND EndTs < now() - INTERVAL 30 MINUTE
  AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
ORDER BY EndTs DESC, reference
LIMIT {limit:UInt64}
