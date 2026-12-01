import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readRequest } from "../../../../tests/lens-test-utils";
import {
  renderWithProviders,
  testQueryClient,
} from "../../../../tests/test-utils";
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
  estimated_cost_usd: null,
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
    return Response.json(
      path === "/lens/admin/reports"
        ? { configured: false, reports: [] }
        : { signals: [] },
    );
  });
  const { configure } = renderReports();
  expect(
    await screen.findByRole("heading", { name: "Generate report" }),
  ).toBeVisible();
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
  expect(
    screen.getByRole("textbox", { name: "What to look for" }),
  ).toHaveTextContent("visible outcome");
  await user.click(screen.getByRole("button", { name: "Set up analysis" }));
  expect(configure).toHaveBeenCalledOnce();
  expect(
    screen.getByRole("button", { name: "Generate report" }),
  ).toBeDisabled();
});

it("opens completed reports for returning users with a direct route back to templates", async () => {
  network.mockResolvedValue(
    Response.json({ configured: true, reports: [summary] }),
  );
  const { onUrlUpdate } = renderReports();
  expect(
    await screen.findByRole("list", { name: "Completed reports" }),
  ).toBeVisible();
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Generate report" }));
  expect(screen.getByRole("button", { name: /Knowledge gaps/ })).toBeVisible();
  await waitFor(() =>
    expect(onUrlUpdate.mock.lastCall?.[0].queryString).toContain(
      "report_view=generate",
    ),
  );
});

it("plans the edited question and trace limit for explicit agents and restores a failed request", async () => {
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
    return Response.json(
      path === "/lens/admin/reports"
        ? { configured: true, reports: [] }
        : { signals: [] },
    );
  });
  const user = userEvent.setup();
  renderReports();
  await user.click(
    await screen.findByRole("button", { name: /Resolution quality/ }),
  );
  expect(
    screen.getByRole("button", { name: "Generate report" }),
  ).toBeDisabled();
  fireEvent.change(
    screen.getByRole("textbox", { name: "Question", exact: true }),
    {
      target: { value: request.question },
    },
  );
  fireEvent.change(screen.getByRole("textbox", { name: "What to look for" }), {
    target: { value: request.instructions },
  });
  fireEvent.change(
    screen.getByRole("spinbutton", { name: "Maximum traces (optional)" }),
    {
      target: { value: "25" },
    },
  );
  await user.click(screen.getByRole("button", { name: "Agents", exact: true }));
  await user.click(
    screen.getByRole("checkbox", { name: "Support", exact: true }),
  );
  await user.click(screen.getByRole("button", { name: "Agents", exact: true }));
  expect(
    await screen.findByText("42 matching traces · 3 selected for analysis"),
  ).toBeVisible();
  expect(
    screen.getByRole("spinbutton", { name: "Analysis spending limit (USD)" }),
  ).toHaveValue(10);
  expect(
    screen.getByText("Stops at your spending limit of $10.00."),
  ).toBeVisible();
  expect(planned).toHaveBeenLastCalledWith(
    expect.objectContaining({
      template: "custom",
      question: request.question,
      instructions: request.instructions,
      agents: ["Support"],
      budget_usd: 10,
      max_traces: 25,
    }),
  );
  expect(submitted).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Generate report" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The analysis model is unavailable.",
  );
  expect(submitted).toHaveBeenCalledWith(planned.mock.lastCall?.[0]);
  await user.click(screen.getByRole("button", { name: "Edit and try again" }));
  expect(
    screen.getByRole("textbox", { name: "Question", exact: true }),
  ).toHaveValue(request.question);
  expect(screen.getByRole("textbox", { name: "What to look for" })).toHaveValue(
    request.instructions,
  );
  expect(
    screen.getByRole("spinbutton", { name: "Maximum traces (optional)" }),
  ).toHaveValue(25);
  expect(
    screen.getByRole("button", { name: "Agents", exact: true }),
  ).toHaveTextContent("Support");
});

