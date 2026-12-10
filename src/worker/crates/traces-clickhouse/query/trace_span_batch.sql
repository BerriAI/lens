SELECT * FROM (
SELECT o.TraceId AS trace_id, o.SpanAttributes['lens.original_trace_id'] AS original_trace_id, o.SpanId AS span_id, o.ParentSpanId AS parent_span_id, o.SpanName AS name,
       o.ObservationType AS type, toUInt8(o.WrapperCandidate) AS wrapper_candidate, o.AgentName AS agent,
       o.TraceFramework AS framework, o.StatusCode AS status,
       substringUTF8(o.StatusMessage, 1, 128) AS status_message,
       lengthUTF8(o.StatusMessage) > 128 AS error_truncated,
       toUnixTimestamp64Nano(o.Timestamp) AS start_ns, o.Duration AS duration_ns,
       o.ServiceName AS service,
       if(o.SpanAttributes['lens.codex.root'] = '1',
          argMaxIf(o.InputPreview, tuple(o.SpanAttributes['lens.codex.prompt_kind'] != 'title', o.EngineReceivedMs), o.InputPreview != '') OVER
              (PARTITION BY o.TeamId, o.ApiKeyHash, o.TraceId, o.SpanId),
          coalesce(nullIf(o.GatewayRequestPreview, ''), o.InputPreview)) AS input_preview, o.ReplyPreview AS reply_preview, o.Model AS model, o.TraceModelLabel AS model_label,
       if(o.ObservationType = 'tool' AND position(o.Output, 'https://github.com/') > 0,
          substring(o.Output, 1, 8192), '') AS tool_output,
       o.GatewayRequestedTools AS requested_tools, o.InputTokens AS input_tokens, o.OutputTokens AS output_tokens,
       if(o.SpanName = 'claude_code.llm_request' AND o.Framework IN ('claude-code', 'claude-agent-sdk'),
          accurateCastOrNull(trim(o.SpanAttributes['cache_read_tokens']), 'UInt32'), NULL) AS cache_read_tokens,
       if(o.SpanName = 'claude_code.llm_request' AND o.Framework IN ('claude-code', 'claude-agent-sdk'),
          accurateCastOrNull(trim(o.SpanAttributes['cache_creation_tokens']), 'UInt32'), NULL) AS cache_write_tokens,
       o.LiteLLMRequestId AS litellm_request_id,
       o.CallKeys AS call_keys, o.CallEvidence AS call_evidence,
       -- Rows written before ToolCallId keep the call id only in their attributes.
       if(o.ToolCallId != '' OR o.ObservationType != 'tool', o.ToolCallId,
          coalesce(nullIf(o.SpanAttributes['gen_ai.tool.call.id'], ''), nullIf(o.SpanAttributes['tool.id'], ''), ''))
          AS tool_call_id,
       o.SpanAttributes['agent.source.type'] AS source_type, o.SpanAttributes['agent.source.url'] AS source_url,
       o.SpanAttributes['lens.config.id'] AS config_id, o.SpanAttributes['lens.config.version'] AS config_version,
       o.SpanAttributes['agent.source.title'] AS source_title, o.SpanAttributes['agent.source.user'] AS source_user,
       JSONExtractString(o.AgentMetadata, 'git_repo_url') AS git_repo_url,
       JSONExtractString(o.AgentMetadata, 'git_branch') AS git_branch,
       JSONExtractString(o.AgentMetadata, 'git_commit_sha') AS git_commit_sha,
       o.UserId AS user_id, o.TeamId AS team_id, o.ApiKeyHash AS api_key_hash,
       o.KeyAlias AS key_alias, o.UserEmail AS user_email
FROM lens_visible_spans AS o
WHERE o.TraceId = {trace_id:String}
  AND ({all_teams:UInt8} = 1
       OR ({user_id:String} != '' AND o.UserId = {user_id:String})
       OR has({team_ids:Array(String)}, o.TeamId))
  AND ({trace_ref:String} = '' OR
       hex(SHA256(concat(o.TeamId, char(0), o.ApiKeyHash, char(0), o.TraceId))) = {trace_ref:String})
  AND o.EngineReceivedMs <= {snapshot_ms:UInt64}
  AND o.SpanId > {after_span_id:String}
ORDER BY (o.SpanAttributes['lens.codex.root'] = '1' AND o.SpanAttributes['event.name'] = 'codex.user_prompt'),
         (o.SpanAttributes['lens.codex.root'] = '1' AND o.SpanAttributes['lens.codex.prompt_kind'] = 'title'),
         if(o.SpanAttributes['lens.codex.root'] = '1', o.Duration, 0) DESC,
         o.Timestamp, o.EngineReceivedMs, o.StatusMessage
LIMIT 1 BY o.SpanId
)
ORDER BY span_id
LIMIT {page_size:UInt32}
