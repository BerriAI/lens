INSERT INTO {db}.lens_company_usage_stage (Day, Kind, View, TeamId, User, Model, Sessions)
SELECT toDate({day:String}), 'owner_sessions', View, TeamId, User, '', count()
FROM (
    SELECT View, TeamId, User, Session
    FROM {db}.lens_company_usage_stage
    WHERE Kind='session' AND Day=toDate({day:String})
    GROUP BY Kind, View, TeamId, User, Session
)
GROUP BY View, TeamId, User
UNION ALL
SELECT toDate({day:String}), 'model_sessions', View, TeamId, User, toString(Model), count()
FROM {db}.lens_company_usage_stage
WHERE Kind='session' AND Day=toDate({day:String})
GROUP BY Kind, View, TeamId, User, Model
SETTINGS optimize_aggregation_in_order=1, read_in_order_use_buffering=0, aggregation_in_order_max_block_bytes=1048576
