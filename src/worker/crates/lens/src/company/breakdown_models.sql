SELECT 'model' AS kind, coalesce(nullIf(model,''),nullIf(model_group,''),'Unattributed') AS name,
       toUInt64(0) AS traces, count() AS responses, count(l.spend) AS priced,
       sum(ifNull(l.spend,0)) AS spend
FROM (SELECT model, model_group, spend FROM scoped_spend LIMIT {preview_limit:UInt64}) AS l
GROUP BY name ORDER BY spend DESC, responses DESC, name
SETTINGS output_format_json_quote_64bit_integers=0
