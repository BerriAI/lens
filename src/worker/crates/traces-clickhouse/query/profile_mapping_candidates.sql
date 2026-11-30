SELECT team_id, api_key_hash, trace_id, user_ids, start_ms, input_preview
FROM (
    SELECT spans.TeamId AS team_id, spans.ApiKeyHash AS api_key_hash, spans.TraceId AS trace_id,
           runs.user_ids AS user_ids, runs.start_ms AS start_ms,
           substringUTF8(spans.input_preview, 1, 1500) AS input_preview
    FROM spans
    INNER JOIN runs ON spans.TeamId = runs.TeamId AND spans.ApiKeyHash = runs.ApiKeyHash
                   AND spans.TraceId = runs.TraceId
    WHERE trimBoth(spans.input_preview) != ''
    ORDER BY start_ms DESC, team_id, api_key_hash, trace_id
    LIMIT {map_size:UInt32}
)
WHERE (team_id, api_key_hash, trace_id) NOT IN (
    SELECT arrayJoin(arrayZip({team_ids:Array(String)}, {api_key_hashes:Array(String)}, {trace_ids:Array(String)}))
)
ORDER BY start_ms DESC, team_id, api_key_hash, trace_id
LIMIT {limit:UInt32}
