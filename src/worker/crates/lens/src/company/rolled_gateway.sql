SELECT f.1 AS dim, f.2 AS label, sum(g.spend) AS spend, sum(g.input) AS input, sum(g.output) AS output, sum(g.cached) AS cached,
       sum(g.calls) AS calls, sum(g.priced) AS priced, toUInt64(sum(g.sessions)) AS sessions,
       groupUniqArrayIf(g.team,dim='users' AND notEmpty(g.team)) AS teams
FROM (
    SELECT arrayJoin([('teams',if(empty(TeamId),'Unattributed',toString(TeamId))),('users',if(empty(User),'Unattributed',User)),('totals',''),('work','Gateway only'),('models',if(empty(Model),'Unattributed',toString(Model))),('days',toString(Day))]) AS f,
           toString(TeamId) AS team, ifNull(Spend,0) AS spend, PromptTokens AS input, CompletionTokens AS output, CacheReadTokens AS cached,
           Calls AS calls, Priced AS priced, toInt64(0) AS sessions
    FROM lens_company_usage WHERE Derived=0 AND Kind='usage' AND Day >= toDate({start:String}) AND Day <= toDate({end:String}) AND View=if(empty({user:String}),0,1) AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR User={user:String})
    UNION ALL
    SELECT arrayJoin([('teams',if(empty(TeamId),'Unattributed',toString(TeamId))),('users',if(empty(User),'Unattributed',User)),('totals',''),('work','Gateway only'),('days',toString(Day))]) AS f,
           toString(TeamId) AS team, 0. AS spend, 0 AS input, 0 AS output, 0 AS cached, 0 AS calls, 0 AS priced, toInt64(Sessions) AS sessions
    FROM lens_company_usage WHERE Derived=0 AND Kind='owner_sessions' AND Day >= toDate({start:String}) AND Day <= toDate({end:String}) AND View=if(empty({user:String}),0,1) AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR User={user:String})
    UNION ALL
    SELECT ('models',if(empty(Model),'Unattributed',toString(Model))) AS f, toString(TeamId) AS team, 0. AS spend, 0 AS input, 0 AS output, 0 AS cached, 0 AS calls, 0 AS priced, toInt64(Sessions) AS sessions
    FROM lens_company_usage WHERE Derived=0 AND Kind='model_sessions' AND Day >= toDate({start:String}) AND Day <= toDate({end:String}) AND View=if(empty({user:String}),0,1) AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR User={user:String})
    UNION ALL
    SELECT arrayJoin([('teams',if(empty(TeamId),'Unattributed',toString(TeamId))),('users',if(empty(User),'Unattributed',User)),('totals',''),('work','Gateway only')]) AS f,
           toString(TeamId) AS team, 0. AS spend, 0 AS input, 0 AS output, 0 AS cached, 0 AS calls, 0 AS priced, -toInt64(Sessions) AS sessions
    FROM lens_company_usage WHERE Derived=1 AND Kind='owner_repeats' AND Prev >= toDate({start:String}) AND Day >= toDate({start:String}) AND Day <= toDate({end:String}) AND View=if(empty({user:String}),0,1) AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR User={user:String})
    UNION ALL
    SELECT ('models',if(empty(Model),'Unattributed',toString(Model))) AS f, toString(TeamId) AS team, 0. AS spend, 0 AS input, 0 AS output, 0 AS cached, 0 AS calls, 0 AS priced, -toInt64(Sessions) AS sessions
    FROM lens_company_usage WHERE Derived=1 AND Kind='model_repeats' AND Prev >= toDate({start:String}) AND Day >= toDate({start:String}) AND Day <= toDate({end:String}) AND View=if(empty({user:String}),0,1) AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR User={user:String})
) AS g
GROUP BY dim, label HAVING calls > 0
SETTINGS output_format_json_quote_64bit_integers=0
