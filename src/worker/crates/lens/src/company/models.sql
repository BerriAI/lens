SELECT DISTINCT toString(coalesce(nullIf(model,''),model_group)) AS model
FROM spend_logs
WHERE start_time >= toDateTime({start:String},'UTC') AND start_time < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
  AND (empty({team:String}) OR team_id={team:String}) AND (empty({user:String}) OR user={user:String})
  AND (empty({organization:String}) OR organization_id={organization:String})
  AND (empty({api_key_hash:String}) OR api_key={api_key_hash:String})
