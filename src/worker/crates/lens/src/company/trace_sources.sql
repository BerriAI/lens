WITH captures AS (
    SELECT ServiceName AS source, hex(SHA256(concat(TeamId,char(0),ApiKeyHash,char(0),TraceId))) AS ref,
           TraceId AS id, TeamId AS team, ApiKeyHash AS owner_key, StartTs AS started, EndTs AS ended,
           LlmCount AS calls, ToolCount AS tools
    FROM agent_traces_by_key FINAL
    WHERE StartTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR TeamId={team:String})
      AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
)
