SELECT c.ref AS ref, c.id AS id FROM captures c
LEFT JOIN (
    SELECT ref, count() AS bills, countIf(name={key:String}) AS wanted
    FROM model_bills GROUP BY ref
) AS billed ON c.ref=billed.ref
WHERE billed.wanted>0 OR (
    billed.bills=0 AND c.started >= toDateTime({start:String},'UTC')
    AND if(length(c.models)=1 AND notEmpty(c.models[1]),c.models[1],'Unattributed')={key:String}
)
ORDER BY c.started_ms DESC,c.ref LIMIT {limit:UInt64} OFFSET {offset:UInt64}
