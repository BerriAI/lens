SELECT kind,name,content FROM (
    SELECT Timestamp, SpanId, ObservationType AS kind, SpanName AS name,
           substringUTF8(concat(substringUTF8(Input,1,600),' ',substringUTF8(Output,1,250)),1,850) AS content,
           row_number() OVER (ORDER BY Timestamp,SpanId) AS n, count() OVER () AS total
    FROM (SELECT * FROM otel_traces WHERE TraceId={id:String} AND TeamId={team:String} AND ApiKeyHash={key:String}
          ORDER BY EngineReceivedMs DESC LIMIT 1 BY SpanId)
    WHERE notEmpty(Input) OR notEmpty(Output)
) WHERE total<=12 OR n=1 OR n=total OR modulo(n-1,greatest(1,intDiv(total,10)))=0
ORDER BY Timestamp,SpanId
