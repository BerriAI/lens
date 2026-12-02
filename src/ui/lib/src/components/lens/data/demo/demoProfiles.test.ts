import { describe, expect, it } from "vitest";
import { createLensDemo } from "./createLensDemo";
import { demoProfilesApi } from "./demoProfiles";
import { createLensDemoData } from "./fixtures";
import { usageNdjson, type EnrichedUsageEvent } from "../../profiles/enrichedUsage";
import { DEFAULT_WORK_TYPES } from "../../profiles/tokenFlowData";

const NOW = Date.UTC(2026, 10, 13, 12);
const everything = { startMs: 0, endMs: NOW + 1 };
const profiles = () => createLensDemo(NOW).profiles;

describe("demo profiles", () => {
  it("builds a matrix whose rows are the overview's profiles and whose cells price only priced runs", async () => {
    const api = profiles();
    const overview = await api.overview(everything, "support_agent");
    const matrix = await api.matrix(everything, "support_agent");

    expect(matrix.profiles.map((profile) => profile.profile_id)).toEqual(overview.profiles.map((profile) => profile.profile_id));
    expect(matrix.cells.length).toBeGreaterThan(0);
    expect(matrix.cells.every((cell) => (cell.avg_cost_usd === null) === (cell.cost_observations === 0))).toBe(true);
    expect(new Set(matrix.models.map((model) => model.column_key))).toEqual(new Set(matrix.cells.map((cell) => cell.column_key)));
  });

  it("attributes each model call once and counts cost observations per request, not per run", async () => {
    const data = createLensDemoData(NOW);
    const [first, ...rest] = data.runs;
    const llm = first.trace.spans.find((span) => span.type === "llm");
    if (!llm) throw new Error("demo run has no model call");
    const extra = [
      { ...llm, span_id: "extra-priced", model: "demo-small-model", spend: 0.01 },
      { ...llm, span_id: "extra-unpriced", model: "demo-small-model", spend: null },
    ];
    const multi = { ...first, trace: { ...first.trace, spans: [...first.trace.spans, ...extra] } };
    const api = demoProfilesApi({ ...data, runs: [multi, ...rest] }, async () => []);
    const agent = first.trace.summary.agent_names[0];

    const overview = await api.overview(everything, agent);
    const matrix = await api.matrix(everything, agent);
    const calls = [multi, ...rest]
      .filter((run) => run.trace.summary.agent_names.includes(agent))
      .flatMap((run) => run.trace.spans.filter((span) => span.type === "llm"));
    const pricedCalls = calls.filter((call) => call.spend !== null);
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

    expect(overview.totals.requests).toBe(calls.length);
    expect(overview.totals.cost_observations).toBe(pricedCalls.length);
    expect(sum(overview.profiles.map((profile) => profile.cost_observations))).toBe(pricedCalls.length);
    expect(sum(matrix.cells.map((cell) => cell.request_count))).toBe(calls.length);
    expect(sum(matrix.cells.map((cell) => (cell.avg_cost_usd ?? 0) * cell.cost_observations))).toBeCloseTo(
      sum(pricedCalls.map((call) => call.spend ?? 0)),
      10,
    );
    expect(overview.totals.spend_usd).toBeCloseTo(sum(pricedCalls.map((call) => call.spend ?? 0)), 10);
  });

  it("opens a profile by id or by its older label link", async () => {
    const api = profiles();
    const [first] = (await api.overview(everything, "support_agent")).profiles;

    const byId = await api.detail(everything, "support_agent", first.profile_id);
    const byName = await api.detail(everything, "support_agent", first.name);

    expect(byName).toEqual(byId);
    expect(byId.runs).toHaveLength(first.run_count);
    expect(byId.definition).toBeNull();
  });

  it("rejects a profile the agent does not have", async () => {
    await expect(profiles().detail(everything, "support_agent", "task:missing")).rejects.toThrow(
      "Profile not found in this agent and time range",
    );
  });

  it("keeps task discovery off without contacting a model", async () => {
    const api = profiles();
    const settings = await api.settings("support_agent");
    const window = everything;

    expect(settings.settings.enabled).toBe(false);
    expect(await api.taxonomy("support_agent")).toEqual({ taxonomy: null, active: null, discovery_available: false, can_write: true });
    await expect(api.preview({ agent: "support_agent", window, maxRuns: 20 })).rejects.toThrow("The demo is read-only");
    await expect(api.discover({ agent: "support_agent", window, maxRuns: 20 })).rejects.toThrow("The demo is read-only");
    await expect(
      api.saveSettings({ agent: "support_agent", revision: 0, enabled: true, models: settings.defaults }),
    ).rejects.toThrow("The demo is read-only");
    await expect(api.activate("support_agent", 1, false)).rejects.toThrow("The demo is read-only");
  });

  it("keeps the token total and regroups it by work type once work types are enabled", async () => {
    const api = profiles();
    const window = { startMs: NOW - 86_400_000, endMs: NOW };
    const total = (flow: Awaited<ReturnType<typeof api.flow>>) =>
      flow.paths.reduce((sum, path) => sum + path.input_tokens + path.output_tokens, 0);
    const before = await api.flow(window, "support_agent");

    await api.startWorkTypes({
      agent: "support_agent",
      revision: 0,
      classification: "gpt-6.1-sol",
      start_ms: window.startMs,
      work_types: [
        { name: "Coding", description: "New code" },
        { name: "Admin work", description: "Chores" },
      ],
    });
    const after = await api.flow(window, "support_agent");

    expect(before.profiles.map((profile) => profile.name)).toEqual(["Unclassified"]);
    expect(after.profiles.map((profile) => profile.name)).toEqual(["Coding", "Admin work"]);
    expect(total(after) / total(before)).toBeCloseTo(1, 4);
    expect(after.paths.reduce((sum, path) => sum + path.request_count, 0)).toBe(
      (await api.overview(window, "support_agent")).totals.requests,
    );
    expect((await api.taxonomy("support_agent")).active?.tasks.map((task) => task.name)).toEqual(["Coding", "Admin work"]);
    expect((await api.taxonomy("research_agent")).active).toBeNull();
  });

  it("reconciles demo flow spend and request counts with the overview and includes errored Codex requests", async () => {
    const api = profiles();
    const agent = "support_agent";
    const window = { startMs: NOW - 86_400_000, endMs: NOW };
    await api.startWorkTypes({
      agent,
      revision: 0,
      classification: "gpt-6.1-sol",
      start_ms: window.startMs,
      work_types: DEFAULT_WORK_TYPES,
    });
    const chart = await api.flow(window, agent);
    const { totals } = await api.overview(window, agent);
    expect(chart.paths.reduce((sum, path) => sum + (path.spend_usd ?? 0), 0)).toBeCloseTo(totals.spend_usd!, 10);
    expect(chart.paths.reduce((sum, path) => sum + path.request_count, 0)).toBe(totals.requests);
    expect(Math.min(...chart.paths.map((path) => path.request_count))).toBeGreaterThan(0);
    expect(chart.paths).toEqual(expect.arrayContaining([
      expect.objectContaining({ harness: "codex", outcome: "errored", spend_usd: expect.any(Number) }),
      expect.objectContaining({ harness: "codex", outcome: "completed" }),
    ]));
  });

  it("keeps every displayed slice backed by a request in a narrow window", async () => {
    const api = profiles();
    const agent = "support_agent";
    const sample = (await api.flowSamples!(everything, agent))[0];
    const startMs = Date.parse(sample.event.occurred_at);
    const window = { startMs, endMs: startMs + 1 };
    const { totals } = await api.overview(window, agent);
    const { paths } = await api.flow(window, agent);

    expect(totals.requests).toBe(1);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toEqual(expect.objectContaining({ request_count: 1, spend_usd: totals.spend_usd }));
  });

  it("exports the exact harness, work type, token, and spend figures represented in the chart", async () => {
    const api = profiles();
    const chart = await api.flow(everything, "support_agent");
    const samples = await api.flowSamples!(everything, "support_agent");
    const decoded: EnrichedUsageEvent[] = usageNdjson(samples.map(({ event }) => event)).trim().split("\n").map((line) => JSON.parse(line));
    expect(decoded.map((event) => ({
      profile_id: event.work_type.id,
      column_key: `group:${event.model}`,
      outcome: event.outcome,
      harness: event.harness,
      request_count: event.request_count,
      input_tokens: event.tokens.input,
      output_tokens: event.tokens.output,
      spend_usd: event.cost_usd,
    }))).toEqual(chart.paths);
    expect(decoded[0].classification.prompt_chars_used).toBe(samples[0].prompt.length);
    expect(JSON.stringify(decoded[0])).not.toContain(samples[0].prompt);
  });
});