it("removing the last agent does not silently expand the scope to every agent", async () => {
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    if (path.endsWith("/plan")) return Response.json(plan);
    return Response.json(
      path === "/lens/admin/reports"
        ? { configured: true, reports: [] }
        : { signals: [] },
    );
  });
  const user = userEvent.setup();
  renderReports();
  await user.click(
    await screen.findByRole("button", { name: /Cost efficiency/ }),
  );
  await user.click(screen.getByRole("button", { name: "Agents", exact: true }));
  await user.click(
    screen.getByRole("checkbox", { name: "Coding", exact: true }),
  );
  await user.click(
    screen.getByRole("checkbox", { name: "Coding", exact: true }),
  );
  expect(
    screen.getByRole("checkbox", { name: "All agents", exact: true }),
  ).not.toBeChecked();
  expect(
    screen.getByRole("button", { name: "Generate report" }),
  ).toBeDisabled();
});

it("explains a custom To time later today before planning the report", async () => {
  const clock = vi.spyOn(Date, "now");
  const planned = vi.fn();
  network.mockImplementation(async (input, init) => {
    const { path, body } = await readRequest(input, init);
    if (path.endsWith("/plan")) {
      planned(body);
      return Response.json(plan);
    }
    return Response.json(
      path === "/lens/admin/reports"
        ? { configured: true, reports: [] }
        : { signals: [] },
    );
  });
  try {
    const user = userEvent.setup();
    renderReports("tab=reports&report_view=generate&report_template=custom");
    await user.click(
      await screen.findByRole("combobox", { name: "Time range" }),
    );
    await user.keyboard("{ArrowDown}");
    await user.click(
      await screen.findByRole("option", { name: "Custom dates" }),
    );
    clock.mockReturnValue(new Date("2026-11-30T12:00").getTime());
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "2026-11-29T12:00" },
    });
    fireEvent.change(screen.getByLabelText("To"), {
      target: { value: "2026-11-30T13:00" },
    });
    fireEvent.change(
      screen.getByRole("textbox", { name: "Question", exact: true }),
      { target: { value: request.question } },
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose a To time no later than one minute from now.",
    );
    expect(
      screen.getByRole("button", { name: "Generate report" }),
    ).toBeDisabled();
    expect(planned).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("explains viewer permissions and does not preflight a report", async () => {
  const planned = vi.fn();
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    if (path.endsWith("/plan")) planned();
    return Response.json(
      path === "/lens/admin/reports"
        ? { configured: true, reports: [] }
        : { signals: [] },
    );
  });
  renderReports(
    "tab=reports&report_view=generate&report_template=custom",
    true,
  );
  expect(
    await screen.findByText("An administrator can generate this report."),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Generate report" }),
  ).toBeDisabled();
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
            progress: {
              stage: "Investigating selected traces",
              model_calls: 1,
              tool_calls: 0,
              cost_usd: 0.1,
              updated_at: new Date().toISOString(),
            },
          },
    );
  });
  renderReports("tab=reports&report=report-id");
  expect(
    await screen.findByRole("region", { name: "Report progress" }),
  ).toBeVisible();
  expect(
    screen.getByRole("heading", { name: "Analyzing 3 sessions" }),
  ).toBeVisible();
  expect(screen.getByText("Reviewing sampled trace excerpts")).toBeVisible();
  expect(await screen.findByText(/About \d+s remaining/)).toBeVisible();
  expect(
    screen.getByText("Estimated analysis spend: $0.10 of $0.25 limit"),
  ).not.toBeVisible();
  expect(
    screen.queryByText(/until the analysis limit/),
  ).not.toBeInTheDocument();
});

