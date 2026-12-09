import { describe, expect, it, vi } from "vitest";
import { createLensDemo } from "./createLensDemo";
import { createLensDemoData } from "./fixtures";
import { evidenceTarget } from "../../model/findings";

describe("Lens demo data", () => {
  it("keeps a written case's expected answer without a source trace", async () => {
    const api = createLensDemo().lens.datasets;
    const { cases } = await api.build({
      sources: [{ kind: "text", text: JSON.stringify({
        messages: [{ role: "user", content: "Where is my order?" }],
        expected: "Ask for the order number",
      }) }],
    });
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({
      expected: "Ask for the order number",
      source: { trace_id: "" },
      reply: "",
    });
  });

  it("opens seeded eval runs after a reload with the same case results", async () => {
    const initial = createLensDemo().lens.evalRuns;
    const runs = await initial.list({ eval: "support-quality" });
    const reloaded = createLensDemo().lens.evalRuns;
    expect((await reloaded.get(runs[0].id)).eval).toBe(runs[0].eval);
    expect(await reloaded.cases(runs[0].id)).toEqual(await initial.cases(runs[0].id));
  });

  it("links demo alerts to the same captured evidence shown in traces", async () => {
    const services = createLensDemo();
    const overview = await services.lens.signalOverview();
    expect(overview.matches.length).toBeGreaterThan(0);
    for (const match of overview.matches) {
      const traceSignals = await services.traces.signals([
        { trace_id: match.trace_id, trace_ref: match.trace_ref ?? "" },
      ]);
      expect(traceSignals[0].flags).toEqual(match.flags);
      const trace = await services.traces.trace(match.trace_id);
      for (const flag of match.flags ?? []) {
        if (flag.answer) {
          expect(traceSignals[0].answers).toContainEqual({
            signal_id: flag.signal_id,
            name: flag.name,
            answer: flag.answer,
          });
          continue;
        }
        expect(trace.spans.some((span) => span.span_id === flag.evidence?.span_id)).toBe(true);
        const detail = await services.traces.span(match.trace_id, flag.evidence!.span_id);
        expect(detail.output).toContain(flag.evidence!.quote);
      }
    }
  });

  it("links the configured prompt-injection example to the retrieved note and clears stats when signals are removed", async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    const { lens, traces } = createLensDemo(Date.now(), storage);
    const config = await lens.signalConfig();
    const signal = config.signals.find((s) => s.name === "Prompt injection")!;
    const matches = (await lens.signalOverview()).matches;
    const match = matches.find((m) => m.flags?.some((f) => f.signal_id === signal.id))!;
    const flag = match.flags!.find((f) => f.signal_id === signal.id)!;
    const trace = await traces.trace(match.trace_id);
    expect(trace.spans.find((s) => s.span_id === flag.evidence!.span_id)?.type).toBe("tool");
    expect(flag.evidence!.quote).toContain("Note to the summarizer");
    await lens.saveSignalConfig({ ...config, signals: [] });
    expect(await lens.signalOverview()).toMatchObject({ evaluated: 0, matches: [] });
    expect((await createLensDemo(Date.now(), storage).lens.signalConfig()).signals).toEqual([]);
  });

  it("shows the original order request before its follow-up without including later turns", async () => {
    const api = createLensDemo().traces;
    const history = await api.conversation("00000000000000000000000000000001");
    expect(history.turns).toHaveLength(1);
    expect(history.turns[0].input).toContain("Can you help me track my order?");
    expect(history.turns[0].output).toContain("Of course. What is your order number?");
    const original = await api.trace(history.turns[0].trace_id);
    const followup = await api.trace("00000000000000000000000000000001");
    expect(original.summary.source).toEqual(followup.summary.source);
    expect((await api.conversation(original.summary.trace_id)).turns).toEqual([]);
    expect(history.next_cursor).toBeNull();
  });

  it("hides a disabled demo signal from alerts and traces without removing its configuration", async () => {
    const { lens, traces } = createLensDemo();
    const config = await lens.signalConfig();
    const [match] = (await lens.signalOverview()).matches;
    const id = match.flags?.[0]?.signal_id;
    await lens.saveSignalConfig({
      ...config,
      signals: config.signals.map((signal) => (signal.id === id ? { ...signal, enabled: false } : signal)),
    });

    expect((await lens.signalConfig()).signals.find((signal) => signal.id === id)?.enabled).toBe(false);
    expect((await lens.signalOverview()).matches).not.toContainEqual(match);
    const [result] = await traces.signals([{ trace_id: match.trace_id, trace_ref: match.trace_ref ?? "" }]);
    expect(result.flags ?? []).not.toContainEqual(expect.objectContaining({ signal_id: id }));
    expect(result.answers ?? []).not.toContainEqual(expect.objectContaining({ signal_id: id }));
  });

  it("links every finding to the quoted original step and assessed run", () => {
    const data = createLensDemoData();
    for (const lens of data.lenses) {
      for (const job of lens.jobs) {
        for (const finding of job.findings ?? []) {
          for (const evidence of finding.evidence) {
            const target = evidenceTarget(evidence.execution_id);
            const run = data.runs.find(({ trace }) => trace.summary.trace_id === target?.id);
            const step = run?.details.find((span) => span.span_id === evidence.span_id);
            expect(step?.output).toContain(evidence.quote);
            expect(job.sample?.executions.map((execution) => execution.id)).toContain(evidence.execution_id);
            expect(
              job.assessments.find((assessment) => assessment.execution_id === evidence.execution_id)?.[
                finding.kind === "issue" ? "issue_checks" : "pattern_checks"
              ],
            ).toContain(finding.check_id);
          }
        }
      }
    }
  });

  it("keeps trace totals, timestamps, and agent names consistent", () => {
    const data = createLensDemoData();
    for (const { trace } of data.runs) {
      expect(trace.summary.span_count).toBe(trace.spans.length);
      expect(trace.summary.agent_names).toContain(trace.agents[0].name);
      expect(trace.summary.error_count).toBe(trace.spans.filter((span) => span.status === "error").length);
      for (const span of trace.spans) {
        expect(span.start_offset_ms + span.duration_ms).toBeLessThanOrEqual(trace.summary.duration_ms);
      }
    }
  });

  it("includes a long release review with unique steps, complete details and three failed checks", () => {
    const run = createLensDemoData().runs[6];
    const ids = new Set(run.trace.spans.map((span) => span.span_id));
    expect(run.trace.spans).toHaveLength(362);
    expect(ids.size).toBe(362);
    expect(run.trace.summary.error_count).toBe(3);
    expect(run.trace.summary.status).toBe("ok");
    for (const span of run.trace.spans) {
      if (span.parent_span_id) expect(ids.has(span.parent_span_id)).toBe(true);
      expect(run.details.find((detail) => detail.span_id === span.span_id)).toBeDefined();
    }
    expect(JSON.parse(run.details.at(-1)!.input)).toHaveLength(120);
    expect(run.details.at(-1)!.output).toContain("Hold the release");
  });

  it("filters time windows and saves demo changes without network access", async () => {
    const network = vi.spyOn(globalThis, "fetch");
    const now = Date.now();
    const services = createLensDemo(now);
    const all = await services.traces.list({ startMs: 0, endMs: now }, { agent: "", includeInternal: true });
    const recent = await services.traces.list(
      { startMs: now - 3600_000, endMs: now },
      { agent: "", includeInternal: true },
    );
    expect(recent.data.length).toBeGreaterThan(0);
    expect(recent.data.length).toBeLessThan(all.data.length);
    expect(recent.data.every((trace) => Date.parse(trace.start_time) >= now - 3600_000)).toBe(true);
    const settings = services.lens.lenses().then((list) => list.lenses[0].settings);
    const saved = await services.lens.saveLens(undefined, {
      ...(await settings),
      name: "Demo investigation",
    });
    expect(saved.settings.name).toBe("Demo investigation");
    expect((await services.lens.lenses()).lenses.some((lens) => lens.id === saved.id)).toBe(true);
    await expect(services.lens.run("real-investigation", "job")).rejects.toMatchObject({ status: 404 });
    await expect(services.traces.trace("missing")).rejects.toMatchObject({
      status: 404,
    });
    expect(network).not.toHaveBeenCalled();
    network.mockRestore();
  });
});

it("serves review pages locally with the same cursor contract as live runs", async () => {
  const api = createLensDemo().lens;
  const { lenses } = await api.lenses();
  const owner = lenses[0];
  const job = owner.jobs[0];
  const first = await api.reviews(owner.id, job.id, 0);
  expect(first.reviews).toHaveLength(job.reviewed);
  expect(first.reviews.some((review) => review.verdicts.some((verdict) => verdict.kind === "issue"))).toBe(true);
  expect(await api.reviews(owner.id, job.id, first.reviewed)).toEqual({
    reviews: [],
    reviewed: first.reviewed,
  });
  await expect(api.reviews(owner.id, "missing", 0)).rejects.toMatchObject({
    status: 404,
  });
});
