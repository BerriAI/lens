ALTER TABLE {database}.otel_traces
    ADD COLUMN IF NOT EXISTS TraceFramework String ALIAS
        multiIf(notEmpty(Framework) OR SpanAttributes['lens.capture.source'] != 'gateway' OR
                NOT startsWith(SpanAttributes['metadata.user_agent'], 'claude-cli/'), toString(Framework),
                position(SpanAttributes['metadata.user_agent'], 'agent-sdk/') > 0, 'claude-agent-sdk', 'claude-code'),
    ADD COLUMN IF NOT EXISTS GatewayProvider String ALIAS
        if(SpanAttributes['lens.capture.source'] = 'gateway',
           coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), SpanAttributes['gen_ai.system']), ''),
    ADD COLUMN IF NOT EXISTS TraceModelLabel String ALIAS
        if(notEmpty(Model) AND position(Model, '/') = 0 AND match(GatewayProvider, '^[a-z][a-z0-9_.-]{0,63}$'),
           concat(GatewayProvider, '/', Model), toString(Model))
