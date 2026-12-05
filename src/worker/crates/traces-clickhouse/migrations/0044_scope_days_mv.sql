CREATE MATERIALIZED VIEW IF NOT EXISTS {database}.lens_scope_days_mv
TO {database}.lens_scope_days AS
SELECT DISTINCT false AS Filled, toDate(start_time, 'UTC') AS Day, team_id AS TeamId, user AS User
FROM {database}.spend_logs
WHERE NOT arrayExists(x -> startsWith(x, 'litellm-lens'), request_tags)
