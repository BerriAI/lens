ALTER TABLE {database}.otel_traces MODIFY COLUMN GatewayRequestPreview String
DEFAULT if(ObservationType = 'llm' AND notEmpty(InputPreview) AND SpanAttributes['lens.capture.source'] = 'gateway'
    AND empty(SpanAttributes['lens.original_trace_id']) AND empty(SpanAttributes['session.id'])
    AND empty(SpanAttributes['gen_ai.conversation.id']) AND empty(SpanAttributes['lens.task'])
    AND SpanAttributes['query_source_safe'] NOT IN ('generate_session_title', 'prompt_suggestion'),
    substringUTF8(tupleElement(arrayLast(m -> tupleElement(m, 1) = 'user' AND notEmpty(trimBoth(tupleElement(m, 2))),
        JSONExtract(Input, 'Array(Tuple(role String, content String))')), 2), 1, 240), '')
