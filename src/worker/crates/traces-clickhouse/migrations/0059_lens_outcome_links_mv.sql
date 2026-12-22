CREATE MATERIALIZED VIEW IF NOT EXISTS {database}.lens_outcome_links_mv
TO {database}.lens_outcome_links AS
SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS TraceRef,
       found.1 AS Source, found.2 AS ExternalId, 'trace' AS Method, toDateTime64(Timestamp, 3) AS LinkedAt
FROM {database}.otel_traces
ARRAY JOIN arrayConcat(
    arrayMap(m -> ('github', concat(m[1], '#', m[2])),
             extractAllGroupsVertical(Output, 'https://github\\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/([0-9]+)')),
    arrayMap(m -> ('jira', m[1]),
             extractAllGroupsVertical(Output, 'https://[A-Za-z0-9-]+\\.atlassian\\.net/browse/([A-Z][A-Z0-9]+-[0-9]+)')),
    arrayMap(m -> ('linear', m[1]),
             extractAllGroupsVertical(Output, 'https://linear\\.app/[A-Za-z0-9_-]+/issue/([A-Z][A-Z0-9]+-[0-9]+)'))
) AS found
WHERE ObservationType = 'tool'
  AND match(concat(SpanAttributes['gen_ai.tool.name'], ' ', Input),
            '(?i)gh pr create|create_pull_request|createpullrequest|create_issue|createjiraissue|jira issue create')
