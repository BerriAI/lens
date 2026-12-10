import { beforeEach, expect, it, vi } from "vitest";
import type { TracesApi } from "../traces/api";
import { companyTraces } from "./traceService";
import { companyDemo, demoDashboard, demoRun, demoSummary } from "./demo";
import { defaultConfig } from "./types";

const network = vi.fn<typeof fetch>();
const base = {} as TracesApi;
const period = { scope: "team:Engineering", start: "2026-05-01", end: "2026-05-30", updated: 0 };
const window = { startMs: 0, endMs: Date.parse("2026-06-01"), cursor: null };
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const requested = () => network.mock.calls.map(([input]) => new URL(String(input), "http://lens.test"));

beforeEach(() => {
  vi.stubGlobal("fetch", network);
  network.mockReset();
});

it.each([null, "work:Support"])("includes internal runs on request and preserves the agent for %s", async (match) => {
  const data = [
    { trace_id: "chat", agent: "support", internal: false },
    { trace_id: "startup", agent: "support", internal: true },
    { trace_id: "research", agent: "research", internal: false },
  ];
  network.mockImplementation(async (input) => {
    const query = new URL(String(input), "http://lens.test").searchParams;
    const runs = data.filter((run) =>
      (!query.get("agent") || query.get("agent") === run.agent) &&
      (query.get("include_internal") === "true" || !run.internal),
    );
    return reply({ data: runs, summaries: runs, next_cursor: null });
  });
  const api = companyTraces(base, "token", { ...period, match }, null, defaultConfig);
  const list = async (includeInternal: boolean) =>
    (await api.list(window, { agent: "support", includeInternal, sort: "start" })).data.map((r) => r.trace_id);
  expect(await list(false)).toEqual(["chat"]);
  expect(await list(true)).toEqual(["chat", "startup"]);
});

it("filters sample drilldowns by agent and internal runs before pagination", async () => {
  const now = Date.parse("2026-05-30T12:00:00Z");
  const [entry] = companyDemo(now);
  const normal = { ...entry, id: "model", team: "Engineering" };
  const startup = { ...normal, id: "startup", tools: 0, metrics: { ...normal.metrics, calls: 0 } };
  const other = Array.from({ length: 55 }, (_, i) => ({ ...normal, id: String(i), team: "Operations" }));
  const rows = [...other, normal, startup];
  const match = "work:Support";
  const index = { matches: { [match]: rows.map((row) => row.id) }, scores: {} };
  const api = companyTraces(base, "token", { ...period, scope: "all", match }, { rows, index }, defaultConfig);
  const list = (includeInternal: boolean) =>
    api.list({ startMs: 0, endMs: now + 1 }, { agent: "Codex", includeInternal, sort: "start" });
  const page = await list(false);
  expect(page.data.map((row) => row.trace_id)).toEqual(["model"]);
  expect(page.next_cursor).toBeNull();
  expect((await list(true)).data.map((row) => row.trace_id)).toEqual(["model", "startup"]);
});

it("recognizes existing trace history when the workspace has only internal runs", async () => {
  network.mockImplementation(async (input) => {
    const showInternal = new URL(String(input), "http://lens.test").searchParams.get("include_internal") === "true";
    return reply({ data: showInternal ? [{ trace_id: "startup" }] : [], next_cursor: null });
  });
  const api = companyTraces(base, "token", { ...period, match: null }, null, defaultConfig);
  expect((await api.list(window, { agent: "", includeInternal: false, sort: "start" })).data).toEqual([]);
  expect(await api.anyRecorded()).toBe(true);
});

it("lists a filtered view from the server's matches and skips traces that can no longer be read", async () => {
  network.mockImplementation(async (input) => {
    const url = new URL(String(input), "http://lens.test");
    if (url.pathname.endsWith("/lens/company/matches"))
      return reply({
        data: [
          { trace_id: "kept", trace_ref: "REF-KEPT" },
          { trace_id: "gone", trace_ref: "REF-GONE" },
        ],
        next_cursor: "50",
      });
    return url.pathname.endsWith("/v1/traces/kept")
      ? reply({ summary: { trace_id: "kept", trace_ref: "REF-KEPT" }, spans: [], agents: [] })
      : reply({ detail: "Trace gone not found" }, 404);
  });
  const api = companyTraces(base, "token", { ...period, match: "signal:tool-errors" }, null, defaultConfig);

  const page = await api.list(window, { sort: "start" });

  expect(page).toEqual({ data: [{ trace_id: "kept", trace_ref: "REF-KEPT" }], next_cursor: "50" });
  const matches = requested().find((url) => url.pathname.endsWith("/lens/company/matches"))!;
  expect(Object.fromEntries(matches.searchParams)).toEqual({
    scope: "team:Engineering",
    start: "2026-05-01",
    end: "2026-05-30",
    match: "signal:tool-errors",
    summaries: "true",
  });
  expect(requested().some((url) => url.pathname.endsWith("/v1/traces"))).toBe(false);
});

