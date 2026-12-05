CREATE TABLE IF NOT EXISTS {database}.lens_company_usage_rows
(
    TeamId LowCardinality(String),
    User String,
    Model LowCardinality(String),
    Named Bool,
    Tier LowCardinality(String),
    Trace FixedString(32),
    Linked Bool,
    Shared Bool,
    ResponseId String,
    Spend Nullable(Float64),
    PromptTokens UInt32,
    CompletionTokens UInt32,
    CacheReadTokens UInt32,
    Failed Bool,
    Session UInt128
)
ENGINE = MergeTree
ORDER BY (TeamId, User)
