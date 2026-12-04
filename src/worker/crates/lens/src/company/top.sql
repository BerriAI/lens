SELECT ref, any(id) AS id, any(title) AS title, any(work) AS work, arrayStringConcat(arraySort(groupUniqArray(model)), ', ') AS model,
       sum(spend) AS spend, sum(input) AS input, sum(output) AS output, sum(cached) AS cached, sum(calls) AS calls, sum(priced) AS priced,
       uniqExact(session) AS sessions
FROM scored WHERE notEmpty(ref) GROUP BY ref ORDER BY spend DESC, ref LIMIT 4
SETTINGS output_format_json_quote_64bit_integers=0
