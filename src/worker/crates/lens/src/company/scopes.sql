INSERT INTO {db}.lens_scope_days
SELECT DISTINCT false, toDate({day:String}), team_id, user
FROM {db}.spend_logs
WHERE start_time >= toDateTime({day:String}, 'UTC') AND start_time < toDateTime({day:String}, 'UTC') + INTERVAL 1 DAY
  AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), request_tags)
UNION ALL
SELECT true, toDate({day:String}), '', ''