it.each([
  [null, "/lens/traces/chats"],
  ["work:Research", "/lens/company/matches"],
])("filters chats inside the selected scope before fetching the first page for %s", async (match, path) => {
  network.mockResolvedValueOnce(reply({ data: [], summaries: [], next_cursor: null }));
  const api = companyTraces(base, "token", { ...period, match }, null, defaultConfig);
  await api.list(window, { chatsOnly: true, includeInternal: false, agent: "", sort: "start" });
  const [url] = requested();
  expect(url.pathname).toBe(path);
  expect(url.searchParams.get(match ? "scope" : "company_scope")).toBe(period.scope);
  if (match) expect(url.searchParams.get("chats_only")).toBe("true");
});

it("opens a Work drill-down from the summaries returned with its matches", async () => {
  const summary = { trace_id: "kept", trace_ref: "REF-KEPT", name: "Fix build", llm_calls: 3 };
  network.mockResolvedValueOnce(reply({
    data: [{ trace_id: "kept", trace_ref: "REF-KEPT" }],
    summaries: [summary],
    next_cursor: "50",
  }));
  const api = companyTraces(base, "token", { ...period, match: "work:Debugging" }, null, defaultConfig);

  await expect(api.list(window, { sort: "start" })).resolves.toEqual({ data: [summary], next_cursor: "50" });
  expect(network).toHaveBeenCalledOnce();
});

it.each([403, 503])("keeps the filtered page retryable when a trace read returns %i", async (status) => {
  network
    .mockResolvedValueOnce(reply({ data: [{ trace_id: "one", trace_ref: "REF-ONE" }], next_cursor: "50" }))
    .mockResolvedValueOnce(reply({ detail: "Could not read this trace" }, status));
  const api = companyTraces(base, "token", { ...period, match: "work:Research" }, null, defaultConfig);

  await expect(api.list(window, { sort: "start" })).rejects.toMatchObject({ status });
});

it("returns the cursor for a deleted page and reads the next page only when requested", async () => {
  const kept = { trace_id: "kept", trace_ref: "REF-KEPT" };
  network
    .mockResolvedValueOnce(reply({ data: [{ trace_id: "gone", trace_ref: "REF-GONE" }], next_cursor: "50" }))
    .mockResolvedValueOnce(reply({ detail: "Trace not found" }, 404))
    .mockResolvedValueOnce(reply({ data: [kept], next_cursor: null }))
    .mockResolvedValueOnce(reply({ summary: kept }));
  const api = companyTraces(base, "token", { ...period, match: "work:Research" }, null, defaultConfig);

  const first = await api.list(window, { sort: "start" });
  expect(first).toEqual({ data: [], next_cursor: "50" });
  expect(network).toHaveBeenCalledTimes(2);
  await expect(api.list({ ...window, cursor: first.next_cursor }, { sort: "start" }))
    .resolves.toEqual({ data: [kept], next_cursor: null });
  expect(requested()[2].searchParams.get("cursor")).toBe("50");
});

it.each(["50", "49", "invalid"])("rejects a match cursor that cannot advance from 50 to %s", async (next) => {
  network.mockResolvedValueOnce(reply({ data: [], next_cursor: next }));
  const api = companyTraces(base, "token", { ...period, match: "work:Research" }, null, defaultConfig);

  await expect(api.list({ ...window, cursor: "50" }, { sort: "start" })).rejects.toThrow(/cursor/i);
  expect(network).toHaveBeenCalledOnce();
});

it("returns empty flags without querying storage when there are no signals", async () => {
  const api = companyTraces(base, "token", { ...period, match: null }, null, { ...defaultConfig, signals: [] });
  const signals = await api.signals([{ trace_id: "a", trace_ref: "REF-A" }]);
  expect(signals).toMatchObject([{ trace_id: "a", flags: [] }]);
  expect(network).not.toHaveBeenCalled();
});

