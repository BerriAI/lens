ALTER TABLE {database}.lens_company_usage_rows
    ADD COLUMN IF NOT EXISTS Started Date,
    ADD COLUMN IF NOT EXISTS Ended Date
