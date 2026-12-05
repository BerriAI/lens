WITH visible AS (
    SELECT * FROM agent_traces_by_key
    WHERE {all_teams:UInt8} = 1
       OR ({user_id:String} != '' AND UserIds = [{user_id:String}])
       OR has({team_ids:Array(String)}, TeamId)
), ranked AS (
SELECT TeamId, ApiKeyHash, TraceId, hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS trace_ref
FROM visible
WHERE ({agent:String} = '' OR (TeamId, ApiKeyHash, TraceId) IN (
      SELECT TeamId, ApiKeyHash, TraceId FROM otel_traces
      WHERE AgentName = {agent:String}
        AND Timestamp >= fromUnixTimestamp64Milli({start_ms:Int64})
  ))
  AND (TeamId, ApiKeyHash, TraceId) NOT IN (SELECT TeamId, ApiKeyHash, TraceId FROM lens_eval_traces
      WHERE ({all_teams:UInt8} = 1
             OR ({user_id:String} != '' AND has(UserIds, {user_id:String}))
             OR has({team_ids:Array(String)}, TeamId))
      GROUP BY TeamId, ApiKeyHash, TraceId
      HAVING min(StartTs) >= fromUnixTimestamp64Milli({start_ms:Int64}))
  AND (TeamId, ApiKeyHash, TraceId) NOT IN (
      SELECT TeamId, ApiKeyHash, TraceId FROM otel_traces
      WHERE ObservationType = 'llm'
        AND Timestamp >= fromUnixTimestamp64Milli({start_ms:Int64})
      GROUP BY TeamId, ApiKeyHash, TraceId
      HAVING countIf(NOT arrayExists(key -> startsWith(key, 'litellm_request:'), CallKeys)) = 0
         AND countIf((TeamId, ApiKeyHash, LiteLLMRequestId) NOT IN (
             SELECT TeamId, ApiKeyHash, LiteLLMRequestId FROM otel_traces
             WHERE ObservationType = 'llm' AND LiteLLMRequestId != ''
               AND CallEvidence = 'complete'
               AND NOT arrayExists(key -> startsWith(key, 'litellm_request:'), CallKeys)
               AND Timestamp >= fromUnixTimestamp64Milli({start_ms:Int64}))) = 0)
GROUP BY TeamId, ApiKeyHash, TraceId
HAVING min(StartTs) >= fromUnixTimestamp64Milli({start_ms:Int64})
   AND min(StartTs) < fromUnixTimestamp64Milli({end_ms:Int64})
   AND ({include_internal:UInt8} = 1 OR sum(LlmCount) + sum(ToolCount) > 0)
   AND ({cursor_ms:Int64} = 0 OR (if({by_last_activity:UInt8} = 1, toUnixTimestamp64Milli(max(EndTs)), toUnixTimestamp64Milli(min(StartTs))), trace_ref)
        < ({cursor_ms:Int64}, {cursor_trace_id:String}))
ORDER BY if({by_last_activity:UInt8} = 1, toUnixTimestamp64Milli(max(EndTs)), toUnixTimestamp64Milli(min(StartTs))) DESC, trace_ref DESC
LIMIT {limit:UInt32}
), page AS (
SELECT TraceId AS trace_id,
       hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS trace_ref,
       if(length(groupUniqArrayArray(UserIds)) = 1, arrayElement(groupUniqArrayArray(UserIds), 1), '') AS user_id, TeamId AS team_id, ApiKeyHash AS api_key_hash,
       ifNull(any(RootName), '') AS name, any(ServiceName) AS service,
       ifNull(any(RootInput), '') AS input_preview, ifNull(any(RootStatus), '') AS status,
       toUnixTimestamp64Milli(min(StartTs)) AS start_ms,
       dateDiff('millisecond', min(StartTs), max(EndTs)) AS duration_ms,
       sum(SpanCount) AS span_count,
       sum(AgentCount) AS agent_invocations,
       sum(LlmCount) AS llm_calls, sum(ToolCount) AS tool_calls,
       sum(InputTokens) AS input_tokens, sum(OutputTokens) AS output_tokens,
       groupUniqArrayArray(Models) AS models, sum(ErrorCount) AS error_count,
       arrayDistinct(if(sum(IdentifiedLlmCount) != sum(LlmCount),
                        arrayConcat(groupArrayArray(RequestIds), ['']),
                        groupArrayArray(RequestIds))) AS request_ids
FROM visible
WHERE (TeamId, ApiKeyHash, TraceId) IN (SELECT TeamId, ApiKeyHash, TraceId FROM ranked)
GROUP BY TeamId, ApiKeyHash, TraceId
)
SELECT page.*,
       identities.agent_names AS agent_names, identities.agent_count AS agent_count,
       identities.frameworks AS frameworks,
       identities.key_alias AS key_alias,
       if(page.user_id != '' AND page.user_id = identities.owner_user_id, identities.user_email, '') AS user_email
FROM page
LEFT JOIN (
    SELECT TeamId, ApiKeyHash, TraceId,
           arraySort(groupUniqArrayIf(AgentName, AgentName != '')) AS agent_names,
           arraySort(groupUniqArrayIf(toString(Framework), Framework != '')) AS frameworks,
           uniqExactIf(if(AgentName = '', SpanName, AgentName), ObservationType = 'agent') AS agent_count,
           argMaxIf(KeyAlias, tuple(Timestamp, KeyAlias), KeyAlias != '') AS key_alias,
           argMaxIf(UserEmail, tuple(Timestamp, UserEmail, UserId), UserEmail != '') AS user_email,
           argMaxIf(UserId, tuple(Timestamp, UserEmail, UserId), UserEmail != '') AS owner_user_id
    FROM otel_traces
    WHERE Timestamp >= fromUnixTimestamp64Milli({start_ms:Int64})
      AND (TeamId, ApiKeyHash, TraceId) IN (SELECT TeamId, ApiKeyHash, TraceId FROM ranked)
      AND ({all_teams:UInt8} = 1 OR ({user_id:String} != '' AND UserId = {user_id:String})
           OR has({team_ids:Array(String)}, TeamId))
    GROUP BY TeamId, ApiKeyHash, TraceId
) AS identities
ON page.team_id = identities.TeamId AND page.api_key_hash = identities.ApiKeyHash
   AND page.trace_id = identities.TraceId
ORDER BY if({by_last_activity:UInt8} = 1, page.start_ms + page.duration_ms, page.start_ms) DESC, page.trace_ref DESC
