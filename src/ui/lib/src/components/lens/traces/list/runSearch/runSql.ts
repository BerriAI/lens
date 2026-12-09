import { resolveRequestUrl } from "../../../../../lib/http/resolveApiBase";
import { getRequestBaseUrl, resolveRequestPath } from "../../../../../lib/http/runtime";
import type { TimeWindow } from "../../../../shared/timeRange/timeRange";
import type { TraceQueryBody } from "../../types";

import { isGlobOp, isNegatedOp, valueMatcher } from "../../../../shared/search/language";
import type { SearchFilter, SearchQuery } from "../../../../shared/search/searchQuery";
import { splitPromptConfigFilters, type RunField } from "./runQuery";

const RUN_SELECT = `SELECT TraceId AS trace_id, any(RootName) AS name, any(RootInput) AS input, sum(ErrorCount) AS errors,
       if(sum(ErrorCount) > 0 OR ifNull(any(RootStatus), '') IN ('STATUS_CODE_ERROR', 'error'), 'error', 'ok') AS status,
       groupUniqArrayArray(AgentNames) AS agents, groupUniqArrayArray(Models) AS models`;

const RUN_ROWS = `${RUN_SELECT}
FROM agent_traces_by_key
GROUP BY TraceId`;

function ownerRows(range?: TimeWindow): string {
  return `${RUN_SELECT},
       TeamId AS owner_team, ApiKeyHash AS owner_hash,
       if(length(groupUniqArrayArray(UserIds)) = 1, arrayElement(groupUniqArrayArray(UserIds), 1), '') AS owner_user,
       any(labels.key_alias) AS owner_alias,
       if(owner_user != '' AND owner_user = any(labels.email_user), any(labels.user_email), '') AS owner_email
FROM agent_traces_by_key
LEFT JOIN (
  SELECT TeamId, ApiKeyHash, TraceId,
         argMaxIf(KeyAlias, tuple(Timestamp, KeyAlias), KeyAlias != '') AS key_alias,
         argMaxIf(UserEmail, tuple(Timestamp, UserEmail, UserId), UserEmail != '') AS user_email,
         argMaxIf(UserId, tuple(Timestamp, UserEmail, UserId), UserEmail != '') AS email_user,
         groupUniqArrayIf(tuple(SpanAttributes['lens.config.id'], SpanAttributes['lens.config.version']), SpanAttributes['lens.config.id'] != '') AS configs
  FROM otel_traces
  WHERE ${timeBound(range, "Timestamp", true)}
    AND (TeamId, ApiKeyHash, TraceId) IN (
      SELECT TeamId, ApiKeyHash, TraceId
      FROM agent_traces_by_key
      GROUP BY TeamId, ApiKeyHash, TraceId
      HAVING ${timeBound(range, "min(StartTs)", true)}
    )
  GROUP BY TeamId, ApiKeyHash, TraceId
) AS labels USING (TeamId, ApiKeyHash, TraceId)
GROUP BY TeamId, ApiKeyHash, TraceId`;
}

