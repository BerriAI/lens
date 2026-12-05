INSERT INTO {db}.lens_company_usage_stage (Day, Derived, Kind, View, TeamId, User, Model, Sessions, Prev)
WITH scoped AS (
    SELECT Day, TeamId, User, Model, Session FROM {db}.lens_company_usage
    WHERE Derived=0 AND Kind='session' AND Day<=toDate({day:String}) AND View={view:UInt8}
      AND TeamId BETWEEN {first_team:String} AND {last_team:String}
      AND (TeamId!={first_team:String} OR User>={first_user:String}) AND (TeamId!={last_team:String} OR User<={last_user:String})
      AND Session % {buckets:UInt64} = {bucket:UInt64}
)
SELECT toDate({day:String}), toUInt8(1), 'owner_repeats', {view:UInt8}, toString(team), owner, '', count(), prev
FROM (
    SELECT Session, any(TeamId) AS team, any(User) AS owner, max(Day) AS prev
    FROM scoped WHERE Day < toDate({day:String})
      AND Session IN (SELECT Session FROM scoped WHERE Day=toDate({day:String}))
    GROUP BY Session
)
GROUP BY team, owner, prev
UNION ALL
SELECT toDate({day:String}), toUInt8(1), 'model_repeats', {view:UInt8}, toString(team), owner, toString(Model), count(), prev
FROM (
    SELECT Session, Model, any(TeamId) AS team, any(User) AS owner, max(Day) AS prev
    FROM scoped WHERE Day < toDate({day:String})
      AND (Session, Model) IN (SELECT Session, Model FROM scoped WHERE Day=toDate({day:String}))
    GROUP BY Session, Model
)
GROUP BY team, owner, Model, prev
