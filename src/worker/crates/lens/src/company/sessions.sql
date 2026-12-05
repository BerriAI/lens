WITH sessions AS (
    SELECT TeamId AS team, ApiKeyHash AS owner_key, TraceId AS id,
           hex(SHA256(concat(team,char(0),owner_key,char(0),id))) AS reference,
           arraySort(arrayDistinct(UserIds)) AS users, StartTs AS started
    FROM agent_traces_by_key FINAL
    WHERE StartTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC')
      AND StartTs >= fromUnixTimestamp64Milli({since:Int64})
      AND (empty({team:String}) OR TeamId={team:String})
      AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
      AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),AgentNames)
), inputs AS (
    SELECT TeamId, ApiKeyHash, TraceId, argMin(said,(Timestamp,SpanId)) AS text
    FROM (
        SELECT TeamId, ApiKeyHash, TraceId, Timestamp, SpanId,
               if(startsWith(trimLeft(Input),'['),JSONExtractArrayRaw(Input),JSONExtractArrayRaw(Input,'messages')) AS messages,
               substringUTF8(arrayStringConcat(arrayMap(m -> JSONExtractString(m,'content'),
                   arrayFilter(m -> JSONExtractString(m,'role')='user',messages)),'\n'),1,{characters:UInt64}) AS said
        FROM otel_traces
        WHERE Timestamp >= toDateTime({start:String},'UTC') AND Timestamp < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
          AND ObservationType='llm'
          AND (TeamId,ApiKeyHash,TraceId) IN (SELECT team,owner_key,id FROM sessions)
    )
    WHERE notEmpty(trimBoth(said))
    GROUP BY TeamId, ApiKeyHash, TraceId
)
SELECT s.reference AS reference, s.id AS id, s.team AS team, s.users AS users, i.text AS text
FROM sessions s
INNER JOIN inputs i ON s.team=i.TeamId AND s.owner_key=i.ApiKeyHash AND s.id=i.TraceId
ORDER BY s.started DESC, s.reference
LIMIT {limit:UInt64}
