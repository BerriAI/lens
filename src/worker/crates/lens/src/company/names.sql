WITH scoped_spend AS (
    SELECT toString(team_id) AS team,
           user,
           team_alias,
           start_time,
           JSONExtractString(metadata, 'user_api_key_user_email') AS email,
           JSONExtractString(metadata, 'user_api_key_org_alias') AS org
    FROM spend_logs FINAL
    WHERE start_time >= toDateTime({start:String}, 'UTC')
      AND start_time < toDateTime({end:String}, 'UTC') + INTERVAL 1 DAY
      AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), request_tags)
      AND (has({users:Array(String)}, user) OR has({teams:Array(String)}, toString(team_id)))
)
SELECT 'user_email' AS kind, UserId AS id,
       argMax(UserEmail, (Timestamp, UserEmail)) AS label,
       toUnixTimestamp64Milli(toDateTime64(max(Timestamp), 3)) AS seen
FROM otel_traces
WHERE notEmpty({users:Array(String)})
  AND Timestamp >= toDateTime({start:String}, 'UTC')
  AND Timestamp < toDateTime({end:String}, 'UTC') + INTERVAL 1 DAY
  AND has({users:Array(String)}, UserId)
  AND notEmpty(UserEmail)
GROUP BY UserId
UNION ALL
SELECT 'user_email' AS kind, user AS id,
       argMaxIf(email, (start_time, email), notEmpty(email)) AS label,
       toUnixTimestamp64Milli(maxIf(start_time, notEmpty(email))) AS seen
FROM scoped_spend
WHERE has({users:Array(String)}, user)
GROUP BY user
HAVING notEmpty(label)
UNION ALL
SELECT 'user_org' AS kind, user AS id, org AS label, toInt64(0) AS seen
FROM scoped_spend
WHERE has({users:Array(String)}, user) AND notEmpty(org)
GROUP BY user, org
UNION ALL
SELECT 'team_name' AS kind, team AS id,
       argMaxIf(team_alias, (start_time, team_alias), notEmpty(team_alias)) AS label,
       toInt64(0) AS seen
FROM scoped_spend
WHERE has({teams:Array(String)}, team)
GROUP BY team
HAVING notEmpty(label)
UNION ALL
SELECT 'team_org' AS kind, team AS id,
       argMaxIf(org, (start_time, org), notEmpty(org)) AS label,
       toInt64(0) AS seen
FROM scoped_spend
WHERE has({teams:Array(String)}, team)
GROUP BY team
HAVING notEmpty(label)
SETTINGS output_format_json_quote_64bit_integers=0
