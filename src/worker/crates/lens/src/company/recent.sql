SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS reference
FROM lens_visible_runs(merged=true)
WHERE EndTs BETWEEN now() - INTERVAL 30 DAY AND now64(9)
  AND /*WORK_SESSION*/
  AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
ORDER BY EndTs DESC, reference
LIMIT {limit:UInt64}
