INSERT INTO {db}.lens_company_usage_stage
    (Day, Derived, Kind, View, TeamId, User, Model, Named, Tier, Trace, ResponseId, Spend,
     PromptTokens, CompletionTokens, CacheReadTokens, Failed, Shared, Calls, Priced, Sessions, Session, Started, Ended, Firsts, FailedSpend)
SELECT toDate({day:String}), toUInt8(0), 'rolled', toUInt8(0), '', '', '', false, '', toFixedString('',32), '', CAST(NULL AS Nullable(Float64)),
       toUInt64(0), toUInt64(0), toUInt64(0), false, false, toUInt64(0), toUInt64(0), toUInt64(0), toUInt128(0), toDate(0), toDate(0), toUInt8(0), 0.
UNION ALL
SELECT toDate({day:String}), toUInt8(0), 'linked', toUInt8(0), toString(TeamId), User, toString(Model), Named, toString(Tier), Trace, ResponseId, Spend,
       toUInt64(PromptTokens), toUInt64(CompletionTokens), toUInt64(CacheReadTokens), Failed, Shared, toUInt64(1), toUInt64(isNotNull(Spend)), toUInt64(0), toUInt128(0), Started, Ended, toUInt8(0), 0.
FROM {db}.lens_company_usage_rows WHERE Linked
UNION ALL
SELECT toDate({day:String}), toUInt8(0), 'usage', view, toString(TeamId), User, toString(Model), Named, toString(Tier), toFixedString('',32), '', toNullable(sum(ifNull(Spend,0))),
       sum(PromptTokens), sum(CompletionTokens), sum(CacheReadTokens), false, false, count(), count(Spend), toUInt64(0), toUInt128(0), toDate(0), toDate(0), toUInt8(0), 0.
FROM {db}.lens_company_usage_rows ARRAY JOIN if(Linked, if(Shared,[toUInt8(1)],[]), [toUInt8(0),toUInt8(1)]) AS view
GROUP BY view, TeamId, User, Model, Named, Tier
UNION ALL
SELECT toDate({day:String}), toUInt8(0), 'ledger', toUInt8(0), toString(TeamId), User, toString(Model), false, '', Trace, '', toNullable(sum(ifNull(Spend,0))),
       sum(PromptTokens), sum(CompletionTokens), sum(CacheReadTokens), false, Shared, count(), count(Spend), toUInt64(0), toUInt128(0), any(Started), any(Ended),
       toUInt8((row_number() OVER (PARTITION BY Trace, User ORDER BY Model)=1) + 2*(row_number() OVER (PARTITION BY Trace, Model ORDER BY User)=1)
               + 4*(row_number() OVER (PARTITION BY Trace ORDER BY User, Model)=1)),
       sumIf(ifNull(Spend,0),Failed)
FROM {db}.lens_company_usage_rows WHERE Linked
GROUP BY TeamId, User, Model, Trace, Shared
UNION ALL
SELECT toDate({day:String}), toUInt8(0), 'trace', toUInt8(0), toString(TeamId), User, '', false, '', Trace, '', toNullable(sum(ifNull(Spend,0))),
       sum(PromptTokens), sum(CompletionTokens), sum(CacheReadTokens), false, Shared, count(), count(Spend), toUInt64(0), toUInt128(0), any(Started), any(Ended),
       toUInt8(0), sumIf(ifNull(Spend,0),Failed)
FROM {db}.lens_company_usage_rows WHERE Linked
GROUP BY TeamId, User, Trace, Shared
