SELECT concat(a.1, ':', a.2) AS value, a.2 AS label,
       arrayStringConcat(arraySort(groupUniqArrayIf(TeamId, a.1 = 'user' AND notEmpty(TeamId))), ', ') AS caption
FROM agent_traces_by_key FINAL
ARRAY JOIN [('team', toString(TeamId)), ('user', if(length(arrayDistinct(UserIds)) = 1, UserIds[1], ''))] AS a
WHERE StartTs >= toDateTime({start:String}, 'UTC') AND StartTs < toDateTime({end:String}, 'UTC')
  AND NOT arrayExists(x -> startsWith(x, 'litellm-lens'), AgentNames)
  AND notEmpty(a.2)
GROUP BY a.1, a.2
HAVING positionCaseInsensitiveUTF8(label, {search:String}) > 0
    OR positionCaseInsensitiveUTF8(caption, {search:String}) > 0
ORDER BY label
LIMIT 101 BY a.1
