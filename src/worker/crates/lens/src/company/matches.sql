SELECT c.ref AS ref, c.id AS id FROM captures c
WHERE c.ref IN (
    SELECT ref FROM scored WHERE notEmpty(ref) AND multiIf(
        {kind:String}='work', work={key:String},
        {kind:String}='model', model_label={key:String},
        {kind:String}='signal', has(flags,{key:String}),
        {key:String}='failures', s_failures>0,
        {key:String}='pages', s_pages>0,
        {key:String}='cache', s_cache>0,
        {key:String}='batch', s_batch>0,
        s_model>0 AND concat('model:',alt)={key:String})
)
