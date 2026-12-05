SELECT multiIf(part=1,'users',part=2,'days','models') AS dim,
       multiIf(part=1, if(empty(owner),'Unattributed',owner), part=2, toString(day), if(empty(model),'Unattributed',model)) AS label,
       0. AS spend, input, output, toUInt64(0) AS cached, calls, toUInt64(0) AS priced, sessions, sessions AS traces,
       toUInt64(0) AS users, 0. AS dollars, CAST(([],[]),'Tuple(Array(String),Array(Float64))') AS team_dollars,
       if(part=1, arrayFilter(x -> notEmpty(x), in_teams), []) AS teams, toInt64(0) AS updated, 0. AS savings, 0. AS metadata_savings
FROM (
    SELECT owner, day, model, multiIf(grouping(owner)=0,1,grouping(day)=0,2,3) AS part,
           sum(input) AS input, sum(output) AS output, sum(calls) AS calls, count() AS sessions, groupUniqArray(toString(team)) AS in_teams
    FROM (
        SELECT team, input, output, calls, if(length(owners)=1, owners[1], '') AS owner, toDate(started,'UTC') AS day, if(length(models)=1, models[1], '') AS model
        FROM captures
        WHERE started >= toDateTime({start:String},'UTC') AND started < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
          AND raw NOT IN (
            SELECT Trace FROM lens_company_usage
            WHERE Derived=0 AND Kind='trace' AND Day >= toDate({start:String}) AND Day <= toDate({end:String})
              AND Ended >= toDate({start:String}) AND Started <= toDate({end:String})
              AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR (User={user:String} AND NOT Shared)))
    )
    GROUP BY GROUPING SETS ((owner),(day),(model))
)
SETTINGS output_format_json_quote_64bit_integers=0
