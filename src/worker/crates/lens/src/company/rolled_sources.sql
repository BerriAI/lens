WITH captures AS (
    SELECT TeamId AS team, ApiKeyHash AS owner_key, TraceId AS id,
           SHA256(concat(team,char(0),owner_key,char(0),id)) AS raw, hex(raw) AS ref,
           ifNull(RootName,'') AS title, UserIds AS owners, StartTs AS started, toUnixTimestamp64Milli(toDateTime64(StartTs,3)) AS started_ms, EndTs AS ended, RequestIds AS requests,
           /*WORK_SESSION*/ AS work_session, ToolCount AS tools,ErrorCount AS errors,InputTokens AS input, OutputTokens AS output, LlmCount AS calls, Models AS models
    FROM (SELECT * FROM lens_visible_runs SETTINGS final=1)
    WHERE EndTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR TeamId={team:String})
      AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
      AND NOT arrayExists(x -> startsWith(x,'litellm-lens'),AgentNames)
), linked_rows AS (
    SELECT TeamId AS team_id, User AS user, Day AS date, Model AS model, Trace AS raw, ResponseId AS response_id, Spend AS spend,
           PromptTokens AS prompt_tokens, CompletionTokens AS completion_tokens, CacheReadTokens AS cache_read_tokens, Failed AS failed
    FROM lens_company_usage
    WHERE Derived=0 AND Kind='linked' AND Day >= toDate({start:String}) AND Day <= toDate({end:String})
      AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR (User={user:String} AND NOT Shared))
)
