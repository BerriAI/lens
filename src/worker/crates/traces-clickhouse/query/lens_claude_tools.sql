WITH claude_tools AS (
    SELECT TeamId, ApiKeyHash, TraceId, id,
           anyIf(arguments, arguments != '') AS input,
           anyIf(result, has_result) AS output,
           max(has_result) AS recorded
    FROM (
        SELECT TeamId, ApiKeyHash, TraceId, ToolCallId AS id, Input AS arguments, '' AS result, false AS has_result
        FROM lens_visible_spans
        WHERE TraceId={id:String} AND TeamId={record_team:String}
          AND Timestamp >= parseDateTime64BestEffortOrZero({start_time:String}, 9) - INTERVAL 7 DAY
          AND SpanName = 'claude_code.tool_result' AND ToolCallId != ''
        UNION ALL
        SELECT TeamId, ApiKeyHash, TraceId, JSONExtractString(entry, 'id') AS id, '' AS arguments,
               JSONExtractString(entry, 'content') AS result, true AS has_result
        FROM lens_visible_spans
        ARRAY JOIN JSONExtractArrayRaw(Output, 'tool_results') AS entry
        WHERE TraceId={id:String} AND TeamId={record_team:String}
          AND Timestamp >= parseDateTime64BestEffortOrZero({start_time:String}, 9) - INTERVAL 7 DAY
          AND SpanName = 'claude_code.api_request_body'
    )
    WHERE id != ''
    GROUP BY TeamId, ApiKeyHash, TraceId, id
), content_spans AS (
    SELECT span.* EXCEPT (Input, Output),
           if(span.Input = '', tool.input, span.Input) AS Input,
           multiIf(span.Output != '', span.Output,
                   tool.recorded, tool.output,
                   span.Framework = 'claude-code' AND span.ObservationType = 'tool'
                       AND NOT has(span.`Events.Name`, 'tool.output'),
                   '[not captured: Claude Code did not export this tool''s output]',
                   '') AS Output
    FROM lens_visible_spans AS span
    LEFT JOIN claude_tools AS tool ON span.Framework = 'claude-code' AND span.ObservationType = 'tool'
        AND span.ToolCallId != '' AND tool.id = span.ToolCallId
        AND tool.TeamId = span.TeamId AND tool.ApiKeyHash = span.ApiKeyHash AND tool.TraceId = span.TraceId
    WHERE span.TraceId={id:String} AND span.TeamId={record_team:String}
      AND span.Timestamp >= parseDateTime64BestEffortOrZero({start_time:String}, 9) - INTERVAL 7 DAY
)