it("shows real investigation activity without using old excerpt timings or implying selected traces were reviewed", async () => {
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    return Response.json(
      path === "/lens/admin/reports"
        ? {
            configured: true,
            reports: [{ ...summary, completed_at: "2026-11-30T00:00:22Z" }],
          }
        : {
            ...summary,
            created_at: new Date(Date.now() - 60_000).toISOString(),
            analysis_version: 1,
            status: "running",
            request: { ...request, budget_usd: 10 },
            metrics,
            sampled_traces: 3,
            progress: {
              stage: "Checking original evidence",
              coverage: { selected: 3, screened: 0, investigated: 0 },
              model_calls: 4,
              tool_calls: 9,
              subagents_started: 2,
              subagents_completed: 1,
              fetched_bytes: 1_250_000,
              fetched_sessions: 2,
              fetched_spans: 80,
              tasks: [
                {
                  id: "report:analysis",
                  label: request.question,
                  role: "main",
                  status: "running",
                  operations: [],
                },
                {
                  id: "delegate:commands",
                  label: "Compare failed test commands with successful retries",
                  role: "subagent",
                  status: "running",
                  operations: ["read", "python"],
                },
                {
                  id: "delegate:setup",
                  label: "Check repeated setup costs and counterexamples",
                  role: "subagent",
                  status: "completed",
                  operations: [],
                },
              ],
              cost_usd: 0.42,
              cost_is_estimate: true,
              updated_at: new Date().toISOString(),
            },
          },
    );
  });
  renderReports("tab=reports&report=report-id");
  expect(
    await screen.findByRole("heading", { name: "Analyzing 3 sessions" }),
  ).toBeVisible();
  const main = within(screen.getByRole("list", { name: "Main task" }));
  expect(main.getByText("Waiting for subagent findings")).toBeVisible();
  const subagents = within(
    screen.getByRole("list", { name: "Subagent tasks" }),
  );
  expect(
    subagents.getByText("Check repeated setup costs and counterexamples"),
  ).toBeVisible();
  expect(subagents.getByText("Completed")).toBeVisible();
  expect(subagents.queryByText("Running")).not.toBeInTheDocument();
  expect(
    screen.getByText("Compare failed test commands with successful retries"),
  ).toBeVisible();
  expect(subagents.getByText("Reading evidence · Analyzing")).toBeVisible();
  expect(
    screen.getByText("80 original spans opened across 2 traces"),
  ).not.toBeVisible();
  expect(screen.getByText("1.3 MB")).not.toBeVisible();
  expect(screen.getByText("Model calls")).not.toBeVisible();
  expect(screen.getByText("Tool calls")).not.toBeVisible();
  expect(
    screen.getByText("Estimated analysis spend: $0.42 of $10.00 limit"),
  ).not.toBeVisible();
  expect(
    screen.getByText(
      "About 23 min until the analysis limit at the current pace",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Based on elapsed time and estimated analysis spend so far. The report can finish earlier.",
    ),
  ).not.toBeVisible();
  await userEvent.setup().click(screen.getByText("Analysis details"));
  expect(
    screen.getByText("80 original spans opened across 2 traces"),
  ).toBeVisible();
  expect(screen.getByText("Model calls")).toBeVisible();
  expect(screen.getByText("Reviews returned")).toBeVisible();
  expect(screen.getByText("1.3 MB")).toBeVisible();
  expect(screen.getByText("1 of 2")).toBeVisible();
  expect(
    screen.getByText("Estimated analysis spend: $0.42 of $10.00 limit"),
  ).toBeVisible();
  expect(screen.queryByText("Traces reviewed")).not.toBeInTheDocument();
  expect(
    screen.getByText(
      "About 23 min until the analysis limit at the current pace",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Based on elapsed time and estimated analysis spend so far. The report can finish earlier.",
    ),
  ).toBeVisible();
  expect(
    screen.queryByText("Estimating time remaining…"),
  ).not.toBeInTheDocument();
  expect(screen.queryByText(/About \d+s remaining/)).not.toBeInTheDocument();
});

