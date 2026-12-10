, page AS (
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
SELECT page.* EXCEPT (models),
       arrayDistinct(arrayConcat(arrayFilter(m -> NOT has(identities.qualified_models, m), page.models), identities.model_labels)) AS models,
       identities.agent_names AS agent_names, identities.agent_count AS agent_count,
       identities.frameworks AS frameworks,
       identities.key_alias AS key_alias,
       if(page.user_id != '' AND page.user_id = identities.owner_user_id, identities.user_email, '') AS user_email
FROM page
LEFT JOIN (
    SELECT TeamId, ApiKeyHash, TraceId,
           arraySort(groupUniqArrayIf(AgentName, AgentName != '')) AS agent_names,
           arraySort(groupUniqArrayIf(TraceFramework, TraceFramework != '')) AS frameworks,
           groupUniqArrayIf(toString(Model), Model != TraceModelLabel) AS qualified_models,
           groupUniqArrayIf(TraceModelLabel, Model != TraceModelLabel) AS model_labels,
           uniqExactIf(if(AgentName = '', SpanName, AgentName), ObservationType = 'agent') AS agent_count,
           argMaxIf(KeyAlias, tuple(Timestamp, KeyAlias), KeyAlias != '') AS key_alias,
           argMaxIf(UserEmail, tuple(Timestamp, UserEmail, UserId), UserEmail != '') AS user_email,
           argMaxIf(UserId, tuple(Timestamp, UserEmail, UserId), UserEmail != '') AS owner_user_id
    FROM lens_visible_spans
    WHERE Timestamp >= fromUnixTimestamp64Milli({start_ms:Int64})
      AND (TeamId, ApiKeyHash, TraceId) IN (SELECT TeamId, ApiKeyHash, TraceId FROM ranked)
      AND ({all_teams:UInt8} = 1 OR ({user_id:String} != '' AND UserId = {user_id:String})
           OR has({team_ids:Array(String)}, TeamId))
    GROUP BY TeamId, ApiKeyHash, TraceId
) AS identities
ON page.team_id = identities.TeamId AND page.api_key_hash = identities.ApiKeyHash
   AND page.trace_id = identities.TraceId
ORDER BY if({by_last_activity:UInt8} = 1, page.start_ms + page.duration_ms, page.start_ms) DESC, page.trace_ref DESC
