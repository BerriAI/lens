SELECT toUInt64(greatest(0, maxIf(value, metric = 'MemoryTracking'))) AS tracked_bytes,
       toUInt64(if(getServerSetting('memory_worker_use_cgroup') AND maxIf(value, metric = 'CGroupMemoryUsed') > 0,
                   maxIf(value, metric = 'CGroupMemoryUsed'), maxIf(value, metric = 'jemalloc.resident'))) AS resident_bytes,
       toUInt64(greatest(0, maxIf(value, metric = 'MergesMutationsMemoryTracking'))) AS merge_bytes,
       toUInt64(if(getServerSetting('max_server_memory_usage') > 0, getServerSetting('max_server_memory_usage'),
                   ifNull((SELECT toUInt64(value) FROM system.server_settings WHERE name = 'max_server_memory_usage'), 0))) AS limit_bytes,
       toUInt64(maxIf(value, metric = 'CGroupMemoryTotal')) AS cgroup_limit_bytes,
       toUInt64(maxIf(value, metric = 'OSMemoryAvailable')) AS host_available_bytes,
       ifNull((SELECT toBool(value IN ('1', 'true')) FROM system.server_settings WHERE name = 'memory_worker_dynamic_hard_limit'), false) AS dynamic_limit_configured
FROM (
    SELECT metric, toFloat64(value) AS value FROM system.metrics WHERE metric IN ('MemoryTracking', 'MergesMutationsMemoryTracking')
    UNION ALL
    SELECT metric, value FROM system.asynchronous_metrics
    WHERE metric IN ('CGroupMemoryUsed', 'jemalloc.resident', 'CGroupMemoryTotal', 'OSMemoryAvailable')
)
SETTINGS output_format_json_quote_64bit_integers = 0