it("shows final report writing after the main investigation completes without a spend countdown", async () => {
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    return Response.json(
      path === "/lens/admin/reports"
        ? { configured: true, reports: [] }
        : {
            ...summary,
            created_at: new Date(Date.now() - 60_000).toISOString(),
            analysis_version: 1,
            status: "running",
            request: { ...request, budget_usd: 10 },
            metrics,
            sampled_traces: 3,
            progress: {
              stage: "Writing report",
              model_calls: 4,
              tool_calls: 9,
              cost_usd: 0.42,
              cost_is_estimate: false,
              tasks: [
                {
                  id: "report:analysis",
                  label: request.question,
                  role: "main",
                  status: "completed",
                  operations: [],
                },
              ],
              updated_at: new Date().toISOString(),
            },
          },
    );
  });
  renderReports("tab=reports&report=report-id");
  expect(
    await screen.findByRole("heading", { name: "Writing report" }),
  ).toBeVisible();
  const main = within(screen.getByRole("list", { name: "Main task" }));
  expect(main.getByText("Combining verified findings")).toBeVisible();
  expect(main.queryByText("Running")).not.toBeInTheDocument();
  expect(
    screen.queryByText("Writing the final report"),
  ).not.toBeInTheDocument();
  expect(
    screen.getByText("Analysis spend: $0.42 of $10.00 limit"),
  ).not.toBeVisible();
  await userEvent.setup().click(screen.getByText("Analysis details"));
  expect(
    screen.getByText("Analysis spend: $0.42 of $10.00 limit"),
  ).toBeVisible();
  expect(
    screen.queryByText(/until the analysis limit/),
  ).not.toBeInTheDocument();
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
              incomplete_reason:
                "The next model call would exceed the analysis budget. Some selected traces remain unexamined.",
              sections: [
                {
                  heading: "Escalate denied lookups",
                  observation: "The agent repeated a denied lookup.",
                  recommendation:
                    "Stop retrying permission errors and open a support handoff.",
                  verification:
                    "Replay the denied lookup and confirm the handoff includes the request context.",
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
  expect(
    await screen.findByText(/Findings are based on excerpts from 3 of 42/),
  ).toBeVisible();
  const actions = screen.getByRole("region", { name: "Recommended changes" });
  expect(
    within(
      screen.getByRole("complementary", { name: "Review limits" }),
    ).getByText(/Some selected traces remain unexamined/),
  ).toBeVisible();
  expect(
    within(actions).getByText(
      "Stop retrying permission errors and open a support handoff.",
    ),
  ).toBeVisible();
  expect(
    within(actions).getByRole("link", { name: "Escalate denied lookups" }),
  ).toHaveAttribute("href", "#report-finding-0");
  expect(screen.getByText(/Replay the denied lookup/)).toBeVisible();
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Resolve an order lookup" }));
  expect(openTrace).toHaveBeenCalledWith({
    traceId: "trace-id",
    traceRef: "trace-ref",
  });
});

it("hides an entirely unclassified workstream table without hiding trace counts or report coverage", async () => {
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    return Response.json(
      path === "/lens/admin/reports"
        ? { configured: true, reports: [summary] }
        : {
            ...summary,
            template: "cost",
            analysis_version: 1,
            request: { ...request, template: "cost" },
            sampled_traces: 100,
            metrics: {
              ...metrics,
              traces: 100,
              traces_with_root: 100,
              workstreams: [
                {
                  name: "Unclassified",
                  traces: 100,
                  tokens: 1000,
                  spend: 0.42,
                },
              ],
            },
            document: {
              summary: "No supported workflow change was found.",
              sections: [],
            },
            citations: [],
          },
    );
  });
  renderReports("tab=reports&report=report-id");
  expect(
    await screen.findByText(/Full evidence from 100 of 100 matching traces/),
  ).toBeVisible();
  const measurements = within(
    screen.getByRole("region", { name: "Report measurements" }),
  );
  expect(measurements.getByText("Matching traces")).toBeVisible();
  expect(measurements.getByText("100")).toBeVisible();
  expect(
    screen.queryByRole("heading", { name: "Where the work and spend go" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  expect(screen.queryByText("Unclassified")).not.toBeInTheDocument();
});
