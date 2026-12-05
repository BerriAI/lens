INSERT INTO {db}.lens_company_usage_stage (Day, Derived, Kind, View, TeamId, User, Model, Sessions, Prev)
SELECT toDate({day:String}), toUInt8(1), 'rolled', toUInt8(0), '', '', '', toUInt64(0), toDate(0)
WHERE {bucket:UInt64}=0
UNION ALL
SELECT toDate({day:String}), toUInt8(1), 'owner_repeats', View, toString(team), owner, '', count(), prev
FROM (
    SELECT View, Session, any(TeamId) AS team, any(User) AS owner, max(Day) AS prev
    FROM {db}.lens_company_usage
    WHERE Derived=0 AND Kind='session' AND Session % {buckets:UInt64} = {bucket:UInt64} AND Day < toDate({day:String})
      AND (View, Session) IN (SELECT View, Session FROM {db}.lens_company_usage
                              WHERE Day=toDate({day:String}) AND Derived=0 AND Kind='session' AND Session % {buckets:UInt64} = {bucket:UInt64})
    GROUP BY View, Session
)
GROUP BY View, team, owner, prev
UNION ALL
SELECT toDate({day:String}), toUInt8(1), 'model_repeats', View, toString(team), owner, toString(Model), count(), prev
FROM (
    SELECT View, Session, Model, any(TeamId) AS team, any(User) AS owner, max(Day) AS prev
    FROM {db}.lens_company_usage
    WHERE Derived=0 AND Kind='session' AND Session % {buckets:UInt64} = {bucket:UInt64} AND Day < toDate({day:String})
      AND (View, Session, Model) IN (SELECT View, Session, Model FROM {db}.lens_company_usage
                                     WHERE Day=toDate({day:String}) AND Derived=0 AND Kind='session' AND Session % {buckets:UInt64} = {bucket:UInt64})
    GROUP BY View, Session, Model
)
GROUP BY View, team, owner, Model, prev
