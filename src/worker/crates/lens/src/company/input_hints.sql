WITH calls AS (
    SELECT Timestamp, SpanId, Model, LiteLLMRequestId AS request,
           if(startsWith(trimLeft(Input),'['),JSONExtractArrayRaw(Input),JSONExtractArrayRaw(Input,'messages')) AS messages,
           if(JSONExtractString(messages[1],'role') IN ('system','developer'),JSONExtractString(messages[1],'content'),'') AS prefix,
           arraySum(m -> if(JSONExtractString(m,'role')='tool',
               greatest(toInt64(lengthUTF8(JSONExtractString(m,'content')))-4096,0),0),messages) AS excess_chars
    FROM (SELECT Timestamp, SpanId, Model, LiteLLMRequestId, Input, ObservationType FROM otel_traces
          WHERE TraceId={id:String} AND TeamId={team:String} AND ApiKeyHash={key:String}
            AND (SpanId, EngineReceivedMs) IN (
                SELECT SpanId, max(EngineReceivedMs) FROM otel_traces
                WHERE TraceId={id:String} AND TeamId={team:String} AND ApiKeyHash={key:String} GROUP BY SpanId)
          LIMIT 1 BY SpanId)
    WHERE ObservationType='llm' AND notEmpty(request)
), measured AS (
    SELECT request, Timestamp, excess_chars, lengthUTF8(prefix) AS chars,
           lagInFrame(toUnixTimestamp64Milli(Timestamp),1,0) OVER
             (PARTITION BY Model,cityHash64(prefix) ORDER BY Timestamp,SpanId) AS previous
    FROM calls
)
SELECT request, max(if(chars>=16384 AND previous>0 AND toUnixTimestamp64Milli(Timestamp)-previous<=300000,intDiv(chars,4),0)) AS prefix_tokens,
       max(intDiv(excess_chars,4)) AS page_tokens
FROM measured GROUP BY request HAVING prefix_tokens>0 OR page_tokens>0
SETTINGS output_format_json_quote_64bit_integers=0
