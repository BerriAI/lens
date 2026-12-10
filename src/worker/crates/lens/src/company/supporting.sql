WITH hex(SHA256(concat(TeamId,char(0),ApiKeyHash,char(0),TraceId))) AS reference,
     arraySort(arrayDistinct(UserIds)) AS users
SELECT count() AS matching
FROM (SELECT * FROM lens_visible_runs SETTINGS final=1)
WHERE TraceId IN {ids:Array(String)} AND StartTs >= fromUnixTimestamp64Milli({since:Int64})
  AND hex(SHA256(concat(reference,char(0),toJSONString(users)))) IN {signatures:Array(String)}
SETTINGS output_format_json_quote_64bit_integers=0
