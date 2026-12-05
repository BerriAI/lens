import { beforeEach, expect, it, vi } from "vitest";
import type { TracesApi } from "../traces/api";
import { companyTraces } from "./traceService";
import { companyDemo, demoDashboard } from "./demo";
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

it("lists a filtered view with one summary read that keeps the match order and skips unreadable traces", async () => {
  const matched = ["second", "gone", "first"].map((id) => ({ trace_id: id, trace_ref: `REF-${id.toUpperCase()}` }));
  const readable = [matched[0], matched[2]];
  network.mockImplementation(async (input) => {
    const url = new URL(String(input), "http://lens.test");
    return url.pathname.endsWith("/lens/company/matches")
      ? reply({ data: matched, next_cursor: "50" })
      : reply({ data: readable, next_cursor: null });
  });
  const api = companyTraces(base, "token", { ...period, match: "signal:tool-errors" }, null, defaultConfig);

  const page = await api.list(window, { sort: "start" });

  expect(page).toEqual({ data: readable, next_cursor: "50" });
  const [matches, summaries, ...rest] = requested();
  expect(rest).toEqual([]);
  expect(matches.pathname.endsWith("/lens/company/matches")).toBe(true);
  expect(Object.fromEntries(matches.searchParams)).toEqual({
    scope: "team:Engineering",
    start: "2026-05-01",
    end: "2026-05-30",
    match: "signal:tool-errors",
  });
  expect(summaries.pathname.endsWith("/v1/traces/summaries")).toBe(true);
  expect(summaries.searchParams.get("traces")).toBe("second:REF-SECOND,gone:REF-GONE,first:REF-FIRST");
  expect(new Headers(network.mock.calls[1][1]?.headers).get("x-lens-company-scope")).toBe("team%3AEngineering");
});

it("reads a full page of 50 matches with a single summary request", async () => {
  const matched = Array.from({ length: 50 }, (_, i) => ({ trace_id: `t${i}`, trace_ref: `REF-${i}` }));
  network
    .mockResolvedValueOnce(reply({ data: matched, next_cursor: "50" }))
    .mockResolvedValueOnce(reply({ data: matched, next_cursor: null }));
  const api = companyTraces(base, "token", { ...period, match: "model:gpt" }, null, defaultConfig);

  const page = await api.list(window, { sort: "start" });

  expect(page.data).toEqual(matched);
  expect(network).toHaveBeenCalledTimes(2);
  expect(requested()[1].searchParams.get("traces")?.split(",")).toHaveLength(50);
});

it.each([403, 503])("keeps the filtered page retryable when the summary read returns %i", async (status) => {
  network
    .mockResolvedValueOnce(reply({ data: [{ trace_id: "one", trace_ref: "REF-ONE" }], next_cursor: "50" }))
    .mockResolvedValueOnce(reply({ detail: "Could not read these traces" }, status));
  const api = companyTraces(base, "token", { ...period, match: "work:Research" }, null, defaultConfig);

  await expect(api.list(window, { sort: "start" })).rejects.toMatchObject({ status });
});

it("returns the cursor for a deleted page and reads the next page only when requested", async () => {
  const kept = { trace_id: "kept", trace_ref: "REF-KEPT" };
  network
    .mockResolvedValueOnce(reply({ data: [{ trace_id: "gone", trace_ref: "REF-GONE" }], next_cursor: "50" }))
    .mockResolvedValueOnce(reply({ data: [], next_cursor: null }))
    .mockResolvedValueOnce(reply({ data: [kept], next_cursor: null }))
    .mockResolvedValueOnce(reply({ data: [kept], next_cursor: null }));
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

it("reads signal flags for the listed traces from the server", async () => {
  network.mockImplementation(async () => reply({ "REF-A": { "tool-errors": 1 } }));
  const api = companyTraces(base, "token", { ...period, match: null }, null, defaultConfig);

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
