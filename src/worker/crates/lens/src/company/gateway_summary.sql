, gateway_groups AS (
    SELECT multiIf(GROUPING(day)=0,'days',GROUPING(model_label)=0,'models','owners') AS kind,
           team_id AS owner_team, user AS owner_user,
           coalesce(nullIf(model,''),nullIf(model_group,''),'Unattributed') AS model_label, toString(toDate(start_time,'UTC')) AS day,
           sum(ifNull(l.spend,0)) AS spend, sum(prompt_tokens) AS input, sum(completion_tokens) AS output, sum(cache_read_tokens) AS cached,
           count() AS calls, count(l.spend) AS priced,
           uniqExact(reinterpretAsUInt128(murmurHash3_128(team_id,api_key,user,coalesce(nullIf(session_id,''),request_id)))) AS sessions
    FROM scoped_spend AS l
    WHERE (empty(trace_id) OR (team_id,api_key,trace_id) NOT IN (SELECT team,owner_key,id FROM captures))
      AND (team_id,api_key,response_id) NOT IN (SELECT team,owner_key,request FROM request_links)
    GROUP BY GROUPING SETS ((owner_team,owner_user),(model_label),(day))
)
SELECT f.1 AS dim, f.2 AS label, sum(g.spend) AS spend, sum(g.input) AS input, sum(g.output) AS output, sum(g.cached) AS cached,
       sum(g.calls) AS calls, sum(g.priced) AS priced, sum(g.sessions) AS sessions,
       groupUniqArrayIf(owner_team,dim='users' AND notEmpty(owner_team)) AS teams
FROM gateway_groups g ARRAY JOIN if(kind='owners', [('teams',if(empty(owner_team),'Unattributed',owner_team)),('users',if(empty(owner_user),'Unattributed',owner_user)),('totals',''),('work','Gateway only')],
       [tuple(kind,if(kind='days',day,model_label))]) AS f
GROUP BY dim,label
SETTINGS output_format_json_quote_64bit_integers=0