const sqlString = (value: string): string => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/** LIKE's own metacharacters match literally. */
const likeLiteral = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`);
/** `*` is the only glob, as in the list filter. */
const likePattern = (value: string): string => likeLiteral(value).replaceAll("*", "%");

const matches = (column: string, pattern: string): string => `${column} ILIKE ${sqlString(pattern)}`;
const anyMatches = (column: string, pattern: string): string => `arrayExists(x -> ${matches("x", pattern)}, ${column})`;

const STATUS_PREDICATES = { error: "status = 'error'", ok: "status = 'ok'" } as const;

/** Status has two values, so a glob over it resolves statically to one, both or neither predicate. */
function statusPredicate(value: string): string {
  const hits = (["error", "ok"] as const).filter(valueMatcher(value)).map((status) => STATUS_PREDICATES[status]);
  if (hits.length === 2) return "true";
  return hits[0] ?? "false";
}

const FIELD_PREDICATES: Record<RunField, (value: string) => string> = {
  name: (value) => matches("name", likePattern(value)),
  agent: (value) => anyMatches("agents", likePattern(value)),
  status: statusPredicate,
  model: (value) => anyMatches("models", likePattern(value)),
  config_id: (value) => anyMatches("arrayMap(x -> x.1, any(labels.configs))", likePattern(value)),
  config_version: (value) => anyMatches("arrayMap(x -> x.2, arrayFilter(x -> x.2 != '', any(labels.configs)))", likePattern(value)),
  input: (value) => matches("input", likePattern(value)),
  trace_id: (value) => matches("trace_id", likePattern(value)),
  user: (value) => anyMatches("arrayFilter(x -> x != '', [owner_user, owner_email])", likePattern(value)),
  key: (value) => anyMatches("arrayFilter(x -> x != '', [owner_alias, owner_hash, left(owner_hash, 12)])", likePattern(value)),
  team: (value) => anyMatches("arrayFilter(x -> x != '', [owner_team])", likePattern(value)),
};

const FREE_TEXT_COLUMNS = ["trace_id", "input", "name"] as const;

const textPredicate = (term: string): string => {
  const contains = `%${likeLiteral(term)}%`;
  return `(${FREE_TEXT_COLUMNS.map((column) => matches(column, contains)).join(" OR ")})`;
};

function filterPredicate(filter: SearchFilter<RunField>): string {
  const predicate = FIELD_PREDICATES[filter.field](filter.value);
  return isNegatedOp(filter.op) ? `NOT (${predicate})` : predicate;
}

const timeBound = (range: TimeWindow | undefined, column = "min(StartTs)", boundDefaultEnd = false): string =>
  range
    ? `${column} >= fromUnixTimestamp64Milli(${range.startMs}) AND ${column} < fromUnixTimestamp64Milli(${range.endMs})`
    : `${column} >= now() - INTERVAL 1 DAY${boundDefaultEnd ? ` AND ${column} < now()` : ""}`;

export function runPredicates(query: SearchQuery<RunField>): string[] {
  const { paired, remaining } = splitPromptConfigFilters(query.filters);
  const predicates = [...query.text.map(textPredicate), ...remaining.map(filterPredicate)];
  if (paired.length === 0) return predicates;
  const pair = paired.map(({ field, op, value }) => matches(
    field === "config_id" ? "x.1" : "x.2", isGlobOp(op) ? likePattern(value) : likeLiteral(value),
  ));
  return [...predicates, `arrayExists(x -> x.2 != '' AND ${pair.join(" AND ")}, any(labels.configs))`];
}

/** The runs list as a trace query: one row per trace from the per-key rollup, filtered like the list. */
export function runQuerySql(query: SearchQuery<RunField>, range?: TimeWindow): string {
  const withOwner = query.filters.some(({ field }) => field === "user" || field === "key" || field === "team" || field === "config_id" || field === "config_version");
  const having = [timeBound(range, "min(StartTs)", withOwner), ...runPredicates(query)].join("\n   AND ");
  return `${withOwner ? ownerRows(range) : RUN_ROWS}\nHAVING ${having}\nORDER BY min(StartTs) DESC\nLIMIT 100`;
}

/** Runs `sql` through the trace query API; the quoted heredoc keeps the SQL's own quotes intact. */
export const traceQueryCommand = (sql: string): string => {
  const url = resolveRequestUrl(resolveRequestPath("/v1/traces/query"), {
    registeredBase: getRequestBaseUrl(),
    pageOrigin: globalThis.location?.origin,
  });
  return [
    `curl -s '${url.replaceAll("'", "'\"'\"'")}' \\`,
    `  -H "Authorization: Bearer $LITELLM_API_KEY" -H "Content-Type: application/json" -d @- <<'EOF'`,
    JSON.stringify({ sql } satisfies TraceQueryBody),
    "EOF",
  ].join("\n");
};

export const runQueryCommand =
  (range?: TimeWindow) =>
  (query: SearchQuery<RunField>): string =>
    traceQueryCommand(runQuerySql(query, range));
