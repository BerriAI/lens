SELECT concat(kind, ':', label) AS value, label,
       arrayStringConcat(arraySort(groupUniqArrayIf(team, kind = 'user' AND notEmpty(team))), ', ') AS caption
FROM (
    SELECT a.1 AS kind, a.2 AS label, toString(TeamId) AS team
    FROM agent_traces_by_key FINAL
    ARRAY JOIN [('team', toString(TeamId)), ('user', if(length(arrayDistinct(UserIds)) = 1, UserIds[1], ''))] AS a
    WHERE EndTs >= toDateTime({start:String}, 'UTC') AND StartTs < toDateTime({end:String}, 'UTC') + INTERVAL 1 DAY
      AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
    UNION ALL
    SELECT a.1 AS kind, a.2 AS label, team
    FROM (
        SELECT toString(team_id) AS team, user
        FROM spend_logs
        WHERE {gateway:UInt8} = 1
          AND toDate(start_time, 'UTC') BETWEEN toDate({start:String}) AND toDate({end:String})
          AND NOT position(concat('\n', arrayStringConcat(request_tags, '\n')), '\nlitellm-lens') > 0
        GROUP BY team_id, user
    )
    ARRAY JOIN [('team', team), ('user', user)] AS a
)
WHERE notEmpty(label)
GROUP BY kind, label
HAVING positionCaseInsensitiveUTF8(label, {search:String}) > 0
    OR positionCaseInsensitiveUTF8(caption, {search:String}) > 0
ORDER BY kind, label
LIMIT 101 BY kind
