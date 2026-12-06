ALTER TABLE {database}.spend_logs ADD PROJECTION IF NOT EXISTS scopes (
    SELECT toDate(start_time, 'UTC'), team_id, user,
           position(concat('\n', arrayStringConcat(request_tags, '\n')), '\nlitellm-lens') > 0,
           count(), max(EngineReceivedMs)
    GROUP BY toDate(start_time, 'UTC'), team_id, user,
             position(concat('\n', arrayStringConcat(request_tags, '\n')), '\nlitellm-lens') > 0
)
