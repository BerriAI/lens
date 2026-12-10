WITH sessions AS (
    SELECT TeamId AS team, ApiKeyHash AS owner_key, TraceId AS id,
           hex(SHA256(concat(team,char(0),owner_key,char(0),id))) AS reference,
           arraySort(arrayDistinct(UserIds)) AS users, StartTs AS started
    FROM (SELECT * FROM lens_visible_runs SETTINGS final=1)
    WHERE StartTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC')
      AND StartTs >= fromUnixTimestamp64Milli({since:Int64})
      AND (empty({team:String}) OR TeamId={team:String})
      AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
      AND (LlmCount > 0 OR AgentCount > 0)
      AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),AgentNames)
    ORDER BY cityHash64(team,owner_key,id)
    LIMIT {limit:UInt64}
), inputs AS (
    SELECT TeamId, ApiKeyHash, TraceId, argMax(said,(lengthUTF8(said),Timestamp,SpanId)) AS text
    FROM (
        SELECT TeamId, ApiKeyHash, TraceId, Timestamp, SpanId,
               multiIf(startsWith(trimLeft(Input),'['),JSONExtractArrayRaw(Input),
                       JSONHas(Input,'messages'),JSONExtractArrayRaw(Input,'messages'),
                       JSONExtractArrayRaw(Input,'input')) AS messages,
               arrayFilter(m -> JSONExtractString(m,'role')='user',messages) AS typed,
               arrayConcat(
                   if(JSONType(Input,'input')='String' AND NOT startsWith(trimLeft(Input),'['),[JSONExtractString(Input,'input')],[]),
                   arrayFlatten(arrayMap(m -> if(JSONType(m,'content')='String',[JSONExtractString(m,'content')],
                       arrayMap(part -> JSONExtractString(part,'text'),
                           arrayFilter(part -> JSONExtractString(part,'type') IN ('text','input_text'),
                               JSONExtractArrayRaw(m,'content')))),typed))) AS passages,
               substringUTF8(arrayStringConcat(arrayFilter(passage -> notEmpty(trimBoth(passage)),passages),'\n'),1,{characters:UInt64}) AS said
        FROM lens_visible_spans
        WHERE Timestamp >= toDateTime({start:String},'UTC') AND Timestamp < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
          AND ObservationType IN ('llm','agent')
          AND (TeamId,ApiKeyHash,TraceId) IN (SELECT team,owner_key,id FROM sessions)
    )
    WHERE notEmpty(trimBoth(said))
    GROUP BY TeamId, ApiKeyHash, TraceId
)
SELECT s.reference AS reference, s.id AS id, s.team AS team, s.users AS users,
       hex(SHA256(concat(s.reference,char(0),toJSONString(s.users)))) AS signature, i.text AS text
FROM sessions s
INNER JOIN inputs i ON s.team=i.TeamId AND s.owner_key=i.ApiKeyHash AND s.id=i.TraceId
ORDER BY s.started DESC, s.reference
