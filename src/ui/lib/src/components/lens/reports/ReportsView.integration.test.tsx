import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readRequest } from "../../../../tests/lens-test-utils";
import { renderWithProviders, testQueryClient } from "../../../../tests/test-utils";
import { LensServicesProvider, liveLensServices } from "../data/LensServices";
import { ReportsView } from "./ReportsView";
import type { ReportMetrics, ReportRequest } from "./types";

const network = vi.fn<typeof fetch>();
const services = liveLensServices("test-token");
const metrics: ReportMetrics = {
  traces: 42,
  traces_with_root: 42,
  model_spans: 80,
  model_spans_with_tokens: 78,
  tool_calls: 80,
  tool_failures: 4,
  tool_retry_candidates: 2,
  input_tokens: 1000,
  output_tokens: 200,
  prompt_cache_input_tokens: 600,
  prompt_cache_read_tokens: 400,
  prompt_cache_write_tokens: 200,
  recorded_spend_usd: 0.42,
  traces_with_spend: 40,
  workstreams: [],
};
const plan = {
  metrics,
  sampled_traces: 3,
  estimated_cost_usd: 0.01,
  issue: null,
};
const request: ReportRequest = {
  template: "custom",
  question: "Which support handoffs should we fix?",
  instructions: "Inspect failed handoffs.",
  start: "2026-11-23T00:00:00Z",
  end: "2026-11-30T00:00:00Z",
  agents: ["Support"],
  filters: [],
  budget_usd: 0.25,
};
const summary = {
  id: "report-id",
  question: request.question,
  template: "custom",
  status: "completed",
  created_at: request.end,
};

beforeEach(() => {
  testQueryClient.clear();
  network.mockReset();
  vi.stubGlobal("fetch", network);
});
afterEach(() => vi.unstubAllGlobals());

function renderReports(searchParams = "tab=reports", readOnly = false) {
  const onUrlUpdate = vi.fn();
  const configure = vi.fn();
  const openTrace = vi.fn();
  renderWithProviders(
    <LensServicesProvider services={services}>
      <ReportsView
        agents={["Support", "Coding"]}
        demo={false}
        readOnly={readOnly}
        onConfigure={configure}
        onOpenTrace={openTrace}
      />
    </LensServicesProvider>,
    { searchParams, onUrlUpdate },
  );
  return { configure, onUrlUpdate, openTrace };
}

it("opens the template gallery on first use and lets users choose before model setup", async () => {
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    return Response.json(path === "/lens/admin/reports" ? { configured: false, reports: [] } : { signals: [] });
  });
  const { configure } = renderReports();
  expect(await screen.findByRole("heading", { name: "Generate report" })).toBeVisible();
  expect(
    screen.getByRole("button", {
      name: /Cost efficiency.*Run on coding agents/,
    }),
  ).toBeVisible();
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", {
      name: /Resolution quality.*Run on support agents/,
    }),
  );
  expect(screen.getByRole("textbox", { name: "What to look for" })).toHaveTextContent("visible outcome");
  await user.click(screen.getByRole("button", { name: "Set up analysis" }));
  expect(configure).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Generate report" })).toBeDisabled();
});

it("opens completed reports for returning users with a direct route back to templates", async () => {
  network.mockResolvedValue(Response.json({ configured: true, reports: [summary] }));
  const { onUrlUpdate } = renderReports();
  expect(await screen.findByRole("list", { name: "Completed reports" })).toBeVisible();
  await userEvent.setup().click(screen.getByRole("button", { name: "Generate report" }));
  expect(screen.getByRole("button", { name: /Knowledge gaps/ })).toBeVisible();
  await waitFor(() => expect(onUrlUpdate.mock.lastCall?.[0].queryString).toContain("report_view=generate"));
});

it("plans the edited question and instructions for explicit agents and restores a failed request", async () => {
  const planned = vi.fn();
  const submitted = vi.fn();
  network.mockImplementation(async (input, init) => {
    const { path, method, body } = await readRequest(input, init);
    if (path === "/lens/admin/reports/plan") {
      planned(body);
      return Response.json(plan);
    }
    if (path === "/lens/admin/reports" && method === "POST") {
      submitted(body);
      return Response.json({ ...summary, status: "running" }, { status: 202 });
    }
    if (path === "/lens/admin/reports/report-id")
      return Response.json({
        ...summary,
        status: "failed",
        request: submitted.mock.lastCall?.[0],
        metrics: null,
        error: "The analysis model is unavailable.",
      });
    return Response.json(path === "/lens/admin/reports" ? { configured: true, reports: [] } : { signals: [] });
  });
  const user = userEvent.setup();
  renderReports();
  await user.click(await screen.findByRole("button", { name: /Resolution quality/ }));
  expect(screen.getByRole("button", { name: "Generate report" })).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "Question", exact: true }), {
    target: { value: request.question },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "What to look for" }), {
    target: { value: request.instructions },
  });
  await user.click(screen.getByRole("button", { name: "Agents", exact: true }));
  await user.click(screen.getByRole("checkbox", { name: "Support", exact: true }));
  await user.click(screen.getByRole("button", { name: "Agents", exact: true }));
  expect(await screen.findByText("42 matching traces · 3 sampled for analysis")).toBeVisible();
  expect(planned).toHaveBeenLastCalledWith(
    expect.objectContaining({
      template: "custom",
      question: request.question,
      instructions: request.instructions,
      agents: ["Support"],
    }),
  );
  expect(submitted).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Generate report" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The analysis model is unavailable.");
  expect(submitted).toHaveBeenCalledWith(planned.mock.lastCall?.[0]);
  await user.click(screen.getByRole("button", { name: "Edit and try again" }));
  expect(screen.getByRole("textbox", { name: "Question", exact: true })).toHaveValue(request.question);
  expect(screen.getByRole("textbox", { name: "What to look for" })).toHaveValue(request.instructions);
  expect(screen.getByRole("button", { name: "Agents", exact: true })).toHaveTextContent("Support");
});

