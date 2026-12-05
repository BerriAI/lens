SELECT 'work' AS kind, w.Category AS name, count() AS traces,
       toUInt64(0) AS responses, toUInt64(0) AS priced, toFloat64(0) AS spend,
       argMax(tuple(c.id, c.ref), tuple(c.started, c.ref)) AS latest
FROM captures c INNER JOIN (
    SELECT TraceRef, Category FROM lens_company_work FINAL
    WHERE Revision = {revision:UInt64} AND notEmpty(Category)
) w ON c.ref = w.TraceRef
WHERE c.started >= toDateTime({start:String}, 'UTC')
GROUP BY name ORDER BY traces DESC, name LIMIT 6
SETTINGS output_format_json_quote_64bit_integers=0
