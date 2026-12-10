CREATE VIEW IF NOT EXISTS {database}.lens_chat_spans SQL SECURITY INVOKER AS
SELECT TeamId, ApiKeyHash, TraceId, UserId, Timestamp FROM {database}.lens_visible_spans
WHERE notEmpty(trimBoth(SpanAttributes['session.id'])) OR notEmpty(trimBoth(ResourceAttributes['session.id']))
   OR (ScopeName IN ('codex_cli_rs', 'codex-app-server', 'codex_exec', 'codex_otel.log_only')
       AND notEmpty(trimBoth(SpanAttributes['conversation.id'])))
   OR (notEmpty(ResourceAttributes['lens.session.attribute'])
       AND notEmpty(trimBoth(SpanAttributes[ResourceAttributes['lens.session.attribute']])))
