AND (team_id, start_time, request_id) IN (
    WITH fallback AS (
        SELECT id, requests FROM captures
        WHERE started >= toDateTime({start:String}, 'UTC')
          AND if(length(models)=1 AND notEmpty(models[1]), models[1], 'Unattributed')={key:String}
    )
    SELECT team_id, start_time, request_id FROM spend_logs
    PREWHERE notEmpty(trace_id)
    WHERE start_time >= toDateTime({start:String}, 'UTC') AND start_time < toDateTime({end:String}, 'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR team_id={team:String}) AND (empty({user:String}) OR user={user:String})
      AND (coalesce(nullIf(model,''),nullIf(model_group,''),'Unattributed')={key:String} OR trace_id IN (SELECT id FROM fallback))
    UNION ALL
    SELECT team_id, start_time, request_id FROM spend_logs
    PREWHERE response_id IN (SELECT request FROM request_links)
    WHERE start_time >= toDateTime({start:String}, 'UTC') AND start_time < toDateTime({end:String}, 'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR team_id={team:String}) AND (empty({user:String}) OR user={user:String})
      AND (coalesce(nullIf(model,''),nullIf(model_group,''),'Unattributed')={key:String} OR response_id IN (SELECT arrayJoin(requests) FROM fallback))
)
