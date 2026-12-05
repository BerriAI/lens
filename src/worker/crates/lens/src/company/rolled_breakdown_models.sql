SELECT if(grouping(name)=1,'billing','model') AS kind, if(empty(Model),'Unattributed',toString(Model)) AS name,
       toUInt64(0) AS traces, sum(Calls) AS responses, sum(Priced) AS priced,
       sum(ifNull(Spend,0)) AS spend, sum(PromptTokens)+sum(CompletionTokens) AS tokens
FROM lens_company_usage
WHERE Derived=0 AND Day BETWEEN toDate({start:String}) AND toDate({end:String})
  AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR User={user:String})
  AND ((Kind='usage' AND View=if(empty({user:String}),0,1)) OR (Kind='linked' AND (empty({user:String}) OR NOT Shared)))
GROUP BY name WITH ROLLUP ORDER BY grouping(name) DESC, spend DESC, responses DESC, name LIMIT 7
SETTINGS output_format_json_quote_64bit_integers=0
