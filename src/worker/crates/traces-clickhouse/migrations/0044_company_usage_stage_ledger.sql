ALTER TABLE {database}.lens_company_usage_stage
    ADD COLUMN IF NOT EXISTS Started Date,
    ADD COLUMN IF NOT EXISTS Ended Date,
    ADD COLUMN IF NOT EXISTS Firsts UInt8,
    ADD COLUMN IF NOT EXISTS FailedSpend Float64
