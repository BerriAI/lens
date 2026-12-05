WITH spanning AS (
    SELECT DISTINCT Trace FROM lens_company_usage
    WHERE Derived=0 AND Kind='ledger' AND Day >= toDate({start:String}) AND Day <= toDate({end:String}) AND Started != Day
      AND Ended >= toDate({start:String}) AND Started <= toDate({end:String})
      AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR (User={user:String} AND NOT Shared))
)
SELECT multiIf(part=1,'users',part=2,'models','days') AS dim,
       multiIf(part=1, if(empty(User),'Unattributed',User), part=2, if(empty(Model),'Unattributed',toString(Model)), toString(Day)) AS label,
       spend, input, output, cached, calls, priced,
       multiIf(part=1, by_user, part=2, by_model, by_day) + spanned AS sessions, sessions AS traces,
       toUInt64(0) AS users, 0. AS dollars, CAST(([],[]),'Tuple(Array(String),Array(Float64))') AS team_dollars,
       if(part=1, arrayFilter(x -> notEmpty(x), in_teams), []) AS teams, toInt64(0) AS updated, 0. AS savings, 0. AS metadata_savings
FROM (
    SELECT User, Model, Day, multiIf(grouping(User)=0,1,grouping(Model)=0,2,3) AS part,
           sum(ifNull(Spend,0)) AS spend, sum(PromptTokens) AS input, sum(CompletionTokens) AS output, sum(CacheReadTokens) AS cached,
           sum(Calls) AS calls, sum(Priced) AS priced,
           sumIf(bitTest(Firsts,0), NOT spans) AS by_user,
           sumIf(if(empty({user:String}), bitTest(Firsts,1), 1), NOT spans) AS by_model,
           sumIf(if(empty({user:String}), bitTest(Firsts,2), bitTest(Firsts,0)), NOT spans) AS by_day,
           uniqExactIf(Trace, spans) AS spanned, groupUniqArray(toString(TeamId)) AS in_teams
    FROM (
        SELECT *, Trace IN (SELECT Trace FROM spanning) AS spans FROM lens_company_usage
        WHERE Derived=0 AND Kind='ledger' AND Day >= toDate({start:String}) AND Day <= toDate({end:String})
          AND Ended >= toDate({start:String}) AND Started <= toDate({end:String})
          AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR (User={user:String} AND NOT Shared))
    )
    GROUP BY GROUPING SETS ((User),(Model),(Day))
)
SETTINGS output_format_json_quote_64bit_integers=0
