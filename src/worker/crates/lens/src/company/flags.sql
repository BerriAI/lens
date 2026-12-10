SELECT c.ref AS ref, c.tools AS tools, c.errors AS errors, c.input AS trace_input, c.output AS trace_output, w.Scores AS scores
FROM (
    SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS ref,
           ToolCount AS tools, ErrorCount AS errors, InputTokens AS input, OutputTokens AS output
    FROM (SELECT * FROM lens_visible_runs SETTINGS final=1)
    WHERE EndTs >= toDateTime({start:String},'UTC') AND StartTs < toDateTime({end:String},'UTC') + INTERVAL 1 DAY
      AND (empty({team:String}) OR TeamId={team:String})
      AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
      AND ref IN {refs:Array(String)}
) AS c
LEFT JOIN (SELECT TraceRef, Scores FROM lens_company_work FINAL
           WHERE Revision={revision:UInt64} AND TraceRef IN {refs:Array(String)}) AS w ON c.ref=w.TraceRef
SETTINGS output_format_json_quote_64bit_integers=0
