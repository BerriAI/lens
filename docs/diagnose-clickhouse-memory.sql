WITH toDateTime64({incident:String}, 6, 'UTC') AS at
SELECT toStartOfInterval(event_time_microseconds, INTERVAL 5 SECOND) AS sample_time,
       formatReadableSize(max(CurrentMetric_MemoryTracking)) AS tracked_memory,
       formatReadableSize(max(CurrentMetric_MergesMutationsMemoryTracking)) AS merge_and_mutation_memory
FROM system.metric_log
WHERE event_date BETWEEN toDate(at - INTERVAL 15 SECOND, serverTimezone()) AND toDate(at + INTERVAL 15 SECOND, serverTimezone())
  AND event_time_microseconds BETWEEN at - INTERVAL 15 SECOND AND at + INTERVAL 15 SECOND
GROUP BY sample_time ORDER BY sample_time;

WITH toDateTime64({incident:String}, 6, 'UTC') AS at
SELECT hex(normalized_query_hash) AS query_hash, query_kind, count() AS calls,
       formatReadableSize(max(memory_usage)) AS largest_query,
       countIf(exception_code = 241) AS memory_failures
FROM system.query_log
WHERE event_date BETWEEN toDate(at - INTERVAL 2 SECOND, serverTimezone()) AND toDate(at + INTERVAL 1 HOUR, serverTimezone())
  AND event_time_microseconds BETWEEN at - INTERVAL 2 SECOND AND at + INTERVAL 1 HOUR
  AND query_start_time_microseconds <= at + INTERVAL 2 SECOND
  AND type IN ('QueryFinish', 'ExceptionWhileProcessing', 'ExceptionBeforeStart')
GROUP BY query_hash, query_kind ORDER BY max(memory_usage) DESC LIMIT 10;

WITH toDateTime64({incident:String}, 6, 'UTC') AS at
SELECT event_time_microseconds AS finished_at, event_type, table,
       formatReadableSize(peak_memory_usage) AS peak_memory, duration_ms
FROM system.part_log
WHERE event_date BETWEEN toDate(at - INTERVAL 2 SECOND, serverTimezone()) AND toDate(at + INTERVAL 1 HOUR, serverTimezone())
  AND event_time_microseconds BETWEEN at - INTERVAL 2 SECOND AND at + INTERVAL 1 HOUR
  AND event_time_microseconds - toIntervalMillisecond(duration_ms) <= at + INTERVAL 2 SECOND
  AND event_type IN ('MergeParts', 'MutatePart')
ORDER BY peak_memory_usage DESC LIMIT 10;
