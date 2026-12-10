ALTER TABLE {database}.otel_traces ADD COLUMN IF NOT EXISTS GatewayRequestPreview String
DEFAULT if(ObservationType = 'llm' AND notEmpty(InputPreview) AND SpanAttributes['lens.capture.source'] = 'gateway'
    AND empty(SpanAttributes['lens.original_trace_id']) AND empty(SpanAttributes['session.id'])
    AND empty(SpanAttributes['gen_ai.conversation.id']) AND empty(SpanAttributes['lens.task'])
    AND SpanAttributes['query_source_safe'] NOT IN ('generate_session_title', 'prompt_suggestion'),
    substringUTF8(arrayLast(m -> m.role = 'user' AND notEmpty(trimBoth(m.content)),
        JSONExtract(Input, 'Array(Tuple(role String, content String))')).content, 1, 240), '')
