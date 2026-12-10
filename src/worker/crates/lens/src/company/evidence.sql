WITH /*WORK_TEXT*/, spans AS (
    SELECT hex(SHA256(concat(TeamId,char(0),ApiKeyHash,char(0),TraceId))) AS reference,
           Timestamp, SpanId, EngineReceivedMs, ObservationType AS kind, SpanName AS name,
           if({work:UInt8}=1, workExcerpt(Input,Output,kind), '') AS conversation,
           notEmpty(conversation) AS has_text,
           substringUTF8(concat(substringUTF8(Input,1,600),' ',substringUTF8(Output,1,250)),1,850) AS raw_content,
           if(has_text, conversation, raw_content) AS content,
           if({work:UInt8}=1, has_text OR (kind='tool' AND notEmpty(trimmed(raw_content))), notEmpty(Input) OR notEmpty(Output)) AS filled,
           ObservationType='llm' AND notEmpty(LiteLLMRequestId) AS call, LiteLLMRequestId AS request, Model AS model,
           if(call,if(startsWith(trimLeft(Input),'['),JSONExtractArrayRaw(Input),JSONExtractArrayRaw(Input,'messages')),[]) AS messages,
           if(JSONExtractString(messages[1],'role') IN ('system','developer'),JSONExtractString(messages[1],'content'),'') AS prefix,
           cityHash64(prefix) AS prefix_hash, lengthUTF8(prefix) AS chars,
           arraySum(m -> if(JSONExtractString(m,'role')='tool',
               greatest(toInt64(lengthUTF8(JSONExtractString(m,'content')))-4096,0),0),messages) AS excess_chars
    FROM lens_visible_spans
    WHERE TraceId IN {ids:Array(String)} AND TeamId IN {teams:Array(String)}
      AND Timestamp >= fromUnixTimestamp64Milli({from:Int64}) AND Timestamp < fromUnixTimestamp64Milli({to:Int64}+1)
      AND reference IN {refs:Array(String)}
), versions AS (
    SELECT reference, SpanId,
           argMax(tuple(Timestamp,kind,name,content,filled,call,request,model,prefix_hash,chars,excess_chars,has_text),EngineReceivedMs) AS span
    FROM spans GROUP BY reference, SpanId
), latest AS (
    SELECT reference, SpanId, span.1 AS Timestamp, span.2 AS kind, span.3 AS name, span.4 AS content, span.5 AS filled,
           span.6 AS call, span.7 AS request, span.8 AS model, span.9 AS prefix_hash, span.10 AS chars, span.11 AS excess_chars, span.12 AS has_text
    FROM versions
), measured AS (
    SELECT reference, Timestamp, SpanId, kind, name, content, request,
           row_number() OVER (PARTITION BY reference, filled ORDER BY Timestamp, SpanId) AS n,
           count() OVER (PARTITION BY reference, filled) AS total,
           argMinIf(SpanId,tuple(Timestamp,SpanId),has_text) OVER (PARTITION BY reference) AS first_text,
           {excerpts:UInt8}=1 AND ({work:UInt8}=0 OR notEmpty(first_text)) AND filled
               AND (total<=12 OR n=1 OR n=total OR modulo(n-1,greatest(1,intDiv(total,10)))=0 OR (has_text AND SpanId=first_text)) AS excerpt,
           lagInFrame(toUnixTimestamp64Milli(Timestamp),1,0) OVER
             (PARTITION BY reference, call, model, prefix_hash ORDER BY Timestamp, SpanId) AS previous,
           if(call AND chars>=16384 AND previous>0 AND toUnixTimestamp64Milli(Timestamp)-previous<=300000,intDiv(chars,4),0) AS prefix_tokens,
           if(call,intDiv(excess_chars,4),0) AS page_tokens
    FROM latest
)
SELECT reference, excerpt, kind, name, if(excerpt,content,'') AS content, request, prefix_tokens, page_tokens
FROM measured
WHERE excerpt OR prefix_tokens>0 OR page_tokens>0
ORDER BY reference, Timestamp, SpanId
SETTINGS output_format_json_quote_64bit_integers=0
