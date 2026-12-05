SELECT ref, any(id) AS id, any(title) AS title, any(work) AS work, arrayStringConcat(arraySort(groupUniqArray(model)), ', ') AS model,
       sum(spend) AS spend, sum(input) AS input, sum(output) AS output, sum(cached) AS cached, sum(calls) AS calls, sum(priced) AS priced,
       toUInt64(1) AS sessions
FROM top_rows WHERE notEmpty(ref) GROUP BY ref ORDER BY spend DESC, ref LIMIT {top_limit:UInt64}
SETTINGS output_format_json_quote_64bit_integers=0
