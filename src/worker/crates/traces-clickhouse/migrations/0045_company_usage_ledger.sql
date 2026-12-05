ALTER TABLE {database}.lens_company_usage
    ADD COLUMN IF NOT EXISTS Started Date,
    ADD COLUMN IF NOT EXISTS Ended Date,
    ADD COLUMN IF NOT EXISTS Firsts UInt8,
    ADD COLUMN IF NOT EXISTS FailedSpend Float64
