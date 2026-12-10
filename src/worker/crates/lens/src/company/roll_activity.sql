SELECT toString(day) AS day, sum(responses) AS responses, sum(spans) AS spans, max(received) AS received
FROM (
    SELECT toDate(start_time,'UTC') AS day, count() AS responses, 0 AS spans, max(EngineReceivedMs) AS received
    FROM spend_logs WHERE NOT IsLensInternalCall AND toDate(start_time,'UTC') >= toDate({since:String}) GROUP BY day
    UNION ALL
    SELECT toDate(Timestamp,'UTC') AS day, 0 AS responses, count() AS spans, max(EngineReceivedMs) AS received
    FROM lens_visible_spans WHERE Timestamp >= toDateTime({since:String},'UTC') GROUP BY day
)
GROUP BY day ORDER BY day
SETTINGS output_format_json_quote_64bit_integers=0
