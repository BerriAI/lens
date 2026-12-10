ALTER TABLE {database}.otel_traces ADD COLUMN IF NOT EXISTS GatewayRequestedTools Array(Tuple(String, String, String))
DEFAULT if(ObservationType = 'llm' AND SpanAttributes['lens.capture.source'] = 'gateway',
    arrayMap(c -> (JSONExtractString(c, 'id'),
                   coalesce(nullIf(JSONExtractString(c, 'function', 'name'), ''), JSONExtractString(c, 'name')),
                   substringUTF8(coalesce(nullIf(JSONExtractString(c, 'function', 'arguments'), ''),
                                          nullIf(JSONExtractString(c, 'arguments'), ''),
                                          nullIf(JSONExtractRaw(c, 'function', 'arguments'), ''), JSONExtractRaw(c, 'arguments')), 1, 240)),
             arrayFlatten(arrayMap(m -> JSONExtractArrayRaw(m, 'tool_calls'), JSONExtractArrayRaw(Output)))),
    [])
