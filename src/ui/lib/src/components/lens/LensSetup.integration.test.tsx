import { act, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chooseSelectOption, renderWithProviders, testQueryClient } from "../../../tests/test-utils";
import { readRequest, requestPath } from "../../../tests/lens-test-utils";
import { LensWorkspace } from "./LensWorkspace";
import { createLensDemoData } from "./data/demo/fixtures";
import type { LensList } from "./model/types";
import { rollUpAgents } from "./agents/agentRollup";

const network = vi.fn<typeof fetch>();
const list = vi.fn<() => Promise<LensList>>();
const data = createLensDemoData();
const worker = () => ({
  id: "setup-worker",
  analysis_key_id: "a".repeat(64),
  revoked: false,
  last_seen: new Date().toISOString(),
  scope: data.lenses[0].scope,
});

function serve({ enabled = false, traces = false, requests = false, connected = false, storageReady = true } = {}) {
  list.mockResolvedValue({ lenses: [], workers: connected ? [worker()] : [], tracing_enabled: enabled });
  network.mockImplementation(async (input, init) => {
    const { path, method, body, query } = await readRequest(input, init);
    if (path === "/lens/service") {
      const service = {
        url: "https://traces.test",
        configured: enabled || connected,
        connected: enabled,
        status: { storage_ready: storageReady, credentials_ready: true },
      };
      return Response.json(service);
    }
    if (path === "/v1/traces")
      return enabled
        ? Response.json({ data: traces ? [data.runs[0].trace.summary] : [] })
        : Response.json({ detail: "Tracing is not enabled" }, { status: 501 });
    if (path === "/v1/traces/agents")
      return Response.json({ agents: traces ? rollUpAgents([data.runs[0].trace.summary]) : [] });
    if (path === "/lens/admin/activity/available") return Response.json({ traces, requests });
    if (path === "/lens/admin/traces/findings") return Response.json([]);
    if (path === "/lens/admin/feedback/summary") return Response.json([]);
    if (path === "/lens" && method === "POST") {
      const saved = { ...data.lenses[0], settings: { ...data.lenses[0].settings, ...(body as object) } };
      list.mockResolvedValue({ lenses: [saved], workers: [worker()], tracing_enabled: true });
      return Response.json(saved);
    }
    if (path === "/lens") return Response.json(await list());
    if (path === "/lens/admin/models") return Response.json({ data: [{ id: "analysis" }] });
    if (path === "/lens/admin/model_group/info")
      return Response.json({
        data: [{ model_group: "analysis", providers: ["OpenAI"], mode: "chat" }],
      });
    if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
    if (path === "/lens/admin/agents") return Response.json(["support_agent"]);
    if (path === "/lens/admin/preview/sample") return Response.json({ eligible: 1, selected: 1, executions: [] });
    if (path.endsWith("/reviews"))
      return Response.json({
        reviews: data.lenses[0].jobs[0].reviews.slice(Number(query.get("after") ?? 0)),
        reviewed: data.lenses[0].jobs[0].reviewed,
      });
    if (path.endsWith("/runs")) return Response.json(data.lenses[0].jobs);
    return Response.json({ data: [] });
  });
}

beforeEach(() => {
  testQueryClient.clear();
  window.localStorage.clear();
  window.sessionStorage.clear();
  network.mockReset();
  list.mockReset();
  vi.stubGlobal("fetch", network);
  Element.prototype.scrollIntoView = vi.fn();
  serve();
});

const renderWorkspace = (options?: Parameters<typeof renderWithProviders>[1], userRole = "Admin") =>
  renderWithProviders(<LensWorkspace accessToken="setup-token" userRole={userRole} readOnly={false} />, options);

const setupParam = (onUrlUpdate: ReturnType<typeof vi.fn>) =>
  new URLSearchParams(String(onUrlUpdate.mock.lastCall?.[0].queryString ?? "")).get("setup");

