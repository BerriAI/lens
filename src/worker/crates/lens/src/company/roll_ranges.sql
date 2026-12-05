SELECT View AS view, min(owner) AS first, max(owner) AS last, sum(sessions) AS sessions
FROM (
    SELECT View, (toString(TeamId), User) AS owner, count() AS sessions,
           intDiv(sum(sessions) OVER (PARTITION BY View ORDER BY owner ROWS UNBOUNDED PRECEDING) - sessions, {target:UInt64}) AS batch
    FROM lens_company_usage
    WHERE Day=toDate({day:String}) AND Derived=0 AND Kind='session'
      AND EXISTS (SELECT 1 FROM lens_company_usage WHERE Day<toDate({day:String}) AND Derived=0 AND Kind='session' LIMIT 1)
    GROUP BY View, owner
)
GROUP BY View, batch
ORDER BY View, batch
SETTINGS output_format_json_quote_64bit_integers=0
