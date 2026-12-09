import { describe, expect, it } from "vitest";

import { fieldValues } from "../../../../shared/search/evaluate";
import { run, runs } from "./__fixtures__/runs";
import { filterRuns, RUN_INDEX } from "./runQuery";

const ids = (query: string) => filterRuns(runs, query).map((r) => r.trace_id);

describe("filterRuns", () => {
  it("filters loaded traces by managed prompt ID and version", () => {
    const linked = run({ prompt_configs: [{ id: "agent-config/team/prompt", version: 2 }] });
    const unlinked = run({});
    expect(filterRuns([linked, unlinked], "config_id:agent-config/team/prompt config_version:2")).toEqual([linked]);
  });
  it("rejects matches split across two prompt configurations on the same trace", () => {
    const mixed = run({ prompt_configs: [{ id: "delivery", version: 1 }, { id: "billing", version: 2 }] });
    const matched = run({ prompt_configs: [{ id: "delivery", version: 2 }] });
    expect(filterRuns([mixed, matched], "config_id:del* config_version:2")).toEqual([matched]);
    expect(filterRuns([mixed, matched], "config_id:delivery -config_version:1")).toEqual([matched]);
    expect(filterRuns([mixed, matched], "config_version:2")).toEqual([mixed, matched]);
  });
  it("matches free text against input, name and trace id, but not agents or models", () => {
    expect(ids("REFUND")).toEqual(["aaa111"]);
    expect(ids("lead")).toEqual(["bbb222"]);
    expect(ids("ccc3")).toEqual(["ccc333"]);
    expect(ids("triage")).toEqual([]);
    expect(ids("gpt-5")).toEqual([]);
  });

  it("splits runs by whether errors were recorded", () => {
    expect(ids("status:error")).toEqual(["bbb222"]);
    expect(ids("-status:error")).toEqual(["aaa111", "ccc333"]);
    expect(ids("status:OK")).toEqual(["aaa111", "ccc333"]);
  });

  it.each(["ok", "unset"] as const)("includes %s runs with step errors in error filters", (status) => {
    const recovered = run({ status, error_count: 8 });
    expect(filterRuns([recovered], "status:error")).toEqual([recovered]);
    expect(filterRuns([recovered], "", { agent: "", status: "error" })).toEqual([recovered]);
    expect(filterRuns([recovered], "status:ok")).toEqual([]);
    expect(filterRuns([recovered], "", { agent: "", status: "ok" })).toEqual([]);
    expect(filterRuns([recovered], "-status:error")).toEqual([]);
    expect(fieldValues(RUN_INDEX, [recovered], "status")).toEqual(["error"]);
  });

  it("reads agents from the trace, falling back to the service, and models from the run", () => {
    expect(ids("agent:triage")).toEqual(["aaa111"]);
    expect(ids("agent:cron")).toEqual(["ccc333"]);
    expect(ids("model:gpt-5")).toEqual(["aaa111"]);
    expect(ids("name:support")).toEqual(["aaa111"]);
  });

  it("searches the readable input text", () => {
    expect(ids('input:"*vector stores"')).toEqual(["bbb222"]);
    expect(ids("trace_id:bbb222")).toEqual(["bbb222"]);
  });

  it("combines field clauses with free text", () => {
    expect(ids("agent:*e* -status:error refund")).toEqual(["aaa111"]);
  });

  it("matches authenticated email or ID, key alias or hash, and team", () => {
    const owner = {
      user_email: "dev@example.com",
      user_id: "dev-id",
      key_alias: "Work key",
      api_key_hash: "1234567890abcdef",
      team_id: "infra",
    };
    const owned = run({ owner });
    const other = run({ owner: { ...owner, team_id: "other" } });
    const items = [owned, other, run({})];
    expect(filterRuns(items, 'user:dev@example.com key:"Work key" team:infra')).toEqual([owned]);
    expect(filterRuns(items, "user:dev-id key:1234567890ab team:infra")).toEqual([owned]);
    expect(filterRuns(items, "key:1234567890abcdef -team:other")).toEqual([owned]);
  });
});

describe("RUN_INDEX values", () => {
  it("lists the loaded agents and statuses for autocomplete", () => {
    expect(fieldValues(RUN_INDEX, runs, "agent")).toEqual(["billing-agent", "cron", "researcher", "triage"]);
    expect(fieldValues(RUN_INDEX, runs, "status")).toEqual(["error", "ok"]);
    expect(fieldValues(RUN_INDEX, [run({ models: [] })], "model")).toEqual([]);
  });
});

it("combines quick filters with search and treats agent names literally", () => {
  const selected = filterRuns(runs, "vector", { agent: "researcher", status: "error" });
  expect(selected.map((run) => run.trace_id)).toEqual(["bbb222"]);
  expect(filterRuns(runs, "vector", { agent: "triage", status: "all" })).toEqual([]);
  expect(filterRuns(runs, "", { agent: "research*", status: "all" })).toEqual([]);
});
