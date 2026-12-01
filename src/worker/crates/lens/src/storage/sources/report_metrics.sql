, report_spans AS (
    SELECT o.TeamId, o.ApiKeyHash, o.TraceId, o.SpanId, o.ParentSpanId,
           o.ObservationType, o.SpanName,
           coalesce(nullIf(o.SpanAttributes['gen_ai.tool.name'], ''),
                    nullIf(o.SpanAttributes['tool_name'], ''), o.SpanName) AS tool,
           o.StatusCode, o.Timestamp, o.InputTokens, o.OutputTokens,
           recorded_profile(o.SpanAttributes, o.ResourceAttributes) AS recorded,
           if(o.SpanName = 'claude_code.llm_request' AND o.Framework IN ('claude-code', 'claude-agent-sdk'),
              accurateCastOrNull(trim(o.SpanAttributes['cache_read_tokens']), 'UInt32'), NULL) AS cache_read,
           if(o.SpanName = 'claude_code.llm_request' AND o.Framework IN ('claude-code', 'claude-agent-sdk'),
              accurateCastOrNull(trim(o.SpanAttributes['cache_creation_tokens']), 'UInt32'), NULL) AS cache_write
    FROM otel_traces AS o
    WHERE o.Timestamp >= fromUnixTimestamp64Milli(toInt64({start:UInt64})) - INTERVAL 7 DAY
      AND o.Timestamp < fromUnixTimestamp64Milli(toInt64({end:UInt64}))
      AND (o.TeamId, o.TraceId, hex(SHA256(concat(o.TeamId, char(0), o.ApiKeyHash, char(0), o.TraceId))))
          IN (SELECT team_id, trace_id, trace_ref FROM selected_candidates)
    ORDER BY o.EngineReceivedMs DESC, o.Timestamp DESC, o.Duration DESC
    LIMIT 1 BY o.TeamId, o.ApiKeyHash, o.TraceId, o.SpanId
), report_tools AS (
    SELECT TeamId, ApiKeyHash, TraceId,
           countIf(previous_failed AND previous_tool = tool) AS retry_candidates
    FROM (
        SELECT *,
               lagInFrame(StatusCode = 'STATUS_CODE_ERROR') OVER tool_order AS previous_failed,
               lagInFrame(tool) OVER tool_order AS previous_tool
        FROM report_spans
        WHERE ObservationType = 'tool'
        WINDOW tool_order AS (
            PARTITION BY TeamId, ApiKeyHash, TraceId, ParentSpanId ORDER BY Timestamp, SpanId
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        )
    )
    GROUP BY TeamId, ApiKeyHash, TraceId
), direct_spend AS (
    SELECT team_id AS TeamId, api_key AS ApiKeyHash, trace_id AS TraceId,
           sumOrNullIf(spend, isNotNull(spend) AND isFinite(spend)) AS cost,
           sumIf(prompt_tokens, measured_cache) AS cache_input,
           sumIf(cache_read_tokens, measured_cache) AS cache_read,
           sumIf(cache_write_tokens, measured_cache) AS cache_write
    FROM (
        SELECT *,
               NOT cache_hit AND prompt_tokens > 0 AND
               toUInt64(cache_read_tokens) + toUInt64(cache_write_tokens) <= prompt_tokens AND
               (cache_read_tokens > 0 OR cache_write_tokens > 0
                OR JSONExtractRaw(metadata, 'usage_object', 'prompt_tokens_details', 'cached_tokens') NOT IN ('', 'null')
                OR JSONExtractRaw(metadata, 'usage_object', 'cache_read_input_tokens') NOT IN ('', 'null')) AS measured_cache
        FROM spend_logs FINAL
        WHERE start_time >= fromUnixTimestamp64Milli(toInt64({start:UInt64})) - INTERVAL 7 DAY
          AND start_time < fromUnixTimestamp64Milli(toInt64({end:UInt64}))
          AND (team_id, trace_id, hex(SHA256(concat(team_id, char(0), api_key, char(0), trace_id))))
              IN (SELECT team_id, trace_id, trace_ref FROM selected_candidates)
    )
    GROUP BY team_id, api_key, trace_id
), trace_metrics AS (
    SELECT TeamId, ApiKeyHash, TraceId,
           countIf(ParentSpanId = '') > 0 AS root_seen,
           countIf(ObservationType = 'llm') AS model_spans,
           countIf(ObservationType = 'llm' AND (InputTokens > 0 OR OutputTokens > 0)) AS model_spans_with_tokens,
           countIf(ObservationType = 'tool') AS tool_calls,
           countIf(ObservationType = 'tool' AND StatusCode = 'STATUS_CODE_ERROR') AS tool_failures,
           sumIf(InputTokens, ObservationType = 'llm') AS input_tokens,
           sumIf(OutputTokens, ObservationType = 'llm') AS output_tokens,
           sumIf(InputTokens, cache_measured) AS cache_input,
           sumIf(ifNull(cache_read, 0), cache_measured) AS cache_read,
           sumIf(ifNull(cache_write, 0), cache_measured) AS cache_write,
           argMinIf(recorded, tuple(ParentSpanId != '', Timestamp, SpanId), recorded != '') AS profile
    FROM (
        SELECT *, (isNotNull(cache_read) OR isNotNull(cache_write)) AND InputTokens > 0
                  AND toUInt64(ifNull(cache_read, 0)) + toUInt64(ifNull(cache_write, 0)) <= InputTokens AS cache_measured
        FROM report_spans
    )
    GROUP BY TeamId, ApiKeyHash, TraceId
), by_workstream AS (
    SELECT if(m.profile = '', 'Unclassified', m.profile) AS profile,
           count() AS traces, countIf(m.root_seen) AS traces_with_root,
           sum(m.model_spans) AS model_spans, sum(m.model_spans_with_tokens) AS model_spans_with_tokens,
           sum(m.tool_calls) AS tool_calls, sum(m.tool_failures) AS tool_failures,
           sum(t.retry_candidates) AS tool_retry_candidates,
           sum(m.input_tokens) AS input_tokens, sum(m.output_tokens) AS output_tokens,
           sum(if(m.cache_input > 0, m.cache_input, s.cache_input)) AS prompt_cache_input_tokens,
           sum(if(m.cache_input > 0, m.cache_read, s.cache_read)) AS prompt_cache_read_tokens,
           sum(if(m.cache_input > 0, m.cache_write, s.cache_write)) AS prompt_cache_write_tokens,
           sumOrNull(s.cost) AS spend, count(s.cost) AS traces_with_spend
    FROM trace_metrics AS m
    LEFT JOIN direct_spend AS s USING (TeamId, ApiKeyHash, TraceId)
    LEFT JOIN report_tools AS t USING (TeamId, ApiKeyHash, TraceId)
    GROUP BY profile
)
SELECT sum(w.traces) AS traces, sum(w.traces_with_root) AS traces_with_root,
       sum(w.model_spans) AS model_spans, sum(w.model_spans_with_tokens) AS model_spans_with_tokens,
       sum(w.tool_calls) AS tool_calls, sum(w.tool_failures) AS tool_failures,
       sum(w.tool_retry_candidates) AS tool_retry_candidates,
       sum(w.input_tokens) AS input_tokens, sum(w.output_tokens) AS output_tokens,
       sum(w.prompt_cache_input_tokens) AS prompt_cache_input_tokens,
       sum(w.prompt_cache_read_tokens) AS prompt_cache_read_tokens,
       sum(w.prompt_cache_write_tokens) AS prompt_cache_write_tokens,
       sumOrNull(w.spend) AS recorded_spend_usd, sum(w.traces_with_spend) AS traces_with_spend,
       groupArray(CAST((w.profile, w.traces, w.input_tokens + w.output_tokens, w.spend),
          'Tuple(name String, traces UInt64, tokens UInt64, spend Nullable(Float64))')) AS workstreams
FROM by_workstream AS w
