ALTER TABLE {database}.lens_company_work
    ADD COLUMN IF NOT EXISTS Difficulty Float32 DEFAULT 0
