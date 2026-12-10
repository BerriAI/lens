CREATE VIEW IF NOT EXISTS {database}.lens_visible_spans SQL SECURITY INVOKER AS
SELECT *, TraceFramework, TraceModelLabel FROM {database}.otel_traces WHERE NOT IsLensInternalCall
