SELECT * FROM (
    SELECT 'work' AS kind, w.Category AS name, count() AS traces,
           toUInt64(0) AS responses, toUInt64(0) AS priced, toFloat64(0) AS spend
    FROM captures c INNER JOIN (
        SELECT TraceRef, Category FROM lens_company_work FINAL
        WHERE Revision = {revision:UInt64} AND notEmpty(Category)
    ) w ON c.ref = w.TraceRef
    WHERE c.started >= toDateTime({start:String}, 'UTC')
    GROUP BY name
    UNION ALL
    SELECT 'model' AS kind, coalesce(nullIf(model,''),nullIf(model_group,''),'Unattributed') AS name,
           toUInt64(0) AS traces, count() AS responses, count(l.spend) AS priced,
           sum(ifNull(l.spend,0)) AS spend
    FROM scoped_spend l
    GROUP BY name
)
ORDER BY kind, traces DESC, spend DESC, responses DESC, name
LIMIT 6 BY kind
SETTINGS output_format_json_quote_64bit_integers=0
