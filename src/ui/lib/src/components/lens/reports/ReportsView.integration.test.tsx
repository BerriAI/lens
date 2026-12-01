import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readRequest } from "../../../../tests/lens-test-utils";
import { renderWithProviders, testQueryClient } from "../../../../tests/test-utils";
import { LensServicesProvider, liveLensServices } from "../data/LensServices";
import { ReportsView } from "./ReportsView";

const network = vi.fn<typeof fetch>();
const services = liveLensServices("test-token");

beforeEach(() => {
  testQueryClient.clear();
  network.mockReset();
  vi.stubGlobal("fetch", network);
});
afterEach(() => vi.unstubAllGlobals());

function renderReports(searchParams = "tab=reports") {
  const onUrlUpdate = vi.fn();
  const configure = vi.fn();
  renderWithProviders(
    <LensServicesProvider services={services}>
      <ReportsView agents={["Support", "Coding"]} demo={false} readOnly={false} onConfigure={configure} onOpenTrace={vi.fn()} />
    </LensServicesProvider>,
    { searchParams, onUrlUpdate },
  );
  return { configure, onUrlUpdate };
}

it("offers configuration rather than a run when no analysis provider is configured", async () => {
  network.mockResolvedValue(Response.json({ configured: false, reports: [] }));
  const { configure } = renderReports();
  expect(await screen.findByRole("heading", { name: "Not configured" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "New report" })).not.toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole("button", { name: "Open settings" }));
  expect(configure).toHaveBeenCalledOnce();
});

it("previews selected agents before starting and shows persisted run failures by link", async () => {
  const summary = { id: "report-id", question: "Where can I save money?", status: "running" };
  const plan = vi.fn();
  const run = vi.fn();
  network.mockImplementation(async (input, init) => {
    const { path, method, body } = await readRequest(input, init);
    if (path === "/lens/admin/reports/plan") {
      plan(body);
      return Response.json({ metrics: { traces: 42 }, sampled_traces: 3, estimated_cost_usd: 0.01, issue: null });
    }
    if (path === "/lens/admin/reports" && method === "POST") {
      run(body);
      return Response.json(summary, { status: 202 });
    }
    if (path === "/lens/admin/reports/report-id") {
      return Response.json({ ...summary, status: "failed", error: "The estimated cost exceeds the report budget." });
    }
    if (path === "/lens/admin/reports") return Response.json({ configured: true, reports: [] });
    return Response.json({ signals: [] });
  });
  const user = userEvent.setup();
  const { onUrlUpdate } = renderReports();
  await user.click(await screen.findByRole("button", { name: "New report" }));
  await user.click(screen.getByRole("checkbox", { name: "Support" }));
  await user.click(screen.getByRole("checkbox", { name: "Coding" }));
  await user.click(screen.getByRole("button", { name: "Preview plan" }));
  expect(await screen.findByText(/Measure 42 matching traces/)).toBeVisible();
  expect(plan).toHaveBeenCalledWith(expect.objectContaining({ agents: ["Support", "Coding"] }));
  expect(run).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Run report" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The estimated cost exceeds the report budget.");
  expect(run).toHaveBeenCalledWith(plan.mock.lastCall?.[0]);
  await waitFor(() => expect(onUrlUpdate.mock.lastCall?.[0].queryString).toContain("report=report-id"));
});