it("removing the last agent does not silently expand the scope to every agent", async () => {
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    if (path.endsWith("/plan")) return Response.json(plan);
    return Response.json(path === "/lens/admin/reports" ? { configured: true, reports: [] } : { signals: [] });
  });
  const user = userEvent.setup();
  renderReports();
  await user.click(await screen.findByRole("button", { name: /Cost efficiency/ }));
  await user.click(screen.getByRole("button", { name: "Agents", exact: true }));
  await user.click(screen.getByRole("checkbox", { name: "Coding", exact: true }));
  await user.click(screen.getByRole("checkbox", { name: "Coding", exact: true }));
  expect(screen.getByRole("checkbox", { name: "All agents", exact: true })).not.toBeChecked();
  expect(screen.getByRole("button", { name: "Generate report" })).toBeDisabled();
});

it("explains viewer permissions and does not preflight a report", async () => {
  const planned = vi.fn();
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    if (path.endsWith("/plan")) planned();
    return Response.json(path === "/lens/admin/reports" ? { configured: true, reports: [] } : { signals: [] });
  });
  renderReports("tab=reports&report_view=generate&report_template=custom", true);
  expect(await screen.findByText("An administrator can generate this report.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Generate report" })).toBeDisabled();
  expect(planned).not.toHaveBeenCalled();
});

it("shows persisted progress and an ETA when reopening a running report", async () => {
  const created = new Date(Date.now() - 10_000).toISOString();
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    return Response.json(
      path === "/lens/admin/reports"
        ? {
            configured: true,
            reports: [
              {
                ...summary,
                created_at: "2026-11-29T00:00:00Z",
                completed_at: "2026-11-29T00:01:00Z",
              },
            ],
          }
        : {
            ...summary,
            created_at: created,
            status: "running",
            request,
            metrics: { traces: 42 },
            sampled_traces: 3,
          },
    );
  });
  renderReports("tab=reports&report=report-id");
  expect(await screen.findByRole("region", { name: "Report progress" })).toBeVisible();
  expect(screen.getByText("Analyze 3 sampled traces and write the report")).toBeVisible();
  expect(await screen.findByText(/About \d+s remaining/)).toBeVisible();
});

it("renders actionable findings, readable citations, and partial coverage", async () => {
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    return Response.json(
      path === "/lens/admin/reports"
        ? { configured: true, reports: [summary] }
        : {
            ...summary,
            request,
            sampled_traces: 3,
            metrics,
            document: {
              summary: "Route permission failures to a human.",
              sections: [
                {
                  heading: "Escalate denied lookups",
                  observation: "The agent repeated a denied lookup.",
                  recommendation: "Stop retrying permission errors and open a support handoff.",
                  verification: "Replay the denied lookup and confirm the handoff includes the request context.",
                  citations: [0],
                },
              ],
            },
            citations: [
              {
                name: "Resolve an order lookup",
                trace_id: "trace-id",
                trace_ref: "trace-ref",
              },
            ],
          },
    );
  });
  const { openTrace } = renderReports("tab=reports&report=report-id");
  expect(await screen.findByText(/Findings are based on excerpts from 3 of 42/)).toBeVisible();
  const actions = screen.getByRole("region", { name: "Recommended changes" });
  expect(within(actions).getByText("Stop retrying permission errors and open a support handoff.")).toBeVisible();
  expect(within(actions).getByRole("link", { name: "Escalate denied lookups" })).toHaveAttribute(
    "href",
    "#report-finding-0",
  );
  expect(screen.getByText(/Replay the denied lookup/)).toBeVisible();
  await userEvent.setup().click(screen.getByRole("button", { name: "Resolve an order lookup" }));
  expect(openTrace).toHaveBeenCalledWith({
    traceId: "trace-id",
    traceRef: "trace-ref",
  });
});
