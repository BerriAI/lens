CREATE TABLE IF NOT EXISTS {database}.lens_company_usage
(
    Day Date,
    Derived UInt8,
    Kind LowCardinality(String),
    View UInt8,
    TeamId LowCardinality(String),
    User String,
    Model LowCardinality(String),
    Named Bool,
    Tier LowCardinality(String),
    Trace FixedString(32),
    ResponseId String,
    Spend Nullable(Float64),
    PromptTokens UInt64,
    CompletionTokens UInt64,
    CacheReadTokens UInt64,
    Failed Bool,
    Shared Bool,
    Calls UInt64,
    Priced UInt64,
    Sessions UInt64,
    Session UInt128,
    Prev Date
)
ENGINE = MergeTree
PARTITION BY (Day, Derived)
ORDER BY (Kind, View, TeamId, User, Model, Trace)
TTL toDateTime(Day) + INTERVAL {retention_days} DAY
SETTINGS ttl_only_drop_parts = 1, materialize_ttl_recalculate_only = 1
