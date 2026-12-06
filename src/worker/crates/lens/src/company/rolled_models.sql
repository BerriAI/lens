SELECT DISTINCT toString(Model) AS model
FROM lens_company_usage
WHERE Derived=0 AND Kind IN ('usage','linked') AND Day >= toDate({start:String}) AND Day <= toDate({end:String})
  AND (empty({team:String}) OR TeamId={team:String}) AND (empty({user:String}) OR User={user:String})