it("reads signal flags for the listed traces from the server", async () => {
  network.mockImplementation(async () => reply({ "REF-A": { "tool-errors": 1 } }));
  const api = companyTraces(base, "token", { ...period, match: null }, null, { ...defaultConfig,
    signals: [{ id: "tool-errors", name: "Repeated step errors", kind: "metadata", field: "tool_errors", minimum: 2 }],
  });

  const signals = await api.signals([
    { trace_id: "a", trace_ref: "REF-A" },
    { trace_id: "b", trace_ref: "REF-B" },
  ]);

  expect(signals.map((s) => s.flags)).toEqual([
    [{ signal_id: "tool-errors", name: "Repeated step errors", score: 1 }],
    [],
  ]);
  expect(requested()[0].searchParams.get("refs")).toBe("REF-A,REF-B");
});

it("filters demo traces by the selected opportunity without the network", async () => {
  const now = Date.parse("2026-05-30T12:00:00Z");
  const rows = companyDemo(now);
  const config = { ...defaultConfig, model: "GPT Luna" };
  const { dashboard, index } = demoDashboard(rows, "all", 0, now + 1, config, true, now);
  const api = companyTraces(
    base,
    "token",
    { scope: "all", start: "2026-05-01", end: "2026-05-30", match: "opportunity:batch", updated: 0 },
    { rows, index },
    config,
  );

  let cursor: string | null = null;
  let listed = 0;
  do {
    const page = await api.list({ startMs: 0, endMs: now + 1, cursor }, { sort: "start" });
    listed += page.data.length;
    cursor = page.next_cursor ?? null;
  } while (cursor);

  expect(dashboard.opportunities.batch.traces).toBeGreaterThan(0);
  expect(listed).toBe(dashboard.opportunities.batch.traces);
  expect(network).not.toHaveBeenCalled();
});

it("counts only metadata opportunities in demo savings when no model is configured", () => {
  const now = Date.parse("2026-05-30T12:00:00Z");
  const rows = companyDemo(now);
  const { dashboard } = demoDashboard(rows, "all", 0, now + 1, defaultConfig, false, now);

  expect(Object.keys(dashboard.opportunities).every((id) => ["cache", "pages", "failures"].includes(id))).toBe(true);
  expect(dashboard.metadata_savings).toBe(dashboard.savings);
});

it("opens a busy company trace with unique steps and lists its recorded reply and end time", () => {
  const now = Date.parse("2026-05-30T12:00:00Z");
  const busy = companyDemo(now).reduce((a, b) => (a.metrics.calls > b.metrics.calls ? a : b));
  const { trace, details } = demoRun(busy);
  const summary = demoSummary(busy);
  const ids = new Set(trace.spans.map((s) => s.span_id));
  expect(ids.size).toBe(summary.span_count);
  expect(
    trace.spans.every(
      (s) => s.parent_span_id === null || (s.parent_span_id !== s.span_id && ids.has(s.parent_span_id)),
    ),
  ).toBe(true);
  expect(details.map((s) => s.span_id)).toEqual(trace.spans.map((s) => s.span_id));
  const reply = details.findLast((s) => trace.spans.find((p) => p.span_id === s.span_id)?.type === "llm")!;
  expect(summary.output_preview).toBe(JSON.parse(reply.output)[0].content);
  expect(Date.parse(summary.last_activity_time!)).toBe(Date.parse(summary.start_time) + summary.duration_ms);
});

it("forwards company_scope as a query parameter on trace requests", async () => {
  network.mockImplementation(async () => reply({ data: [], next_cursor: null, turns: [], spans: [], agents: [] }));
  const api = companyTraces(base, "token", { ...period, scope: "user:owner-1", match: null }, null, defaultConfig);

  await api.list(window, { sort: "start" });
  await api.trace("trace-1", "ref-1");
  await api.span("trace-1", "span-1", "ref-1");
  await api.conversation("trace-1", "ref-1");

  expect(requested().map((url) => [url.pathname, url.searchParams.get("company_scope")])).toEqual([
    ["/v1/traces", "user:owner-1"],
    ["/v1/traces/trace-1", "user:owner-1"],
    ["/v1/traces/trace-1/spans/span-1", "user:owner-1"],
    ["/lens/traces/trace-1/conversation", "user:owner-1"],
  ]);
});
