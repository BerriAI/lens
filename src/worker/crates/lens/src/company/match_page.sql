  AND ({include_internal:UInt8}=1 OR c.calls>0 OR c.tools>0)
  AND ({chats_only:UInt8}=0 OR (c.team,c.owner_key,c.id) IN (
      SELECT TeamId,ApiKeyHash,TraceId FROM lens_chat_spans
      WHERE Timestamp >= (SELECT min(started) FROM captures)
        AND Timestamp <= (SELECT max(ended) FROM captures)
        AND (empty({team:String}) OR TeamId={team:String})
        AND (empty({user:String}) OR UserId={user:String})))
  AND (empty({agent:String}) OR (c.team,c.owner_key,c.id) IN (
      SELECT TeamId,ApiKeyHash,TraceId FROM lens_visible_spans
      WHERE AgentName={agent:String}
        AND Timestamp >= (SELECT min(started) FROM captures)
        AND Timestamp <= (SELECT max(ended) FROM captures)
        AND (empty({team:String}) OR TeamId={team:String})
        AND (empty({user:String}) OR UserId={user:String})))
ORDER BY if({last_activity:UInt8}=1,c.ended,c.started) DESC,c.ref
LIMIT {limit:UInt64} OFFSET {offset:UInt64}
SETTINGS output_format_json_quote_64bit_integers=0