describe("Lens introduction", () => {
  it("opens Traces on a first visit and connects an agent through the empty state", async () => {
    window.localStorage.setItem("lens.intro.dismissed", "true");
    window.sessionStorage.setItem("lens.intro.seen", "true");
    const user = userEvent.setup();
    const first = renderWorkspace();
    const waiting = await screen.findByRole("region", { name: "Waiting for traces" });
    expect(screen.getByRole("tab", { name: "Traces", selected: true })).toBeVisible();
    await user.click(within(waiting).getByRole("button", { name: "Connect agent" }));
    const intro = await screen.findByRole("region", { name: "Connect an agent" });
    expect(within(intro).getByRole("heading", { name: "Connect agent" })).toBeVisible();
    expect(within(intro).getByRole("button", { name: "Copy setup instructions" })).toBeEnabled();
    expect(within(intro).queryByRole("textbox", { name: "Agent name" })).not.toBeInTheDocument();
    expect((await within(intro).findAllByRole("button", { name: "Deployment setup" }))[0]).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Before you start" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Traces" }));
    expect(await screen.findByRole("region", { name: "Waiting for traces" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Connect an agent" })).not.toBeInTheDocument();
    first.unmount();
    renderWorkspace();
    expect(await screen.findByRole("region", { name: "Waiting for traces" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Traces", selected: true })).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens explicit setup links in the page and clears setup when navigating to Settings", async () => {
    serve({ enabled: true, traces: true });
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    renderWorkspace({ onUrlUpdate, searchParams: "?setup=lens" });
    expect(await screen.findByRole("region", { name: "Get started with Lens" })).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Settings" }));
    expect(await screen.findByRole("region", { name: "Settings" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Get started with Lens" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Show the introduction on each new session" })).not.toBeInTheDocument();
    await waitFor(() => expect(setupParam(onUrlUpdate)).toBeNull());
  });

  it("never opens on its own inside the sample session", async () => {
    renderWorkspace({ searchParams: "?demo=true" });
    expect(await screen.findByText("Where is order #1042?")).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("Lens setup journey", () => {
  it.each([false, true])("distinguishes an absent Lens service from a configured service failure (%s)", async (configured) => {
    serve();
    const normal = network.getMockImplementation()!;
    network.mockImplementation((input, init) =>
      requestPath(input) === "/lens/service"
        ? Promise.resolve(Response.json({ url: "", configured, connected: false, status: { storage_ready: false } }))
        : ["/lens", "/lens/admin/activity/available"].includes(requestPath(input))
        ? Promise.resolve(Response.json({ detail: "Lens service unavailable" }, { status: 503 }))
        : normal(input, init),
    );
    const user = userEvent.setup();
    renderWorkspace({ searchParams: "?setup=lens" });
    await user.click(await screen.findByRole("button", { name: "Check setup" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Check setup" })).toBeEnabled());
    if (configured) {
      expect(await screen.findByText("Could not check setup. Lens service unavailable")).toBeVisible();
    } else {
      expect(screen.getByRole("link", { name: "Helm setup" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Set it up for me" })).toBeEnabled();
      expect(screen.queryByText(/Could not check setup/)).not.toBeInTheDocument();
    }
  });

  it("should wait for storage readiness before completing explicit deployment setup", async () => {
    serve({ enabled: true, storageReady: false });
    const user = userEvent.setup();
    renderWorkspace({ searchParams: "?setup=lens" });
    const installation = await screen.findByRole("region", { name: /Install Lens/ });
    expect(await within(installation).findByText(/trace storage is unavailable/)).toBeVisible();
    expect(screen.queryByText("Trace storage is connected")).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Your agent framework" })).not.toBeInTheDocument();
    serve({ enabled: true });
    await user.click(within(installation).getByRole("button", { name: "Check setup" }));
    expect(await screen.findByRole("combobox", { name: "Your agent framework" })).toBeVisible();
  });

  it.each(["/lens", "/lens/admin/activity/available"])(
    "keeps recorded traces visible while %s is pending",
    async (pendingPath) => {
      serve({ enabled: true, traces: true });
      const normal = network.getMockImplementation()!;
      network.mockImplementation((input, init) =>
        requestPath(input) === pendingPath ? new Promise<Response>(() => {}) : normal(input, init),
      );
      renderWorkspace({ searchParams: "?tab=traces" });
      expect(await screen.findByRole("table", { name: "Agent runs" })).toBeVisible();
    },
  );

  it("opens deployment setup from Connect agent and continues through tracing into Traces", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    renderWorkspace({ onUrlUpdate });
    const waiting = await screen.findByRole("region", { name: "Waiting for traces" });
    await user.click(within(waiting).getByRole("button", { name: "Connect agent" }));
    const home = within(await screen.findByRole("region", { name: "Connect an agent" }));
    await user.click((await home.findAllByRole("button", { name: "Deployment setup" }))[0]);
    await waitFor(() => expect(setupParam(onUrlUpdate)).toBe("lens"));
    const intro = within(await screen.findByRole("region", { name: "Get started with Lens" }));
    serve({ enabled: true });
    await user.click(intro.getByRole("button", { name: "Check setup" }));
    expect(await intro.findByText("Trace storage is connected")).toBeVisible();
    await user.click(intro.getByRole("button", { name: "Continue to your agent" }));
    expect(intro.getByRole("button", { name: "Check for traces" })).toBeVisible();
    serve({ enabled: true, traces: true });
    await user.click(intro.getByRole("button", { name: "Check for traces" }));
    expect(await intro.findByText(/Your first trace is ready/)).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Agent runs" })).not.toBeInTheDocument();
    expect(intro.queryByRole("button", { name: /analysis/i })).not.toBeInTheDocument();
    await user.click(intro.getByRole("button", { name: "View traces" }));
    await waitFor(() => expect(setupParam(onUrlUpdate)).toBeNull());
    expect(await screen.findByRole("table", { name: "Agent runs" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Traces", selected: true })).toBeVisible();
  });

  it("continues to agent setup when a background service check detects the installation", async () => {
    const user = userEvent.setup();
    renderWorkspace({ searchParams: "?setup=lens" });
    const intro = within(await screen.findByRole("region", { name: "Get started with Lens" }));
    expect(await intro.findByRole("button", { name: "Check setup" })).toBeVisible();
    serve({ enabled: true });
    await act(() => testQueryClient.refetchQueries({ queryKey: ["lens-service"] }));
    await user.click(await intro.findByRole("button", { name: "Continue to your agent" }));
    expect(await intro.findByRole("combobox", { name: "Your agent framework" })).toBeVisible();
    expect(intro.getByRole("button", { name: "Generate tracing key" })).toBeEnabled();
    expect(intro.getByRole("button", { name: "Copy tracing configuration" })).toBeVisible();
    await chooseSelectOption(user, intro.getByRole("combobox", { name: "Your agent framework" }), "LangGraph");
    const normal = network.getMockImplementation()!;
    network.mockImplementation((input, init) =>
      requestPath(input) === "/lens/admin/tracing/keys"
        ? Promise.resolve(Response.json({ key: "sk-tracing-setup", active: true }))
        : normal(input, init),
    );
    await user.click(intro.getByRole("button", { name: "Generate tracing key" }));
    expect(await intro.findByText("Your tracing key")).toBeVisible();
    serve({ enabled: true, storageReady: false });
    await act(() => testQueryClient.refetchQueries({ queryKey: ["lens-service"] }));
    const installation = within(await intro.findByRole("region", { name: /Install Lens/ }));
    expect(await installation.findByText(/trace storage is unavailable/)).toBeVisible();
    serve({ enabled: true });
    await act(() => testQueryClient.refetchQueries({ queryKey: ["lens-service"] }));
    const agent = within(await intro.findByRole("region", { name: /Send your first trace/ }));
    expect(await agent.findByRole("combobox", { name: "Your agent framework" })).toHaveTextContent("LangGraph");
    expect(agent.getByText("Your tracing key")).toBeVisible();
    expect(agent.queryByRole("button", { name: "Generate tracing key" })).not.toBeInTheDocument();
    serve({ enabled: true, traces: true });
    await user.click(intro.getByRole("button", { name: "Check for traces" }));
    expect(await intro.findByRole("button", { name: "View traces" })).toBeEnabled();
  });

  it("resumes setup from the URL and leaves only when the user chooses traces", async () => {
    serve({ enabled: true, traces: true });
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    renderWorkspace({ searchParams: "?tab=investigations&setup=lens", onUrlUpdate });
    const intro = within(await screen.findByRole("region", { name: "Get started with Lens" }));
    expect(intro.getByRole("heading", { name: "Get Lens running" })).toBeVisible();
    await user.click(await intro.findByRole("button", { name: "View traces" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByRole("table", { name: "Agent runs" })).toBeVisible();
    await waitFor(() => expect(setupParam(onUrlUpdate)).toBeNull());
    expect(screen.getByRole("tab", { name: "Traces", selected: true })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Get Lens running" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps setup recoverable when checking for a first trace fails", async () => {
    serve({ enabled: true });
    const user = userEvent.setup();
    renderWorkspace({ searchParams: "?setup=lens" });
    const intro = within(await screen.findByRole("region", { name: "Get started with Lens" }));
    await intro.findByRole("button", { name: "Check for traces" });
    const normal = network.getMockImplementation()!;
    network.mockImplementation(async (input, init) => {
      const path = requestPath(input);
      if (path === "/v1/traces") return Response.json({ detail: "Trace storage unavailable" }, { status: 503 });
      return normal(input, init);
    });
    await user.click(intro.getByRole("button", { name: "Check for traces" }));
    expect(await intro.findByRole("alert")).toHaveTextContent("Could not check setup");
    expect(intro.queryByRole("button", { name: "View traces" })).not.toBeInTheDocument();
    serve({ enabled: true, traces: true });
    await user.click(intro.getByRole("button", { name: "Retry" }));
    expect(await intro.findByRole("button", { name: "View traces" })).toBeEnabled();
    expect(intro.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("lets trace viewers finish setup without loading analysis configuration", async () => {
    serve({ enabled: true, traces: true });
    renderWorkspace({ searchParams: "?setup=lens" }, "Internal User");
    const intro = within(await screen.findByRole("region", { name: "Get started with Lens" }));
    expect(await intro.findByRole("button", { name: "View traces" })).toBeEnabled();
    expect(intro.queryByText(/automatic analysis/)).not.toBeInTheDocument();
    expect(network.mock.calls.some(([input]) => requestPath(input) === "/lens")).toBe(false);
  });
});
