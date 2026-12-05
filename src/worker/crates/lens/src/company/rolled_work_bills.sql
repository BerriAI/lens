, work_bills AS (
    SELECT if(Kind='linked' AND Trace IN (SELECT raw FROM captures), hex(Trace), '') AS ref,
           if(Named, toString(Model), '') AS model, ResponseId AS response_id, Tier AS billed_tier, Calls AS weight
    FROM lens_company_usage
    WHERE Derived=0 AND Day BETWEEN toDate({start:String}) AND toDate({end:String})
      AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR User={user:String})
      AND ((Kind='usage' AND View=if(empty({user:String}),0,1)) OR (Kind='linked' AND (empty({user:String}) OR NOT Shared)))
)
