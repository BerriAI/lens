CREATE OR REPLACE VIEW {database}.lens_visible_spans SQL SECURITY INVOKER AS
SELECT *, TraceFramework, TraceModelLabel FROM {database}.otel_traces
WHERE NOT IsLensInternalCall
  AND (ParentSpanId = '' OR (TeamId, ApiKeyHash, TraceId) NOT IN (
      SELECT TeamId, ApiKeyHash, TraceId FROM {database}.otel_traces WHERE IsLensInternalCall AND ParentSpanId = ''
  ))
