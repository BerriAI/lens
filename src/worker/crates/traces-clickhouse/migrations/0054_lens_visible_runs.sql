CREATE VIEW IF NOT EXISTS {database}.lens_visible_runs SQL SECURITY INVOKER AS
WITH internal AS (
    SELECT DISTINCT TeamId, ApiKeyHash, TraceId FROM {database}.otel_traces WHERE IsLensInternalCall
)
SELECT TeamId, ApiKeyHash, TraceId, UserIds, StartTs, EndTs, ServiceName, RootName, RootInput,
       RootStatus, SpanCount, AgentCount, LlmCount, IdentifiedLlmCount, ToolCount, ErrorCount,
       InputTokens, OutputTokens, Models, AgentNames, RequestIds
FROM (
    SELECT * FROM {database}.agent_traces_by_key WHERE NOT {merged:Bool}
    UNION ALL
    SELECT * FROM {database}.agent_traces_by_key FINAL WHERE {merged:Bool}
)
WHERE (TeamId, ApiKeyHash, TraceId) NOT IN (SELECT TeamId, ApiKeyHash, TraceId FROM internal)
UNION ALL
SELECT TeamId, ApiKeyHash, TraceId, groupUniqArray(UserId),
       min(Timestamp), max(Timestamp + toIntervalNanosecond(Duration)), any(ServiceName),
       anyLastIf(toNullable(SpanName), ParentSpanId = ''), anyLastIf(toNullable(InputPreview), ParentSpanId = ''),
       anyLastIf(toNullable(StatusCode), ParentSpanId = ''), count(), countIf(ObservationType = 'agent'),
       countIf(ObservationType = 'llm'), countIf(ObservationType = 'llm' AND LiteLLMRequestId != ''),
       countIf(ObservationType = 'tool'), countIf(StatusCode = 'STATUS_CODE_ERROR'), sum(InputTokens), sum(OutputTokens),
       groupUniqArrayIf(toString(Model), Model != ''), groupUniqArrayIf(SpanName, ObservationType = 'agent'),
       groupArrayIf(LiteLLMRequestId, ObservationType = 'llm' OR LiteLLMRequestId != '')
FROM {database}.lens_visible_spans
WHERE (TeamId, ApiKeyHash, TraceId) IN (SELECT * FROM internal)
GROUP BY TeamId, ApiKeyHash, TraceId
