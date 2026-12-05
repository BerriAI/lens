WITH visible AS (
    SELECT * FROM agent_traces_by_key
    WHERE {all_teams:UInt8} = 1
       OR ({user_id:String} != '' AND UserIds = [{user_id:String}])
       OR has({team_ids:Array(String)}, TeamId)
), ranked AS (
SELECT TeamId, ApiKeyHash, TraceId, min(StartTs) AS started
FROM visible
WHERE TraceId IN {trace_ids:Array(String)}
  AND hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) IN {trace_refs:Array(String)}
GROUP BY TeamId, ApiKeyHash, TraceId
), floor AS (
    SELECT min(started) AS since FROM ranked
