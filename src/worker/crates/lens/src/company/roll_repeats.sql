INSERT INTO {db}.lens_company_usage_stage (Day, Derived, Kind, View, TeamId, User, Model, Sessions, Prev)
WITH scoped AS (
    SELECT Day, TeamId, User, Model, Session FROM {db}.lens_company_usage
    WHERE Derived=0 AND Kind='session' AND Day<=toDate({day:String}) AND View={view:UInt8}
      AND TeamId BETWEEN {first_team:String} AND {last_team:String}
      AND (TeamId!={first_team:String} OR User>={first_user:String}) AND (TeamId!={last_team:String} OR User<={last_user:String})
      AND Session % {buckets:UInt64} = {bucket:UInt64}
)
SELECT toDate({day:String}), toUInt8(1), entry.1, {view:UInt8}, team, owner, entry.2, count(), assumeNotNull(entry.3)
FROM (
    SELECT Session, any(session_team) AS team, any(session_owner) AS owner, max(previous_day) AS previous_session_day,
           groupArrayIf((toString(Model), previous_day), used_today AND isNotNull(previous_day)) AS previous_models
    FROM (
        SELECT Session, Model, any(toString(TeamId)) AS session_team, any(User) AS session_owner,
               maxOrNullIf(Day, Day < toDate({day:String})) AS previous_day, max(Day) = toDate({day:String}) AS used_today
        FROM scoped
        WHERE Session IN (SELECT Session FROM scoped WHERE Day=toDate({day:String}))
        GROUP BY Session, Model
    )
    GROUP BY Session
)
ARRAY JOIN arrayConcat([('owner_repeats', '', previous_session_day)],
    arrayMap(m -> ('model_repeats', m.1, m.2), previous_models)) AS entry
WHERE isNotNull(entry.3)
GROUP BY team, owner, entry
