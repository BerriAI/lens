SELECT hex(SHA256(concat(TeamId,char(0),ApiKeyHash,char(0),TraceId))) AS reference
FROM agent_traces_by_key FINAL
WHERE reference IN {references:Array(String)}
  AND StartTs >= fromUnixTimestamp64Milli({since:Int64})
  AND (empty({team:String}) OR TeamId={team:String})
  AND (empty({user:String}) OR arrayDistinct(UserIds)=[{user:String}])
