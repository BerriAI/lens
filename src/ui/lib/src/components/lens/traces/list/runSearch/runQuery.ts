import { Bot, Box, Braces, CircleDashed, Hash, KeyRound, SquareChevronRight, User, Users } from "lucide-react";

import type { TraceSummary } from "../../types";
import { previewText, traceAgentNames } from "../../utils";

import { type ClientIndex, evaluate } from "../../../../shared/search/evaluate";
import { ALL_OPERATORS, exactMatcher, isGlobOp, isNegatedOp, parseQuery, valueMatcher, type FieldSpec, type QueryLanguage } from "../../../../shared/search/language";
import { toSearchQuery, type SearchFilter } from "../../../../shared/search/searchQuery";

const RUN_FIELDS = {
  name: { group: "Run attributes", icon: SquareChevronRight, suggestValues: true },
  agent: { group: "Run attributes", icon: Bot, suggestValues: true },
  status: { group: "Run attributes", icon: CircleDashed, suggestValues: true },
  model: { group: "Run attributes", icon: Box, suggestValues: true },
  config_id: { group: "Run attributes", icon: Hash, suggestValues: true },
  config_version: { group: "Run attributes", icon: Hash, suggestValues: true },
  input: { group: "Content", icon: Braces, suggestValues: false },
  trace_id: { group: "Identity", icon: Hash, suggestValues: false },
  user: { group: "Identity", icon: User, suggestValues: true },
  key: { group: "Identity", icon: KeyRound, suggestValues: true },
  team: { group: "Identity", icon: Users, suggestValues: true },
} as const satisfies Record<string, FieldSpec>;

export type RunField = keyof typeof RUN_FIELDS;

export const RUN_QUERY: QueryLanguage<RunField> = { fields: RUN_FIELDS, ops: ALL_OPERATORS };

export function splitPromptConfigFilters(filters: readonly SearchFilter<RunField>[]) {
  const paired = filters.filter(({ field, op }) =>
    (field === "config_id" || field === "config_version") && !isNegatedOp(op),
  );
  return paired.some(({ field }) => field === "config_id") && paired.some(({ field }) => field === "config_version")
    ? { paired, remaining: filters.filter((filter) => !paired.includes(filter)) }
    : { paired: [], remaining: filters };
}

const runStatus = (run: TraceSummary): "ok" | "error" =>
  run.status === "error" || run.error_count > 0 ? "error" : "ok";

const present = (value: string | undefined): value is string => Boolean(value);

/** Reads the run fields off a loaded page; free text searches trace id, input and name. */
export const RUN_INDEX: ClientIndex<TraceSummary, RunField> = {
  read: {
    name: (run) => [run.name],
    agent: traceAgentNames,
    status: (run) => [runStatus(run)],
    model: (run) => run.models,
    config_id: (run) => run.prompt_configs?.map(({ id }) => id) ?? [],
    config_version: (run) => run.prompt_configs?.map(({ version }) => String(version)) ?? [],
    input: (run) => [previewText(run.input_preview)],
    trace_id: (run) => [run.trace_id],
    user: ({ owner }) => [owner?.user_email, owner?.user_id].filter(present),
    key: ({ owner }) => [owner?.key_alias, owner?.api_key_hash, owner?.api_key_hash.slice(0, 12)].filter(present),
    team: ({ owner }) => [owner?.team_id].filter(present),
  },
  freeText: (run) => [run.trace_id, previewText(run.input_preview), run.name],
};

export function filterRuns(
  runs: TraceSummary[],
  query: string,
  filters: { agent: string; status: "all" | "ok" | "error" } = { agent: "", status: "all" },
): TraceSummary[] {
  const matchesAgent = (run: TraceSummary) => !filters.agent || traceAgentNames(run).includes(filters.agent);
  const matchesStatus = (run: TraceSummary) => filters.status === "all" || runStatus(run) === filters.status;
  const search = toSearchQuery(parseQuery(RUN_QUERY, query));
  const { paired, remaining } = splitPromptConfigFilters(search.filters);
  const configMatches = paired.map(({ field, op, value }) => {
    const match = isGlobOp(op) ? valueMatcher(value) : exactMatcher(value);
    return (config: NonNullable<TraceSummary["prompt_configs"]>[number]) => match(field === "config_id" ? config.id : String(config.version));
  });
  return evaluate(RUN_INDEX, runs, { ...search, filters: remaining }).filter((run) =>
    matchesAgent(run) && matchesStatus(run) &&
    (configMatches.length === 0 || run.prompt_configs?.some((config) => configMatches.every((match) => match(config)))),
  );
}
