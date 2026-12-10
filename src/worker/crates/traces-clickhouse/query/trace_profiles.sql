(span_attributes, resource_attributes) -> coalesce(
    nullIf(trimBoth(span_attributes['task_category']), ''),
    nullIf(trimBoth(resource_attributes['task_category']), ''),
    nullIf(trimBoth(span_attributes['scenario']), ''),
    nullIf(trimBoth(resource_attributes['scenario']), ''), '') AS recorded_profile,
trace_profiles AS (
    SELECT TeamId, ApiKeyHash, TraceId,
           multiIf(recorded != '', concat('recorded:', recorded),
                   {taxonomy_version:UInt32} = 0, 'unconfigured',
                   {taxonomy_version:UInt32} > 0 AND outcome = 'assigned' AND task_id != '', concat('task:', task_id),
                   {taxonomy_version:UInt32} > 0 AND outcome = 'unknown', 'unknown',
                   {taxonomy_version:UInt32} > 0 AND outcome = 'failed', 'failed',
                   {taxonomy_version:UInt32} > 0
                       AND arrayExists((s, e) -> run_start_ms >= s AND run_start_ms < e,
                                       {window_starts:Array(Int64)}, {window_ends:Array(Int64)}), 'pending',
                   'unclassified') AS profile_id,
           multiIf(recorded != '', recorded,
                   {taxonomy_version:UInt32} = 0, 'Not configured',
                   {taxonomy_version:UInt32} > 0 AND outcome = 'assigned' AND task_id != '', '',
                   {taxonomy_version:UInt32} > 0 AND outcome = 'unknown', 'Other',
                   {taxonomy_version:UInt32} > 0 AND outcome = 'failed', 'Classification failed',
                   {taxonomy_version:UInt32} > 0
                       AND arrayExists((s, e) -> run_start_ms >= s AND run_start_ms < e,
                                       {window_starts:Array(Int64)}, {window_ends:Array(Int64)}), 'Pending classification',
                   'Unclassified') AS category,
           toUInt8(recorded = '' AND {taxonomy_version:UInt32} > 0
               AND assigned_version < {taxonomy_version:UInt32}
               AND arrayExists((s, e) -> run_start_ms >= s AND run_start_ms < e,
                   {window_starts:Array(Int64)}, {window_ends:Array(Int64)})) AS classification_pending
    FROM (
        SELECT TeamId, ApiKeyHash, TraceId,
               argMinIf(recorded_profile(SpanAttributes,ResourceAttributes),
                        tuple(if(ParentSpanId='',0,1),Timestamp,SpanId),
                        recorded_profile(SpanAttributes,ResourceAttributes)!='') AS recorded,
               toUnixTimestamp64Milli(min(Timestamp)) AS run_start_ms
        FROM lens_visible_spans
        WHERE (TeamId,ApiKeyHash,TraceId) IN (SELECT TeamId,ApiKeyHash,TraceId FROM profile_candidates)
        GROUP BY TeamId,ApiKeyHash,TraceId
    ) AS recorded_rows
    LEFT JOIN (
        SELECT TeamId, ApiKeyHash, TraceId,
               argMax(TaskId, tuple(TaxonomyVersion, ComputedAt)) AS task_id,
               argMax(Outcome, tuple(TaxonomyVersion, ComputedAt)) AS outcome,
               max(TaxonomyVersion) AS assigned_version
        FROM lens_task_profile_assignment_rows
        WHERE TaxonomyId={taxonomy_id:String} AND TaxonomyVersion<={taxonomy_version:UInt32}
          AND (TeamId,ApiKeyHash,TraceId) IN (SELECT TeamId,ApiKeyHash,TraceId FROM profile_candidates)
        GROUP BY TeamId,ApiKeyHash,TraceId
    ) AS enhanced USING (TeamId,ApiKeyHash,TraceId)
),
