WITH trace_emails AS (
    SELECT TeamId, UserId, argMax(UserEmail, (Timestamp, UserEmail)) AS email, max(Timestamp) AS seen
    FROM otel_traces
    WHERE Timestamp >= toDateTime({start:String}, 'UTC') AND Timestamp < toDateTime({end:String}, 'UTC') + INTERVAL 1 DAY
      AND notEmpty(UserId) AND notEmpty(UserEmail)
    GROUP BY TeamId, UserId
), team_names AS (
    SELECT toString(team_id) AS team,
           argMaxIf(team_alias, (start_time, team_alias), notEmpty(team_alias)) AS name,
           argMaxIf(org, (start_time, org), notEmpty(org)) AS org_name
    FROM (
        SELECT team_id, team_alias, start_time, JSONExtractString(metadata, 'user_api_key_org_alias') AS org
        FROM spend_logs
        WHERE notEmpty(team_id)
          AND toDate(start_time, 'UTC') BETWEEN toDate({start:String}) AND toDate({end:String})
    )
    GROUP BY team_id
), owners AS (
    SELECT toString(t.TeamId) AS team, t.owner AS owner, e.email AS email, e.seen AS seen
    FROM (
        SELECT TeamId, if(length(arrayDistinct(UserIds)) = 1, UserIds[1], '') AS owner
        FROM agent_traces_by_key FINAL
        WHERE EndTs >= toDateTime({start:String}, 'UTC') AND StartTs < toDateTime({end:String}, 'UTC') + INTERVAL 1 DAY
          AND ({started_only:UInt8} = 0 OR StartTs >= toDateTime({start:String}, 'UTC'))
          AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
        GROUP BY TeamId, owner
    ) AS t LEFT JOIN trace_emails AS e ON t.TeamId = e.TeamId AND t.owner = e.UserId
    UNION ALL
    SELECT toString(team_id) AS team, user AS owner,
           argMaxIf(address, (start_time, address), notEmpty(address)) AS email,
           maxIf(start_time, notEmpty(address)) AS seen
    FROM (
        SELECT team_id, user, start_time, JSONExtractString(metadata, 'user_api_key_user_email') AS address
        FROM spend_logs
        WHERE {gateway:UInt8} = 1
          AND toDate(start_time, 'UTC') BETWEEN toDate({start:String}) AND toDate({end:String})
          AND NOT position(concat('\n', arrayStringConcat(request_tags, '\n')), '\nlitellm-lens') > 0
    )
    GROUP BY team_id, user
), named AS (
    SELECT o.team AS team, o.owner AS owner, o.email AS email, o.seen AS seen,
           if(notEmpty(n.name), n.name, o.team) AS team_label, n.org_name AS org_name
    FROM owners AS o LEFT JOIN team_names AS n ON o.team = n.team
)
SELECT concat(kind, ':', id) AS value,
       if(kind = 'user', coalesce(nullIf(argMaxIf(email, (seen, email), notEmpty(email)), ''), id), max(team_label)) AS label,
       if(kind = 'user',
          arrayStringConcat(arraySort(groupUniqArrayIf(team_label, notEmpty(team))), ', '),
          max(org_name)) AS caption
FROM (SELECT *, a.1 AS kind, a.2 AS id FROM named ARRAY JOIN [('team', team), ('user', owner)] AS a)
WHERE notEmpty(id)
GROUP BY kind, id
HAVING positionCaseInsensitiveUTF8(label, {search:String}) > 0
    OR positionCaseInsensitiveUTF8(id, {search:String}) > 0
    OR positionCaseInsensitiveUTF8(caption, {search:String}) > 0
ORDER BY id != {search:String}, kind, label, id
LIMIT 101 BY kind
