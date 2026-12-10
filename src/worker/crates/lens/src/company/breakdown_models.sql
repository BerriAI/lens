SELECT 'model' AS kind, coalesce(nullIf(model,''),nullIf(model_group,''),'Unattributed') AS name,
       toUInt64(0) AS traces, count() AS responses, count(l.spend) AS priced,
       sum(ifNull(l.spend,0)) AS spend, sum(l.prompt_tokens)+sum(l.completion_tokens) AS tokens
FROM (
    SELECT model, model_group, spend, prompt_tokens, completion_tokens FROM scoped_spend
    WHERE empty({user:String}) OR team_id IN (
        SELECT DISTINCT team_id FROM spend_logs PREWHERE user={user:String}
        WHERE NOT IsLensInternalCall AND start_time >= toDateTime({start:String},'UTC') AND start_time < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
    )
    LIMIT {preview_limit:UInt64}
) AS l
GROUP BY name ORDER BY spend DESC, responses DESC, name
SETTINGS output_format_json_quote_64bit_integers=0
