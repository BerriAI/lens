SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS reference
FROM (SELECT * FROM lens_visible_runs SETTINGS final=1)
WHERE EndTs BETWEEN now() - INTERVAL 30 DAY AND now64(9)
  AND /*WORK_SESSION*/
  AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
ORDER BY EndTs DESC, reference
LIMIT {limit:UInt64}
