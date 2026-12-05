INSERT INTO {db}.lens_company_usage_stage (Day, Kind, View, TeamId, User, Model, Session)
SELECT toDate({day:String}), 'session', arrayJoin(if(in_workspace,[toUInt8(0),toUInt8(1)],[toUInt8(1)])), TeamId, User, Model, Session
FROM (
    SELECT TeamId, User, Model, Session, max(NOT Linked) AS in_workspace
    FROM {db}.lens_company_usage_rows
    WHERE NOT Linked OR Shared
    GROUP BY TeamId, User, Model, Session
)
SETTINGS optimize_aggregation_in_order=1, read_in_order_use_buffering=0, aggregation_in_order_max_block_bytes=1048576
