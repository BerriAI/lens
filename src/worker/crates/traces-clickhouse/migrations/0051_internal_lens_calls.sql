ALTER TABLE {database}.otel_traces ADD COLUMN IF NOT EXISTS IsLensInternalCall Bool
DEFAULT has([SpanAttributes['metadata.user_agent'], SpanAttributes['user_agent.original'],
             SpanAttributes['http.user_agent'], toString(AgentName)], 'lens-signals')
     OR arrayExists(tag -> startsWith(tag, 'litellm-lens-'), JSONExtract(SpanAttributes['metadata.tags'], 'Array(String)')),
ADD INDEX IF NOT EXISTS lens_internal_call_idx IsLensInternalCall TYPE minmax GRANULARITY 1
