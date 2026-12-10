SELECT toUInt32OrZero(SpanAttributes['lens.config.version']) AS version,
       max(toUnixTimestamp64Milli(Timestamp)) AS last_seen_ms
FROM lens_visible_spans
WHERE Timestamp >= now() - INTERVAL 24 HOUR
  AND TeamId IN ({team:String}, '')
  AND SpanAttributes['lens.config.id'] = {config_id:String}
  AND toUInt32OrZero(SpanAttributes['lens.config.version']) BETWEEN 1 AND 1000
GROUP BY version
SETTINGS output_format_json_quote_64bit_integers = 0
