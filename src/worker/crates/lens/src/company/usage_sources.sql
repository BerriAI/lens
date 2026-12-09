WITH captures AS (
    SELECT TeamId AS team, ApiKeyHash AS owner_key, TraceId AS id,
           hex(SHA256(concat(team,char(0),owner_key,char(0),id))) AS ref,
           ifNull(RootName,'') AS title, UserIds AS owners, StartTs AS started, toUnixTimestamp64Milli(toDateTime64(StartTs,3)) AS started_ms, EndTs AS ended, RequestIds AS requests,
           ToolCount AS tools,ErrorCount AS errors,InputTokens AS input, OutputTokens AS output, LlmCount AS calls, Models AS models
    FROM agent_traces_by_key FINAL
    WHERE EndTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR TeamId={team:String})
      AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
      AND (empty({api_key_hash:String}) OR ApiKeyHash={api_key_hash:String})
      AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),AgentNames)
      /*CAPTURE_ORGANIZATION_FILTER*/
), request_links AS (
    SELECT team, owner_key, arrayJoin(arrayDistinct(requests)) AS request, any(ref) AS linked_ref
    FROM captures WHERE notEmpty(requests) GROUP BY team,owner_key,request HAVING uniqExact(ref)=1
), scoped_spend AS (
    SELECT * FROM spend_logs FINAL
          WHERE start_time >= toDateTime({start:String},'UTC') AND start_time < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
            AND (empty({team:String}) OR team_id={team:String}) AND (empty({user:String}) OR user={user:String})
            AND (empty({organization:String}) OR organization_id={organization:String})
            AND (empty({api_key_hash:String}) OR api_key={api_key_hash:String})
            AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),request_tags)
            /*SPEND_FILTER*/
), linked_spend AS (
    SELECT l.*, coalesce(nullIf(c.ref,''),nullIf(k.linked_ref,''),'') AS ref
    FROM scoped_spend AS l
    LEFT JOIN (SELECT team, owner_key, id, ref FROM captures) c ON l.team_id=c.team AND l.api_key=c.owner_key AND l.trace_id=c.id
    LEFT JOIN request_links k ON l.team_id=k.team AND l.api_key=k.owner_key AND l.response_id=k.request
)
