ALTER TABLE {database}.otel_traces MODIFY SETTING
    max_parts_to_merge_at_once = 10,
    merge_max_block_size = 256,
    merge_max_block_size_bytes = 1048576,
    vertical_merge_algorithm_min_rows_to_activate = 1,
    vertical_merge_algorithm_min_bytes_to_activate = 0,
    vertical_merge_algorithm_min_columns_to_activate = 1
