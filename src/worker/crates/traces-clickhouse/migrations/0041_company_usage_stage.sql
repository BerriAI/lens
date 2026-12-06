CREATE TABLE IF NOT EXISTS {database}.lens_company_usage_stage
AS {database}.lens_company_usage
ENGINE = MergeTree
PARTITION BY (Day, Derived)
ORDER BY (Kind, View, TeamId, User, Model, Trace)
