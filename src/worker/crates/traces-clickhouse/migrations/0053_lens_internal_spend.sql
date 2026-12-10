ALTER TABLE {database}.spend_logs ADD COLUMN IF NOT EXISTS IsLensInternalCall Bool DEFAULT
    JSONExtractBool(metadata, 'litellm_lens_internal') OR JSONExtractString(metadata, 'user_agent') = 'lens-signals'
    OR has(request_tags, 'User-Agent: lens-signals') OR arrayExists(tag -> startsWith(tag, 'litellm-lens'), request_tags)
