CREATE TABLE IF NOT EXISTS {database}.lens_scope_days
(
    Filled Bool,
    Day Date,
    TeamId LowCardinality(String),
    User String
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(Day)
ORDER BY (Filled, Day, TeamId, User)
TTL toDateTime(Day) + INTERVAL {retention_days} DAY
