SELECT ref, any(id) AS id, max(started_ms) AS started
FROM scored
WHERE notEmpty(ref) AND multiIf(
    {kind:String}='work', work={key:String},
    {kind:String}='model', model_label={key:String},
    {kind:String}='signal', has(flags,{key:String}),
    {key:String}='failures', s_failures>0,
    {key:String}='pages', s_pages>0,
    {key:String}='cache', s_cache>0,
    {key:String}='batch', s_batch>0,
    s_model>0 AND concat('model:',alt)={key:String})
GROUP BY ref ORDER BY started DESC, ref LIMIT {limit:UInt64} OFFSET {offset:UInt64}
SETTINGS output_format_json_quote_64bit_integers=0
