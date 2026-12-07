import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setupIntersectionMocking } from "react-intersection-observer/test-utils";
import { useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ThemeProvider, useTheme } from "next-themes";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders, testQueryClient } from "../../../tests/test-utils";
import { readRequest, requestPath } from "../../../tests/lens-test-utils";
import { LensWorkspace } from "./LensWorkspace";
import { defaultConfig, emptyMetrics } from "./company/types";
import { lensKeys } from "./data/queries";
import { createLensDemoData } from "./data/demo/fixtures";
import { LensHostProvider } from "../../host/LensHost";
import { useGatewayFrameTheme } from "../../host/gatewayFrame";

const lastUrl = (onUrlUpdate: ReturnType<typeof vi.fn>) =>
  new URLSearchParams(String(onUrlUpdate.mock.lastCall?.[0].queryString ?? ""));
const expectUrl = (onUrlUpdate: ReturnType<typeof vi.fn>, check: (params: URLSearchParams) => void) =>
  waitFor(() => check(lastUrl(onUrlUpdate)));

const defaultResponse = (path: string, connected: boolean) =>
  Response.json(
    path === "/lens/workspace/experience"
      ? {mode:"developer", revision:1, can_manage:true, can_scope:true, user_id:"example", name:"Example"}
      : path === "/lens/admin/alerts/rules/overview"
      ? {
          since: new Date().toISOString(),
          limit: 500,
          truncated: false,
          matches: [],
        }
      : path === "/lens/service"
        ? {
            configured: connected,
            connected,
            url: "https://lens.test",
            status: { storage_ready: connected, credentials_ready: true },
          }
        : { data: [], traces: connected, requests: false },
  );

const network = vi.fn<typeof fetch>();
beforeEach(() => {
  testQueryClient.clear();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal("fetch", network);
  network.mockReset();
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/v1/traces") return Response.json({ detail: "Tracing is not enabled" }, { status: 501 });
    if (path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: false });
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    if (path === "/lens/service")
      return Response.json({
        configured: false,
        connected: false,
        url: "",
        status: { storage_ready: false },
      });
    return defaultResponse(path, false);
  });
});

it("opens Investigations from embedded navigation and deletes only after confirmation", async () => {
  const user = userEvent.setup();
  const [first, second] = createLensDemoData().lenses;
  const kept = {
    ...second,
    id: "auto-agent-kept",
    settings: { ...second.settings, name: "Automatic analysis" },
  };
  let lenses = [first, kept];
  const remove = vi.fn();
  network.mockImplementation(async (input, init) => {
    const { method, path } = await readRequest(input, init);
    if (method === "DELETE") {
      remove(path);
      if (path !== `/lens/admin/${first.id}`)
        return Response.json({ detail: "Unknown investigation" }, { status: 404 });
      lenses = [kept];
      return new Response(null, { status: 204 });
    }
    if (path === "/lens") return Response.json({ lenses, workers: [], tracing_enabled: true });
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(path, true);
  });
  renderWithProviders(
    <LensHostProvider host={{ surface: "embedded" }}>
      <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
    </LensHostProvider>,
    { searchParams: "?tab=findings" },
  );
  await user.click(await screen.findByRole("button", { name: "View all investigations" }));
  const row = await screen.findByRole("row", { name: first.settings.name });
  const deleteButton = within(row).getByRole("button", {
    name: `Delete ${first.settings.name}`,
  });
  await user.click(deleteButton);
  const confirmation = screen.getByRole("dialog", {
    name: "Delete investigation?",
  });
  expect(confirmation).toHaveTextContent(first.settings.name);
  expect(confirmation).toHaveTextContent("Past spend records will be kept");
  expect(confirmation).not.toHaveTextContent("Lens won’t recreate it");
  await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(row).toBeVisible();
  expect(remove).not.toHaveBeenCalled();

  await user.click(deleteButton);
  await user.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Delete investigation",
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(remove).toHaveBeenCalledExactlyOnceWith(`/lens/admin/${first.id}`);
  expect(screen.queryByRole("row", { name: first.settings.name })).not.toBeInTheDocument();
  expect(screen.getByRole("row", { name: kept.settings.name })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Delete Automatic analysis" }));
  const automaticConfirmation = screen.getByRole("dialog", {
    name: "Delete investigation?",
  });
  expect(automaticConfirmation).toHaveTextContent("Lens won’t recreate it");
  expect(automaticConfirmation).toHaveTextContent("Pause automatic analysis instead if you might want to resume it");
  await user.click(within(automaticConfirmation).getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("tab", { name: "Findings" }));
  expect(await screen.findByRole("region", { name: "Findings settings" })).toBeVisible();
});

it("returns to Findings from an investigation opened by a bare lens link", async () => {
  const user = userEvent.setup();
  const saved = createLensDemoData().lenses[0];
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: `?demo=true&lens=${saved.id}`,
  });

  expect(await screen.findByRole("heading", { name: saved.settings.name })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Findings", exact: true }));
  expect(screen.getByRole("tab", { name: "Findings", selected: true })).toBeVisible();
  expect(await screen.findByRole("button", { name: "View all investigations" })).toBeVisible();
});

it("connects gateway models on the first embedded visit before opening Settings", async () => {
  let connected = false;
  const connect = vi.fn();
  network.mockImplementation(async (input, init) => {
    const request = await readRequest(input, init);
    if (request.path === "/lens/admin/gateway/connect") {
      connect(request.body);
      connected = true;
    }
    if (request.path.startsWith("/lens/admin/gateway"))
      return Response.json({
        configured: connected,
        connected,
        supports_gateway_connect: true,
        api_base: connected ? "https://gateway.test/v1" : null,
        analysis_models: connected ? 1 : 0,
        evaluation_models: 0,
        error: null,
      });
    if (request.path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    if (request.path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(request.path, true);
  });
  renderWithProviders(
    <LensHostProvider host={{ surface: "embedded" }}>
      <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
    </LensHostProvider>,
    { searchParams: "?tab=traces" },
  );
  await waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith({}));
  expect(screen.queryByRole("region", { name: "Model gateway" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
  expect(await screen.findByText("Connected to LiteLLM")).toBeVisible();
  expect(screen.getByText("1 analysis models · 0 evaluation models")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Use this LiteLLM gateway" })).not.toBeInTheDocument();
});

it("keeps a failed automatic connection in Settings and shares its retry state", async () => {
  const user = userEvent.setup();
  const connect = vi.fn();
  let configured = false;
  network.mockImplementation(async (input, init) => {
    const request = await readRequest(input, init);
    if (request.path === "/lens/admin/gateway/connect") {
      connect();
      if (connect.mock.calls.length === 1)
        return Response.json({ detail: "The gateway could not create the Lens key" }, { status: 503 });
      configured = true;
    }
    if (request.path.startsWith("/lens/admin/gateway"))
      return Response.json({
        configured,
        connected: configured,
        supports_gateway_connect: true,
        analysis_models: configured ? 1 : 0,
        evaluation_models: 0,
      });
    if (request.path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    if (request.path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(request.path, true);
  });
  renderWithProviders(
    <LensHostProvider host={{ surface: "embedded" }}>
      <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
    </LensHostProvider>,
    { searchParams: "?tab=traces" },
  );
  await waitFor(() => expect(connect).toHaveBeenCalledOnce());
  expect(screen.queryByRole("region", { name: "Model gateway" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "Settings" }));
  const gateway = await screen.findByRole("region", { name: "Model gateway" });
  expect(await within(gateway).findByRole("alert")).toHaveTextContent("The gateway could not create the Lens key");
  await user.click(within(gateway).getByRole("button", { name: "Use this LiteLLM gateway" }));
  expect(await within(gateway).findByText("Connected to LiteLLM")).toBeVisible();
  expect(within(gateway).queryByRole("alert")).not.toBeInTheDocument();
  expect(connect).toHaveBeenCalledTimes(2);
});

it("opens the evidence step from an Alerts match without an overview excerpt", async () => {
  const user = userEvent.setup();
  const { trace } = createLensDemoData().runs[0];
  const { trace_id } = trace.summary;
  const trace_ref = "alerts-project";
  const step = trace.spans[1];
  const quote = "The upstream request timed out.";
  const flag = { signal_id: "timeout", name: "Provider timeout", score: 0.9 };
  const other = { signal_id: "refusal", name: "Wrong refusal", score: 0.98 };
  const match = {
    trace_id,
    trace_ref,
    model: "judge",
    status: "classified",
    classified_at: trace.summary.start_time,
  };
  const tracePath = `/v1/traces/${trace_id}`;
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    if (path === "/v1/traces")
      return Response.json({
        data: [{ ...trace.summary, trace_ref }],
        next_cursor: null,
      });
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    if (path === "/lens/admin/signals/overview")
      return Response.json({
        since: match.classified_at,
        limit: 500,
        truncated: false,
        evaluated: 1,
        failed: 0,
        partial: 0,
        matches: [{ ...match, flags: [flag] }],
      });
    if (path === "/lens/admin/signals")
      return Response.json({
        model: match.model,
        threshold: 0.8,
        signals: [other, flag].map(({ signal_id, name }) => ({
          id: signal_id,
          name,
          question: `Did this run show ${name}?`,
        })),
      });
    if (path === "/lens/admin/traces/signals")
      return Response.json([
        {
          ...match,
          flags: [
            {
              ...other,
              evidence: {
                span_id: trace.spans[0].span_id,
                quote: "I cannot help with that.",
              },
            },
            { ...flag, evidence: { span_id: step.span_id, quote } },
          ],
        },
      ]);
    if (path === tracePath)
      return Response.json({
        ...trace,
        summary: { ...trace.summary, trace_ref },
      });
    if (path === `${tracePath}/spans/${step.span_id}`)
      return Response.json({
        span_id: step.span_id,
        output: quote,
        attributes: {},
      });
    if (path === `/lens/traces/${trace_id}/conversation`) return Response.json({ turns: [], next_cursor: null });
    if (path === "/lens/admin/traces/findings" || path === "/lens/admin/feedback/summary") return Response.json([]);
    if (path === "/lens/feedback") return Response.json({ trace_id, trace_ref, feedback: [] });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=alerts",
  });
  await user.click(
    await screen.findByRole("button", {
      name: `Open ${flag.name} in trace ${trace_id}`,
    }),
  );
  const evidence = within(await screen.findByRole("dialog", { name: "Alert evidence" }));
  expect(await evidence.findByText(quote)).toBeVisible();
  await user.click(evidence.getByRole("button", { name: "Open trace", exact: true }));
  expect(await screen.findByRole("mark")).toHaveTextContent(quote);
  expect(screen.getByRole("treeitem", { selected: true })).toHaveAttribute("data-row-id", step.span_id);
});

it.each(["home", "agents", "traces"])("offers setup instructions immediately from %s", async (tab) => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: `?tab=${tab}`,
    onUrlUpdate,
  });
  if (tab !== "home") {
    await user.click(await screen.findByRole("button", { name: "Connect agent" }));
    await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("home"));
  }
  expect(await screen.findByRole("heading", { name: "Connect agent", level: 1 })).toBeVisible();
  expect(screen.getByRole("region", { name: "Connect an agent" })).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "Agent name" })).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: "Your project" })).not.toBeInTheDocument();
  expect(screen.queryByRole("navigation", { name: "Setup progress" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Copy setup instructions" }));
  const instructions = await navigator.clipboard.readText();
  expect(instructions).toContain("the same LiteLLM key");
  expect(instructions).toContain("claude plugin install litellm-lens@berriai-lens");
  expect(instructions).not.toContain("Lens tracing key:");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Get Lens running" })).not.toBeInTheDocument();
  expect(
    screen.queryByRole("heading", {
      name: "The gateway that helps your agents improve",
    }),
  ).not.toBeInTheDocument();
  const requests = await Promise.all(network.mock.calls.map(([input, init]) => readRequest(input, init)));
  expect(requests.filter(({ method }) => method !== "GET")).toEqual([]);
});

it("keeps the connection flow open while agents load and offers their directory", async () => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  window.localStorage.setItem("litellm.lens.agent", "moyai");
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/v1/traces/agents")
      return Response.json({
        agents: [
          {
            name: "moyai",
            runs: 1,
            failed_runs: 0,
            frameworks: [],
            last_seen: new Date().toISOString(),
          },
        ],
      });
    if (path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    onUrlUpdate,
    searchParams: "?tab=home",
  });
  expect(await screen.findByRole("heading", { name: "Connect agent", level: 1 })).toBeVisible();
  expect(screen.getByRole("region", { name: "Connect an agent" })).toBeVisible();
  expect(onUrlUpdate).not.toHaveBeenCalled();
  await user.click(await screen.findByRole("button", { name: "View agents" }));
  expect(await screen.findByRole("button", { name: "Open moyai" })).toBeVisible();
  await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("agents"));
});

it("returns from GitHub to the callback agent’s repository picker and clears the authorization after saving", async () => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  const connect = vi.fn();
  const statusAgent = vi.fn();
  const connection = {
    agent: "qa-agent",
    repository_id: 101,
    repository: "lens-test/agent",
    installation_id: 17,
    default_branch: "main",
    connected_at: "2026-10-09T19:00:00Z",
    available: true,
  };
  let connected = false;
  network.mockImplementation(async (input, init) => {
    const request = await readRequest(input, init);
    if (request.path === "/lens/github/status") {
      statusAgent(request.query.get("agent"));
      return Response.json({
        configured: true,
        app_slug: "lens-qa",
        connection: connected ? connection : null,
      });
    }
    if (request.path === "/lens/github/authorizations/qa-callback")
      return Response.json({
        status: "ready",
        repositories: [
          {
            id: 101,
            full_name: "lens-test/agent",
            installation_id: 17,
            default_branch: "main",
          },
        ],
      });
    if (request.path === "/lens/github/connections/qa-agent" && request.method === "PUT") {
      connect(request.body);
      connected = true;
      return Response.json(connection);
    }
    if (request.path === "/v1/traces/agents")
      return Response.json({
        agents: ["other-agent", "qa-agent"].map((name) => ({
          name,
          runs: 1,
          failed_runs: 0,
          frameworks: [],
          last_seen: new Date().toISOString(),
        })),
      });
    if (request.path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    return Response.json({ data: [], traces: true, requests: false });
  });
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=agents&agent=other-agent&github_agent=qa-agent&github_authorization=qa-callback",
    onUrlUpdate,
  });

  const dialog = await screen.findByRole("dialog", { name: "Connect GitHub" });
  expect(dialog).toHaveTextContent("Connect qa-agent to a repository through the Lens GitHub App");
  expect(await within(dialog).findByRole("combobox", { name: "GitHub repository" })).toHaveTextContent(
    "lens-test/agent",
  );
  await user.click(within(dialog).getByRole("button", { name: "Connect repository" }));
  expect(await within(dialog).findByRole("heading", { name: "GitHub connected" })).toBeVisible();
  expect(connect).toHaveBeenCalledExactlyOnceWith({
    authorization_id: "qa-callback",
    repository_id: 101,
  });
  expect(statusAgent).toHaveBeenCalledWith("qa-agent");
  expect(statusAgent).not.toHaveBeenCalledWith("other-agent");
  await expectUrl(onUrlUpdate, (url) => expect(url.has("github_authorization")).toBe(false));
  expect(lastUrl(onUrlUpdate).get("github_agent")).toBe("qa-agent");
  expect(lastUrl(onUrlUpdate).get("agent")).toBe("other-agent");
  await user.keyboard("{Escape}");
  await expectUrl(onUrlUpdate, (url) => expect(url.has("github_agent")).toBe(false));
});

it("keeps background agent traffic out of the Home connection result", async () => {
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/v1/traces/agents")
      return Response.json({
        agents: [
          {
            name: "background-agent",
            runs: 3,
            failed_runs: 0,
            frameworks: [],
            last_seen: new Date().toISOString(),
          },
        ],
      });
    if (path === "/lens/admin/tracing/keys") return Response.json([]);
    if (path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=home&agent=previous-agent",
  });
  await userEvent.setup().click(await screen.findByRole("radio", { name: /Standalone Lens/ }));
  expect(
    await screen.findByRole("button", {
      name: "Copy instructions with new key",
    }),
  ).toBeVisible();
  const connection = within(screen.getByRole("region", { name: "Trace delivery" }));
  expect(connection.getByText("Run one task")).toBeVisible();
  expect(connection.queryByRole("button", { name: "Open trace" })).not.toBeInTheDocument();
  expect(connection.queryByRole("button", { name: "Connect GitHub" })).not.toBeInTheDocument();
});

it("opens instructions from a legacy setup link in Traces without creating another tracing key", async () => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    if (path === "/v1/traces") return Response.json({ data: [], next_cursor: null });
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=traces&connect_agent=support-agent&connect_step=verify",
    onUrlUpdate,
  });
  const waiting = within(await screen.findByRole("region", { name: "Waiting for traces" }));
  expect(waiting.getByRole("heading", { name: "Your first trace will appear here" })).toBeVisible();
  expect(waiting.getByText("support-agent")).toBeVisible();
  await user.click(waiting.getByRole("button", { name: "Continue setup" }));
  await user.click(await screen.findByRole("radio", { name: /Standalone Lens/ }));
  await user.click(await screen.findByRole("button", { name: "Use an existing key" }));
  expect(await screen.findByRole("button", { name: "Copy setup instructions" })).toBeVisible();
  expect(screen.getByRole("region", { name: "Connect an agent" })).toBeVisible();
  expect(screen.queryByRole("navigation", { name: "Setup progress" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Copy setup instructions" }));
  expect(await navigator.clipboard.readText()).toContain("LITELLM_TRACING_KEY");
  await user.click(screen.getByRole("tab", { name: "Traces" }));
  expect(
    await screen.findByRole("heading", {
      name: "Your first trace will appear here",
    }),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Continue setup" }));
  expect(await screen.findByRole("button", { name: "Copy setup instructions" })).toBeVisible();
  await expectUrl(onUrlUpdate, (url) => expect(url.get("connect_step")).toBe("verify"));
  const requests = await Promise.all(network.mock.calls.map(([input, init]) => readRequest(input, init)));
  expect(requests.filter(({ path, method }) => path === "/lens/admin/tracing/keys" && method === "POST")).toEqual([]);
});

it("keeps installation controls mounted while readiness retries and continues after Lens connects", async () => {
  const user = userEvent.setup();
  const unavailable = () => Response.json({ detail: "Configure Lens" }, { status: 503 });
  const listResponse = vi.fn<() => Promise<Response>>(async () => unavailable());
  const traceResponse = vi.fn(() => Response.json({ detail: "Tracing is not enabled" }, { status: 501 }));
  const serviceResponse = vi.fn(() =>
    Response.json({
      configured: false,
      connected: false,
      url: "",
      status: { storage_ready: false },
    }),
  );
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens") return listResponse();
    if (path === "/v1/traces") return traceResponse();
    if (path === "/lens/service") return serviceResponse();
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(path, false);
  });
  renderWithProviders(
    <LensHostProvider host={{ surface: "embedded", analysis: "deployment" }}>
      <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
    </LensHostProvider>,
    { searchParams: "?setup=lens" },
  );
  const setup = within(await screen.findByRole("region", { name: "Get Lens running" }));
  expect(await setup.findByRole("link", { name: "Helm setup" })).toBeVisible();
  const copy = setup.getByRole("button", { name: "Set it up for me" });
  const retry = Promise.withResolvers<Response>();
  listResponse.mockImplementationOnce(() => retry.promise);

  act(() => {
    void testQueryClient.refetchQueries({ queryKey: lensKeys.lists() });
  });
  await waitFor(() => expect(listResponse).toHaveBeenCalledTimes(2));
  expect(copy).toBeVisible();
  expect(screen.queryByText("Checking Lens setup…")).not.toBeInTheDocument();
  await user.click(copy);
  expect(await navigator.clipboard.readText()).toContain("Lens connection is not configured");
  await act(async () => retry.resolve(unavailable()));

  listResponse.mockImplementation(async () => Response.json({ lenses: [], workers: [], tracing_enabled: true }));
  traceResponse.mockImplementation(() => Response.json({ data: [], next_cursor: null }));
  serviceResponse.mockImplementation(() =>
    Response.json({
      configured: true,
      connected: true,
      url: "https://lens.test",
      status: { storage_ready: true },
    }),
  );
  await user.click(await setup.findByRole("button", { name: "Check setup" }));
  await user.click(await setup.findByRole("button", { name: "Continue to your agent" }));
  expect(await setup.findByRole("button", { name: "Generate tracing key" })).toBeVisible();
  expect(setup.getByRole("button", { name: /Send your first trace/ })).toHaveAttribute("aria-expanded", "true");
});

describe("Lens interactive demo", () => {
  it("opens without tracing, keeps the sample session in the URL, and restores the live view without mixing data", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    window.localStorage.clear();
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Internal User" readOnly={false} />, {
      onUrlUpdate,
    });
    expect(await screen.findByRole("region", { name: "Waiting for traces" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Preview sample" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: "Demo data" }));
    expect(await screen.findByText("Where is order #1042?")).toBeVisible();
    expect(screen.getByRole("switch", { name: "Demo data" })).toBeChecked();
    await expectUrl(onUrlUpdate, (url) => expect(url.get("demo")).toBe("true"));
    expect(screen.getByRole("button", { name: "Connect agent" })).toBeDisabled();
    network.mockClear();
    expect(screen.getByText("Where is order #1042?")).toBeVisible();
    const search = screen.getByRole("combobox", { name: "Search runs" });
    await user.type(search, "headphones");
    await waitFor(() => expect(screen.queryByText("Where is order #1042?")).not.toBeInTheDocument());
    expect(screen.getByText("Can I return my headphones?")).toBeVisible();
    await user.clear(search);
    await user.type(search, "agent:support_agent status:error");
    const table = screen.getByRole("table", { name: "Agent runs" });
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(4));
    await expectUrl(onUrlUpdate, (url) => expect(url.get("q")).toBe("agent:support_agent status:error"));
    await user.click(screen.getByRole("tab", { name: "Findings" }));
    expect(await screen.findByRole("region", { name: "Findings settings" })).toBeVisible();
    expect(screen.getByRole("button", { name: "View all investigations" })).toBeVisible();
    expect(network).not.toHaveBeenCalled();
    await user.click(screen.getByRole("switch", { name: "Demo data" }));
    expect(await screen.findByText(/Findings require proxy administrator access/)).toBeVisible();
    expect(screen.queryByText("Can I return my headphones?")).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Demo data" })).not.toBeChecked();
    await expectUrl(onUrlUpdate, (url) => expect([...url.entries()]).toEqual([["tab", "findings"]]));
  });

  it("opens the sample session from ?demo=true and keeps the open run and step in the URL", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Internal User" readOnly={false} />, {
      searchParams: "?demo=true",
      onUrlUpdate,
    });
    expect(await screen.findByRole("switch", { name: "Demo data" })).toBeChecked();
    await user.click(await screen.findByText("Where is order #1042?"));
    const drawer = await screen.findByRole("complementary", {
      name: "Trace details",
    });
    await expectUrl(onUrlUpdate, (url) => expect(url.get("trace")).toBeTruthy());
    const openRun = lastUrl(onUrlUpdate);
    expect(openRun.get("demo")).toBe("true");
    const run = createLensDemoData().runs.find(({ trace }) => trace.summary.trace_id === openRun.get("trace"));
    expect(within(drawer).getByRole("tab", { name: "Thread", selected: true })).toBeVisible();
    await user.click(within(drawer).getByRole("tab", { name: "Steps" }));
    const steps = await within(drawer).findAllByRole("treeitem");
    const step = steps.find((row) => run?.trace.spans.some((span) => span.span_id === row.getAttribute("data-row-id")));
    await user.click(step!);
    await expectUrl(onUrlUpdate, (url) => expect(url.get("span")).toBe(step!.getAttribute("data-row-id")));
    expect(lastUrl(onUrlUpdate).get("trace")).toBe(openRun.get("trace"));
    await user.click(within(drawer).getByRole("tab", { name: "Attributes" }));
    await expectUrl(onUrlUpdate, (url) => expect(url.get("span_tab")).toBe("attributes"));
    await user.click(within(drawer).getByRole("tab", { name: "Thread" }));
    await expectUrl(onUrlUpdate, (url) => expect(url.get("view")).toBe("thread"));
    expect(network).not.toHaveBeenCalled();
    await user.click(screen.getByRole("switch", { name: "Demo data" }));
    expect(await screen.findByRole("region", { name: "Waiting for traces" })).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await expectUrl(onUrlUpdate, (url) => expect([...url.keys()]).toEqual([]));
  });

  it("drops the live run selection when entering the sample session", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    network.mockResolvedValue(Response.json({ detail: "Tracing is not enabled" }, { status: 501 }));
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Internal User" readOnly={false} />, {
      searchParams: "?tab=traces&setup=lens&trace=live-trace&span=live-span&lens=live-lens",
      onUrlUpdate,
    });
    await user.click(await screen.findByRole("switch", { name: "Demo data" }));
    expect(await screen.findByText("Where is order #1042?")).toBeVisible();
    await expectUrl(onUrlUpdate, (url) =>
      expect([...url.entries()]).toEqual([
        ["tab", "traces"],
        ["demo", "true"],
        ["agent", "*"],
      ]),
    );
    expect(screen.queryByText(/Could not load trace/)).not.toBeInTheDocument();
  });

  it("reopens a shared sample link on the same run, step and section", async () => {
    const data = createLensDemoData();
    const run = data.runs[0].trace;
    const step = run.spans[run.spans.length - 1];
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Internal User" readOnly={false} />, {
      searchParams: `?demo=true&trace=${run.summary.trace_id}&span=${step.span_id}&span_tab=request`,
    });
    const drawer = await screen.findByRole("complementary", {
      name: "Trace details",
    });
    expect(await within(drawer).findByRole("treeitem", { selected: true })).toHaveAttribute(
      "data-row-id",
      step.span_id,
    );
    expect(within(drawer).getByRole("tab", { name: "Request" })).toHaveAttribute("aria-selected", "true");
  });

  it("connects findings and history to their original trace without live requests", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    window.localStorage.clear();
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?tab=findings",
      onUrlUpdate,
    });
    await user.click(await screen.findByRole("switch", { name: "Demo data" }));
    network.mockClear();
    await user.click(
      await screen.findByRole("row", {
        name: /Repeated lookups leave customers without an answer/,
      }),
    );
    const finding = screen.getByRole("complementary", {
      name: "Finding details",
    });
    expect(within(finding).getByText(/The support agent retries/)).toBeVisible();
    await user.click(within(finding).getAllByRole("button", { name: "View span" })[0]);
    expect(await screen.findByRole("complementary", { name: "Span details" })).toHaveTextContent(
      "I will check that for you.",
    );
    await user.click(screen.getByRole("button", { name: "Copy for agent" }));
    expect(await navigator.clipboard.readText()).toContain("I will check that for you.");
    expect(await navigator.clipboard.readText()).not.toContain("Authorization");
    await user.click(screen.getByRole("tab", { name: "Attributes" }));
    expect(await screen.findByText("gen_ai.agent.name")).toBeVisible();
    expect(within(finding).getByRole("button", { name: "Back to finding" })).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(within(finding).getByRole("button", { name: "Back to finding" }));
    expect(within(finding).getByText(/The support agent retries/)).toBeVisible();
    await user.click(within(finding).getByRole("button", { name: "Close finding (Esc)" }));
    expect(await screen.findByRole("grid", { name: "Findings" })).toBeVisible();
    expect(screen.queryByRole("complementary", { name: "Finding details" })).not.toBeInTheDocument();
    expect(network).not.toHaveBeenCalled();
    await expectUrl(onUrlUpdate, (url) => expect(url.get("demo")).toBe("true"));
    await expectUrl(onUrlUpdate, (url) => expect(url.has("span")).toBe(false));
    await user.click(screen.getByRole("switch", { name: "Demo data" }));
    await expectUrl(onUrlUpdate, (url) => expect(url.get("demo")).toBeNull());
    expect(screen.getByRole("switch", { name: "Demo data" })).not.toBeChecked();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("has no duplicate sample buttons for existing investigations or populated traces", async () => {
    const user = userEvent.setup();
    const data = createLensDemoData();
    const saved = data.lenses[0];
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
      if (path === "/lens")
        return Response.json({
          lenses: [saved],
          workers: [],
          tracing_enabled: true,
        });
      if (path.endsWith("/reviews")) return Response.json({ reviews: [], reviewed: saved.jobs[0].reviewed });
      if (path.endsWith("/runs")) return Response.json(saved.jobs);
      if (path === "/v1/traces")
        return Response.json({
          data: data.runs.map((run) => run.trace.summary),
        });
      if (path === "/lens/admin/traces/findings") return Response.json([]);
      if (path === "/lens/admin/feedback/summary") return Response.json([]);
      return defaultResponse(path, true);
    });
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: `?tab=investigations&lens=${saved.id}`,
    });
    expect(await screen.findByRole("table", { name: "Investigations" })).toBeVisible();
    expect(await screen.findByRole("heading", { name: saved.settings.name })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Preview sample" })).not.toBeInTheDocument();
    await user.click(
      within(screen.getByRole("tablist", { name: "Lens" })).getByRole("tab", {
        name: "Traces",
      }),
    );
    expect(await screen.findByText("Where is order #1042?")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Preview sample" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect agent" })).toBeEnabled();
  });

  it("uses one demo switch across setup, existing investigations, and demo traces", async () => {
    const user = userEvent.setup();
    const saved = createLensDemoData().lenses[0];
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
      if (path === "/lens")
        return Response.json({
          lenses: [saved],
          workers: [],
          tracing_enabled: false,
        });
      if (path.endsWith("/reviews")) return Response.json({ reviews: [], reviewed: saved.jobs[0].reviewed });
      if (path.endsWith("/runs")) return Response.json(saved.jobs);
      if (path === "/v1/traces") return Response.json({ detail: "Tracing is not enabled" }, { status: 501 });
      return defaultResponse(path, false);
    });
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />);
    expect(await screen.findByRole("region", { name: "Waiting for traces" })).toBeVisible();
    expect(screen.getAllByRole("switch", { name: "Demo data" })).toHaveLength(1);
    expect(
      screen.queryByRole("button", {
        name: /Preview sample|Explore with sample data/,
      }),
    ).not.toBeInTheDocument();
    const tabs = within(await screen.findByRole("tablist", { name: "Lens" }));
    await user.click(tabs.getByRole("tab", { name: "Findings" }));
    expect(await screen.findByRole("region", { name: "Findings settings" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Preview sample" })).not.toBeInTheDocument();
    await user.click(tabs.getByRole("tab", { name: "Traces" }));
    await user.click(screen.getByRole("switch", { name: "Demo data" }));
    expect(await screen.findByRole("table", { name: "Agent runs" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Preview sample" })).not.toBeInTheDocument();
  });

  it("marks the Findings tab while analysis runs and clears it once the scan finishes", async () => {
    const saved = createLensDemoData().lenses[0];
    const withJob = (status: (typeof saved.jobs)[number]["status"]) => ({
      ...saved,
      jobs: [{ ...saved.jobs[0], status }, ...saved.jobs.slice(1)],
    });
    const lenses = vi.fn(() => [withJob("running")]);
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
      if (path === "/lens")
        return Response.json({
          lenses: lenses(),
          workers: [],
          tracing_enabled: false,
        });
      if (path === "/v1/traces") return Response.json({ detail: "Tracing is not enabled" }, { status: 501 });
      return defaultResponse(path, false);
    });
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />);
    const tab = within(await screen.findByRole("tablist", { name: "Lens" })).getByRole("tab", { name: "Findings" });
    await waitFor(() => expect(tab).toHaveAccessibleDescription(/Analysis is running/));
    lenses.mockReturnValue([withJob("completed")]);
    await testQueryClient.refetchQueries({ queryKey: lensKeys.lists() });
    await waitFor(() => expect(tab).not.toHaveAccessibleDescription(/Analysis is running/));
  });

  it("opens investigation setup in Findings and returns to analysis settings when cancelled", async () => {
    const user = userEvent.setup();
    const saved = createLensDemoData().lenses[0];
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
      if (path === "/lens")
        return Response.json({
          lenses: [saved],
          workers: [],
          tracing_enabled: true,
        });
      if (path.endsWith("/reviews")) return Response.json({ reviews: [], reviewed: saved.jobs[0].reviewed });
      if (path.endsWith("/runs")) return Response.json(saved.jobs);
      if (path === "/lens/admin/agents") return Response.json([]);
      if (path.startsWith("/lens/admin/preview")) return Response.json({ eligible: 0, selected: 0, executions: [] });
      if (path === "/v1/traces") return Response.json({ detail: "Tracing is not enabled" }, { status: 501 });
      return defaultResponse(path, true);
    });
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: `?tab=findings&dialog=new&agent=${saved.settings.agent_name}`,
    });
    const tabs = within(await screen.findByRole("tablist", { name: "Lens" }));
    expect(await screen.findByRole("region", { name: "New investigation" })).toBeVisible();
    expect(tabs.getByRole("tab", { name: "Findings" })).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("region", { name: "Findings settings" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Findings settings" }));
    expect(await screen.findByRole("dialog")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("region", { name: "Findings settings" })).toBeVisible();
  });

  it.each(["standalone", "embedded"] as const)("shows deployment analysis and worker health on %s", async (surface) => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    const saved = createLensDemoData().lenses[0];
    const worker = {
      id: "worker",
      name: "Worker",
      revoked: false,
      analysis_key_id: "a".repeat(64),
      scope: saved.scope,
      last_seen: new Date().toISOString(),
    };
    const workers = vi.fn(() => [worker]);
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens/admin/model_group/info")
        return Response.json({
          data: [{ model_group: "analysis", providers: ["OpenAI"], mode: "chat" }],
        });
      if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
      if (path === "/lens")
        return Response.json({
          lenses: [saved],
          workers: workers(),
          tracing_enabled: true,
        });
      if (path.endsWith("/reviews"))
        return Response.json({
          reviews: [],
          reviewed: saved.jobs[0].reviewed,
        });
      if (path.endsWith("/runs")) return Response.json(saved.jobs);
      if (path === "/v1/traces") return Response.json({ detail: "Tracing is not enabled" }, { status: 501 });
      return defaultResponse(path, true);
    });
    renderWithProviders(
      <LensHostProvider host={{ surface }}>
        <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
      </LensHostProvider>,
      { onUrlUpdate },
    );
    const tabs = within(await screen.findByRole("tablist", { name: "Lens" }));
    const settings = await tabs.findByRole("tab", { name: "Settings" });
    await waitFor(() => expect(settings).toHaveAttribute("title", "Analysis configured"));
    await user.click(settings);
    await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("settings"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const panel = within(screen.getByRole("region", { name: "Settings" }));
    expect(panel.getByText("Tracing enabled", { exact: true })).not.toBeVisible();
    expect(panel.getByRole("heading", { name: "Analysis", exact: true })).toBeVisible();
    expect(await panel.findByText("Analysis is configured")).toBeVisible();
    expect(panel.getByText("1 analysis model available")).toBeVisible();
    expect(panel.getByRole("button", { name: "Browse models" })).toBeVisible();
    expect(panel.getByRole("button", { name: "Check configuration" })).toBeEnabled();
    workers.mockReturnValue([{ ...worker, revoked: true }]);
    await testQueryClient.refetchQueries({ queryKey: lensKeys.lists() });
    await waitFor(() => expect(settings).toHaveAttribute("title", "Configure analysis"));
    expect(await panel.findByText("Models are configured; waiting for the analysis worker")).toBeVisible();
    await user.click(panel.getByRole("tab", { name: "Tracing", exact: true }));
    expect(panel.getByText("Tracing enabled", { exact: true })).toBeVisible();
    await user.click(panel.getByRole("button", { name: "Connect agent" }));
    await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("home"));
    expect(screen.getByRole("heading", { name: "Connect agent", level: 1 })).toBeVisible();
    expect(
      await screen.findByRole("button", {
        name: surface === "standalone" ? "Copy instructions with new key" : "Copy setup instructions",
      }),
    ).toBeVisible();
  });

  it("should connect an analysis model from findings through the Settings tab", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
      if (path === "/lens")
        return Response.json({
          lenses: [],
          workers: [],
          tracing_enabled: true,
        });
      if (path === "/v1/traces") return Response.json({ data: [{}] });
      return defaultResponse(path, true);
    });
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?tab=findings&agent=support_agent",
      onUrlUpdate,
    });
    const guide = within(await screen.findByRole("region", { name: "Findings settings" }));
    await user.click(await guide.findByRole("button", { name: "Connect model" }));
    await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("settings"));
    const panel = within(await screen.findByRole("region", { name: "Settings" }));
    expect(await panel.findByRole("heading", { name: "Add an analysis provider" })).toBeVisible();
    expect(panel.getByRole("link", { name: "Configure analysis models" })).toHaveAttribute(
      "href",
      "https://github.com/BerriAI/lens/blob/main/docs/analysis.md",
    );
  });

  it("resumes deployment setup across tab switches and offers the first investigation when ready", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    const worker = {
      id: "worker",
      name: "Lens worker",
      revoked: false,
      analysis_key_id: "b".repeat(64),
      scope: { all_teams: true, api_key_hash: "", team_id: "" },
      last_seen: "1970-01-01T00:00:00Z",
    };
    const workers = vi.fn((): (typeof worker)[] => []);
    const models = vi.fn((): { model_group: string; providers: string[]; mode: string }[] => []);
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
      if (path === "/lens")
        return Response.json({
          lenses: [],
          workers: workers(),
          tracing_enabled: true,
        });
      if (path === "/lens/admin/model_group/info") return Response.json({ data: models() });
      if (path === "/lens/admin/models")
        return Response.json({
          data: models().map(({ model_group }) => ({ id: model_group })),
        });
      if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
      if (path === "/lens/admin/agents") return Response.json([]);
      if (path.startsWith("/lens/admin/preview")) return Response.json({ eligible: 0, selected: 0, executions: [] });
      if (path === "/v1/traces")
        return Response.json({
          data: [createLensDemoData().runs[0].trace.summary],
        });
      if (path === "/lens/admin/traces/findings") return Response.json([]);
      if (path === "/lens/admin/feedback/summary") return Response.json([]);
      return defaultResponse(path, true);
    });
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?tab=settings",
      onUrlUpdate,
    });
    const panel = within(await screen.findByRole("region", { name: "Settings" }));
    expect(await panel.findByRole("heading", { name: "Add an analysis provider" })).toBeVisible();
    expect(panel.queryByRole("button", { name: "New investigation" })).not.toBeInTheDocument();
    models.mockReturnValue([{ model_group: "analysis", providers: ["OpenAI"], mode: "chat" }]);
    workers.mockReturnValue([worker]);
    await user.click(panel.getByRole("button", { name: "Check configuration" }));
    expect(await panel.findByText("Models are configured; waiting for the analysis worker")).toBeVisible();
    expect(panel.queryByRole("button", { name: "New investigation" })).not.toBeInTheDocument();
    const tabs = within(await screen.findByRole("tablist", { name: "Lens" }));
    await user.click(tabs.getByRole("tab", { name: "Traces" }));
    expect(await screen.findByRole("table", { name: "Agent runs" })).toBeVisible();
    await user.click(tabs.getByRole("tab", { name: "Settings" }));
    expect(panel.getByText("1 analysis model available")).toBeVisible();
    workers.mockReturnValue([{ ...worker, last_seen: new Date().toISOString() }]);
    await user.click(panel.getByRole("button", { name: "Check configuration" }));
    expect(await panel.findByText("Analysis is configured")).toBeVisible();
    expect(network.mock.calls.every(([input]) => !requestPath(input).startsWith("/key/"))).toBe(true);
    expect(network.mock.calls.every(([input]) => !requestPath(input).startsWith("/lens/workers/"))).toBe(true);
    await user.click(panel.getByRole("button", { name: "View automatic analysis" }));
    await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("findings"));
    expect(lastUrl(onUrlUpdate).get("dialog")).toBeNull();
    expect(await screen.findByRole("region", { name: "Findings settings" })).toBeVisible();
  });

  it.each(["standalone", "embedded"] as const)("hides Settings for read-only %s sessions", async (surface) => {
    renderWithProviders(
      <LensHostProvider host={{ surface }}>
        <LensWorkspace accessToken="live-token" userRole="Admin" readOnly />
      </LensHostProvider>,
    );
    expect(await screen.findByRole("tablist", { name: "Lens" })).toBeVisible();
    await waitFor(() => expect(network).toHaveBeenCalled());
    expect(screen.queryByRole("tab", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("sends read-only sessions following a Settings link to the default tab", async () => {
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly />, {
      searchParams: "?tab=settings",
    });
    expect(await screen.findByRole("tab", { name: "Traces", selected: true })).toBeVisible();
  });

  it("turns the worker health dot off once heartbeats expire even when polling returns unchanged data", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const saved = createLensDemoData().lenses[0];
      const worker = {
        id: "worker",
        name: "Worker",
        revoked: false,
        analysis_key_id: "a".repeat(64),
        scope: saved.scope,
        last_seen: new Date().toISOString(),
      };
      network.mockImplementation(async (input) => {
        const path = requestPath(input);
        if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
        if (path === "/lens")
          return Response.json({
            lenses: [saved],
            workers: [worker],
            tracing_enabled: true,
          });
        if (path === "/v1/traces") return Response.json({ detail: "Tracing is not enabled" }, { status: 501 });
        return defaultResponse(path, true);
      });
      renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />);
      const tabs = within(await screen.findByRole("tablist", { name: "Lens" }));
      const settings = await tabs.findByRole("tab", { name: "Settings" });
      await waitFor(() => expect(settings).toHaveAttribute("title", "Analysis configured"));
      await vi.advanceTimersByTimeAsync(130000);
      await waitFor(() => expect(settings).toHaveAttribute("title", "Configure analysis"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls /lens every 2s while Settings waits for a worker, then drops to the 10s cadence once it connects", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const saved = createLensDemoData().lenses[0];
      const worker = {
        id: "worker",
        name: "Worker",
        revoked: false,
        analysis_key_id: "a".repeat(64),
        scope: saved.scope,
        last_seen: new Date(Date.now() - 600_000).toISOString(),
      };
      const workers = vi.fn(() => [worker]);
      const listCalls = () => network.mock.calls.filter(([input]) => requestPath(input) === "/lens").length;
      network.mockImplementation(async (input) => {
        const path = requestPath(input);
        if (path === "/lens/admin/signals") return Response.json({ model: "", threshold: 0.5, signals: [] });
        if (path === "/lens")
          return Response.json({
            lenses: [saved],
            workers: workers(),
            tracing_enabled: true,
          });
        if (path === "/v1/traces") return Response.json({ detail: "Tracing is not enabled" }, { status: 501 });
        return defaultResponse(path, true);
      });
      renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
        searchParams: "?tab=settings",
      });
      expect(await screen.findByRole("region", { name: "Settings" })).toBeVisible();
      const initial = listCalls();
      await vi.advanceTimersByTimeAsync(2000);
      await waitFor(() => expect(listCalls()).toBe(initial + 1));
      workers.mockReturnValue([{ ...worker, last_seen: new Date().toISOString() }]);
      await vi.advanceTimersByTimeAsync(2000);
      await waitFor(() => expect(listCalls()).toBe(initial + 2));
      await vi.advanceTimersByTimeAsync(2000);
      expect(listCalls()).toBe(initial + 2);
      await vi.advanceTimersByTimeAsync(8000);
      await waitFor(() => expect(listCalls()).toBe(initial + 3));
    } finally {
      vi.useRealTimers();
    }
  });
});

it("opens editable demo findings without touching live data", async () => {
  const user = userEvent.setup();
  const finding = createLensDemoData().lenses[0].findings.find((item) => item.kind === "issue")!;
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=findings&demo=true&agent=support_agent",
  });
  expect(await screen.findByRole("region", { name: "Findings settings" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Findings settings" })).toBeVisible();
  await user.click(await screen.findByRole("row", { name: finding.title }));
  expect(await screen.findByRole("heading", { name: finding.title })).toBeVisible();
  expect(network).not.toHaveBeenCalled();
});

it("should show only the selected agent's findings and open their report", async () => {
  const user = userEvent.setup();
  const data = createLensDemoData();
  const support = data.lenses[0].findings.find((finding) => finding.kind === "issue")!;
  const research = data.lenses[1].findings.find((finding) => finding.kind === "issue")!;
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=findings&demo=true&agent=research_agent&inbox_agent=support_agent",
  });
  expect(await screen.findByRole("row", { name: research.title })).toBeVisible();
  expect(screen.queryByRole("row", { name: support.title })).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: "Filter by agent" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Findings settings" })).toBeVisible();
  await user.click(screen.getByRole("row", { name: research.title }));
  const report = await screen.findByRole("complementary", {
    name: "Finding details",
  });
  expect(within(report).getByRole("heading", { name: research.title })).toBeVisible();
  expect(within(report).getByText(research.description)).toBeVisible();
  expect(network).not.toHaveBeenCalled();
});

it("keeps trace quick filters in links and clears them when leaving demo data", async () => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=traces&demo=true&agent=support_agent&status=error",
    onUrlUpdate,
  });
  const table = await screen.findByRole("table", { name: "Agent runs" });
  await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(4));
  await user.click(screen.getByRole("combobox", { name: "Filter traces by status" }));
  await user.click(await screen.findByRole("option", { name: "No errors" }));
  await expectUrl(onUrlUpdate, (url) => expect(url.get("status")).toBe("ok"));
  expect(await within(table).findByText("Can I return my headphones?")).toBeVisible();
  expect(within(table).queryByText("Where is order #1042?")).not.toBeInTheDocument();
  await user.click(screen.getByRole("switch", { name: "Demo data" }));
  await expectUrl(onUrlUpdate, (url) => expect([...url.keys()]).toEqual(["tab"]));
});

describe("Lens agent selector", () => {
  it("starts with runs from all agents and restores an explicit sidebar choice after a refresh", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    const first = renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?demo=true",
      onUrlUpdate,
    });
    const picker = await screen.findByRole("button", {
      name: "Agent: All agents",
    });
    const runs = await screen.findByRole("table", { name: "Agent runs" });
    expect(await within(runs).findByText("Where is order #1042?")).toBeVisible();
    expect(within(runs).getByText("Is the checkout release ready to ship?")).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Filter traces by agent" })).not.toBeInTheDocument();

    await user.click(picker);
    const search = screen.getByRole("textbox", { name: "Find agent" });
    await user.click(search);
    expect(search).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(search).toHaveFocus();
    await user.type(search, "release");
    const options = screen.getByRole("list", { name: "Agents" });
    expect(
      within(options)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([expect.stringContaining("release_agent")]);
    await user.click(within(options).getByRole("button", { name: /release_agent/ }));
    expect(await screen.findByRole("button", { name: "Agent: release_agent" })).toBeVisible();
    await waitFor(() => expect(within(runs).queryByText("Where is order #1042?")).not.toBeInTheDocument());
    await expectUrl(onUrlUpdate, (url) => expect(url.get("agent")).toBe("release_agent"));
    expect(window.localStorage.getItem("litellm.lens.agent.demo")).toBe("release_agent");
    expect(window.localStorage.getItem("litellm.lens.agent")).toBeNull();

    first.unmount();
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?demo=true",
    });
    expect(await screen.findByRole("button", { name: "Agent: release_agent" })).toBeVisible();
  });

  it("lets a shared link choose the agent over the remembered one", async () => {
    window.localStorage.setItem("litellm.lens.agent.demo", "release_agent");
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?demo=true&agent=research_agent",
    });
    expect(await screen.findByRole("button", { name: "Agent: research_agent" })).toBeVisible();
  });

  it("should open an agent from the directory and select its Traces navigation item", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?demo=true&tab=agents",
      onUrlUpdate,
    });
    const sidebar = within(screen.getByRole("complementary", { name: "Lens navigation" }));
    expect(sidebar.getByRole("tab", { name: "Agents" })).toHaveAttribute("aria-selected", "true");
    const directory = await screen.findByRole("region", {
      name: "Agents directory",
    });
    await user.click(
      await within(directory).findByRole("button", {
        name: "Open research_agent",
      }),
    );

    expect(sidebar.getByRole("tab", { name: "Traces" })).toHaveAttribute("aria-selected", "true");
    expect(sidebar.getByRole("button", { name: "Agent: research_agent" })).toBeVisible();
    expect(await screen.findByRole("table", { name: "Agent runs" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Agents directory" })).not.toBeInTheDocument();
    await expectUrl(onUrlUpdate, (url) => expect(url.get("agent")).toBe("research_agent"));
    expect(lastUrl(onUrlUpdate).get("tab")).toBe("traces");
    expect(lastUrl(onUrlUpdate).get("demo")).toBe("true");

    await user.click(screen.getByRole("tab", { name: "Agents", exact: true }));
    expect(await screen.findByRole("region", { name: "Agents directory" })).toBeVisible();
    expect(sidebar.getByRole("tab", { name: "Agents" })).toHaveAttribute("aria-selected", "true");
    expect(network).not.toHaveBeenCalled();
  });

  it("should keep navigation usable when collapsed and restore the selected agent when expanded", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?demo=true&agent=research_agent",
    });
    const sidebar = within(screen.getByRole("complementary", { name: "Lens navigation" }));
    expect(await sidebar.findByRole("button", { name: "Agent: research_agent" })).toBeVisible();
    await user.click(sidebar.getByRole("button", { name: "Collapse navigation" }));

    expect(sidebar.getByRole("button", { name: "Expand navigation" })).toBeVisible();
    expect(sidebar.queryByRole("button", { name: "Agent: research_agent" })).not.toBeInTheDocument();
    expect(sidebar.getByRole("link", { name: "Documentation" })).toBeVisible();
    await user.click(sidebar.getByRole("tab", { name: "Findings" }));
    expect(await screen.findByRole("region", { name: "Findings settings" })).toBeVisible();
    expect(sidebar.getByRole("tab", { name: "Findings" })).toHaveAttribute("aria-selected", "true");
    await user.click(sidebar.getByRole("tab", { name: "Agents" }));
    expect(await screen.findByRole("region", { name: "Agents directory" })).toBeVisible();

    await user.click(sidebar.getByRole("button", { name: "Expand navigation" }));
    expect(sidebar.getByRole("button", { name: "Collapse navigation" })).toBeVisible();
    expect(sidebar.getByRole("button", { name: "Agent: research_agent" })).toBeVisible();
    expect(sidebar.getByRole("tab", { name: "Agents" })).toHaveAttribute("aria-selected", "true");
  });

  it("should move focus down the vertical sidebar and activate a view only after Enter", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
      searchParams: "?demo=true&agent=support_agent",
    });
    const tabs = screen.getByRole("tablist", { name: "Lens" });
    expect(tabs).toHaveAttribute("aria-orientation", "vertical");
    const traces = within(tabs).getByRole("tab", { name: "Traces" });
    const agents = within(tabs).getByRole("tab", { name: "Agents" });
    const findings = within(tabs).getByRole("tab", { name: "Findings" });
    await user.click(traces);
    await user.keyboard("{ArrowDown}");

    expect(agents).toHaveFocus();
    expect(agents).toHaveAttribute("aria-selected", "false");
    await user.keyboard("{ArrowDown}");
    expect(findings).toHaveFocus();
    expect(traces).toHaveAttribute("aria-selected", "true");
    expect(findings).toHaveAttribute("aria-selected", "false");
    await user.keyboard("{Enter}");
    expect(findings).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("grid", { name: "Findings" })).toBeVisible();
  });

  it.each(["standalone", "embedded"] as const)("closes an open trace when %s switches agents", async (surface) => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    renderWithProviders(
      <LensHostProvider host={{ surface }}>
        <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
      </LensHostProvider>,
      { searchParams: "?demo=true&agent=support_agent", onUrlUpdate },
    );
    await user.click(await screen.findByText("Where is order #1042?"));
    const drawer = await screen.findByRole("complementary", {
      name: "Trace details",
    });
    expect(drawer).toBeVisible();
    await expectUrl(onUrlUpdate, (url) => expect(url.get("trace")).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Agent: support_agent" }));
    const picker = screen.getByRole("list", { name: "Agents" });
    await user.click(within(picker).getByRole("button", { name: /release_agent/ }));

    await waitFor(() => expect(drawer).toHaveAttribute("data-state", "closing"));
    act(() => fireEvent.animationEnd(drawer));
    expect(screen.queryByRole("complementary", { name: "Trace details" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Agent: release_agent" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Traces" })).toHaveAttribute("aria-selected", "true");
    const runs = screen.getByRole("table", { name: "Agent runs" });
    expect(within(runs).queryByText("Where is order #1042?")).not.toBeInTheDocument();
    await expectUrl(onUrlUpdate, (url) => expect(url.get("agent")).toBe("release_agent"));
    expect(lastUrl(onUrlUpdate).has("trace")).toBe(false);
    expect(lastUrl(onUrlUpdate).get("tab")).toBe("traces");
  });
});

it("discovers profiles from Traces and keeps the selected agent and time range in both directions", async () => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?demo=true&agent=support_agent&tab=traces&hours=168",
    onUrlUpdate,
  });
  await user.click(await screen.findByRole("button", { name: "Task profiles" }));
  const ranked = within(await screen.findByRole("list", { name: "Profiles ranked by runs" }));
  expect(ranked.getByRole("button", { name: /Workflows/ })).toHaveTextContent("7.4%");
  expect(ranked.getByRole("button", { name: /Workflows/ })).toHaveTextContent("4 runs");
  expect(ranked.getByRole("button", { name: /Unclassified/ })).toHaveTextContent("3.7%");
  expect(screen.queryByRole("combobox", { name: "Profile agent" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Agent: support_agent" })).toBeVisible();
  await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("profiles"));
  await expectUrl(onUrlUpdate, (url) => expect(url.get("agent")).toBe("support_agent"));
  await expectUrl(onUrlUpdate, (url) => expect(url.get("hours")).toBe("168"));
  await user.click(screen.getByRole("button", { name: "View traces" }));
  await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("traces"));
  await expectUrl(onUrlUpdate, (url) => expect(url.get("agent")).toBe("support_agent"));
  await expectUrl(onUrlUpdate, (url) => expect(url.get("hours")).toBe("168"));
  expect(network).not.toHaveBeenCalled();
});

it("carries a selected profile id into the real investigation setup and matching preview", async () => {
  const user = userEvent.setup();
  const coding = {
    profile_id: "recorded:Coding",
    name: "Coding",
    source: "recorded",
    run_count: 10,
    share: 1,
    request_count: 10,
    cost_observations: 10,
    spend_usd: 1,
  };
  const window = { agent: "assistant", start_ms: 0, end_ms: 1 };
  const coverage = { runs_listed: 10, runs_resolved: 10, truncated: false };
  network.mockImplementation(async (input, init) => {
    const request = await readRequest(input, init);
    if (request.path === "/lens/profiles/overview")
      return Response.json({
        window,
        coverage,
        totals: {
          runs: 10,
          requests: 10,
          matched_requests: 10,
          cost_observations: 10,
          spend_usd: 1,
          other_agent_requests: 0,
          shared_requests: 0,
        },
        profiles: [coding],
        points: [],
      });
    if (request.path === "/lens/profiles/matrix")
      return Response.json({
        window,
        coverage,
        profiles: [],
        models: [],
        cells: [],
        compatibility: [],
        other_agent_requests: 0,
      });
    if (request.path === "/lens/profiles/detail")
      return Response.json({
        window,
        coverage,
        profile: coding,
        definition: null,
        runs: [],
        models: [],
      });
    if (request.path === "/lens/profiles/taxonomy")
      return Response.json({
        taxonomy: null,
        discovery_available: false,
        can_write: false,
      });
    if (request.path === "/lens/admin/preview/sample")
      return Response.json({ eligible: 10, selected: 10, executions: [] });
    if (request.path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    if (request.path === "/lens/admin/agents") return Response.json(["assistant"]);
    if (request.path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(request.path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=profiles&agent=assistant&hours=168",
  });
  await user.click(await screen.findByRole("button", { name: /^Coding/ }));
  await user.click(await screen.findByRole("button", { name: "Investigate these runs" }));
  expect(await screen.findByRole("region", { name: "New investigation" })).toBeVisible();
  expect(await screen.findByRole("combobox", { name: "Profile" })).toHaveTextContent("Coding");
  expect(screen.getByRole("combobox", { name: "Agent (optional)" })).toHaveValue("assistant");
  expect(screen.getByRole("spinbutton", { name: "Review the last" })).toHaveValue(7);
  expect(await screen.findByText("10 matching runs")).toBeVisible();
  const requests = await Promise.all(network.mock.calls.map(([input, init]) => readRequest(input, init)));
  expect(requests).toContainEqual(
    expect.objectContaining({
      path: "/lens/admin/preview/sample",
      body: expect.objectContaining({
        lookback_hours: 168,
        selection: expect.objectContaining({
          profile: "recorded:Coding",
          agent_name: "assistant",
        }),
      }),
    }),
  );
});

it("should show the signed in user in the sidebar and log out from its menu", async () => {
  const user = userEvent.setup();
  const signOut = vi.fn();
  const view = renderWithProviders(
    <LensHostProvider
      host={{
        surface: "standalone",
        user: { name: "kerry@berri.ai", role: "proxy_admin_viewer", signOut },
      }}
    >
      <LensWorkspace accessToken="" userRole="proxy_admin_viewer" readOnly />
    </LensHostProvider>,
  );
  const sidebar = within(await screen.findByRole("complementary", { name: "Lens navigation" }));
  const account = sidebar.getByRole("button", {
    name: "Account: kerry@berri.ai, Admin Viewer",
  });
  expect(account).toHaveTextContent("KE");
  expect(within(account).getByText("kerry@berri.ai")).toBeVisible();
  expect(within(account).getByText("Admin Viewer")).toBeVisible();
  expect(screen.queryByRole("menuitem", { name: "Logout" })).not.toBeInTheDocument();
  await user.click(account);
  await user.click(await screen.findByRole("menuitem", { name: "Logout" }));
  expect(signOut).toHaveBeenCalledOnce();

  await user.click(sidebar.getByRole("button", { name: "Collapse navigation" }));
  const collapsed = sidebar.getByRole("button", {
    name: "Account: kerry@berri.ai, Admin Viewer",
  });
  expect(within(collapsed).queryByText("kerry@berri.ai")).not.toBeInTheDocument();
  await user.click(collapsed);
  await user.click(await screen.findByRole("menuitem", { name: "Logout" }));
  expect(signOut).toHaveBeenCalledTimes(2);

  view.rerender(
    <LensHostProvider host={{ surface: "standalone" }}>
      <LensWorkspace accessToken="" userRole="proxy_admin_viewer" readOnly />
    </LensHostProvider>,
  );
  expect(sidebar.getByRole("link", { name: "Documentation" })).toBeVisible();
  expect(sidebar.queryByRole("button", { name: /^Account:/ })).not.toBeInTheDocument();
});

it("uses the vertical sidebar when embedded and restores the selected view from its URL", async () => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  const workspace = (
    <LensHostProvider host={{ surface: "embedded" }}>
      <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
    </LensHostProvider>
  );
  const first = renderWithProviders(workspace, {
    searchParams: "?demo=true&agent=support_agent&tab=traces",
    onUrlUpdate,
  });
  expect(screen.getByRole("heading", { name: "Traces", level: 1 })).toBeVisible();
  const sidebar = within(screen.getByRole("complementary", { name: "Lens navigation" }));
  expect(await sidebar.findByRole("button", { name: "Agent: support_agent" })).toBeVisible();
  expect(sidebar.getByRole("link", { name: "Documentation" })).toHaveAttribute(
    "href",
    "https://docs.litellm.ai/docs/proxy/lens",
  );
  const tabs = sidebar.getByRole("tablist", { name: "Lens" });
  expect(tabs).toHaveAttribute("aria-orientation", "vertical");
  const traces = within(tabs).getByRole("tab", { name: "Traces" });
  const agents = within(tabs).getByRole("tab", { name: "Agents" });
  const findings = within(tabs).getByRole("tab", { name: "Findings" });
  await user.click(traces);
  await user.keyboard("{ArrowDown}");
  expect(agents).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(findings).toHaveFocus();
  expect(traces).toHaveAttribute("aria-selected", "true");
  await user.keyboard("{Enter}");
  expect(findings).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByRole("grid", { name: "Findings" })).toBeVisible();
  await user.click(sidebar.getByRole("button", { name: "Collapse navigation" }));
  expect(sidebar.queryByRole("button", { name: "Agent: support_agent" })).not.toBeInTheDocument();
  expect(sidebar.getByRole("tab", { name: "Findings", selected: true })).toBeVisible();
  await user.click(sidebar.getByRole("button", { name: "Expand navigation" }));
  expect(sidebar.getByRole("button", { name: "Agent: support_agent" })).toBeVisible();
  await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("findings"));
  const searchParams = lastUrl(onUrlUpdate);
  expect(searchParams.get("agent")).toBe("support_agent");
  expect(searchParams.get("demo")).toBe("true");
  first.unmount();
  renderWithProviders(workspace, { searchParams });
  expect(screen.getByRole("tab", { name: "Findings" })).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByRole("grid", { name: "Findings" })).toBeVisible();
  expect(network).not.toHaveBeenCalled();
});

it("renders navigation in the gateway sidebar and follows its collapsed state", async () => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  const onNavigate = vi.fn();
  function Gateway() {
    const [target, setTarget] = useState<HTMLElement | null>(null);
    const [collapsed, setCollapsed] = useState(false);
    const Container = useMemo(
      () =>
        function NavigationContainer({ children }: { readonly children: ReactNode }) {
          return target ? createPortal(children, target) : null;
        },
      [target],
    );
    return (
      <>
        <aside aria-label="Gateway navigation" ref={setTarget} />
        <button onClick={() => setCollapsed(!collapsed)}>
          {collapsed ? "Expand gateway navigation" : "Collapse gateway navigation"}
        </button>
        <LensHostProvider
          host={{
            surface: "embedded",
            navigation: { Container, collapsed, onNavigate },
          }}
        >
          <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
        </LensHostProvider>
      </>
    );
  }
  renderWithProviders(<Gateway />, {
    searchParams: "?demo=true&agent=support_agent&tab=traces",
    onUrlUpdate,
  });
  const sidebar = within(screen.getByRole("complementary", { name: "Gateway navigation" }));
  const workspace = within(screen.getByRole("main"));
  expect(await sidebar.findByRole("button", { name: "Agent: support_agent" })).toBeVisible();
  expect(workspace.queryByRole("tablist", { name: "Lens" })).not.toBeInTheDocument();
  expect(screen.queryByRole("complementary", { name: "Lens navigation" })).not.toBeInTheDocument();
  expect(sidebar.getByRole("link", { name: "Documentation" })).toBeVisible();
  expect(sidebar.queryByRole("group", { name: "Color theme" })).not.toBeInTheDocument();
  const tabs = sidebar.getByRole("tablist", { name: "Lens" });
  expect(tabs).toHaveAttribute("aria-orientation", "vertical");
  await user.click(within(tabs).getByRole("tab", { name: "Traces" }));
  expect(onNavigate).toHaveBeenCalled();
  onNavigate.mockClear();
  await user.keyboard("{ArrowDown}");
  expect(within(tabs).getByRole("tab", { name: "Agents" })).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(within(tabs).getByRole("tab", { name: "Findings" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(within(tabs).getByRole("tab", { name: "Findings", selected: true })).toBeVisible();
  expect(onNavigate).toHaveBeenCalled();
  await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("findings"));
  onNavigate.mockClear();
  await user.click(sidebar.getByRole("button", { name: "Agent: support_agent" }));
  await user.click(
    within(screen.getByRole("list", { name: "Agents" })).getByRole("button", {
      name: /release_agent/,
    }),
  );
  expect(onNavigate).toHaveBeenCalled();
  await expectUrl(onUrlUpdate, (url) => expect(url.get("agent")).toBe("release_agent"));
  await user.click(screen.getByRole("button", { name: "Collapse gateway navigation" }));
  expect(sidebar.queryByRole("button", { name: "Agent: release_agent" })).not.toBeInTheDocument();
  expect(sidebar.getByRole("tab", { name: "Traces" })).toHaveAttribute("title", "Traces");
  await user.click(sidebar.getByRole("tab", { name: "Traces" }));
  expect(sidebar.getByRole("tab", { name: "Traces", selected: true })).toBeVisible();
  expect(await workspace.findByRole("table", { name: "Agent runs" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Expand gateway navigation" }));
  expect(sidebar.getByRole("button", { name: "Agent: release_agent" })).toBeVisible();
  expect(sidebar.getByRole("tab", { name: "Traces" })).not.toHaveAttribute("title");
  onNavigate.mockClear();
  await user.click(sidebar.getByRole("link", { name: "Documentation" }));
  expect(onNavigate).toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});

it("accepts navigation and live themes from its same-origin gateway parent", async () => {
  const postMessage = vi.fn();
  const parent = { postMessage } as unknown as Window;
  const parentProperty = vi.spyOn(window, "parent", "get").mockReturnValue(parent);
  const originalUrl = window.location.href;
  const originalClass = document.documentElement.className;
  const originalScheme = document.documentElement.style.colorScheme;
  window.history.replaceState(null, "", "/gateway/lens/ui/");
  const onUrlUpdate = vi.fn();

  function Surface() {
    const { forcedTheme } = useTheme();
    return (
      <LensHostProvider
        host={{
          surface: "standalone",
          gatewayFrameNavigation: Boolean(forcedTheme),
        }}
      >
        <LensWorkspace accessToken="" userRole="Admin" readOnly={false} />
      </LensHostProvider>
    );
  }

  function HostedWorkspace() {
    const gatewayTheme = useGatewayFrameTheme();
    return (
      <ThemeProvider attribute="class" defaultTheme="light" storageKey="lens-frame-test" forcedTheme={gatewayTheme}>
        <Surface />
      </ThemeProvider>
    );
  }

  const send = (command: object, source: Window = parent, origin = window.location.origin) => {
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source,
          origin,
          data: { channel: "litellm-lens:v1", command },
        }),
      );
    });
  };
  try {
    renderWithProviders(<HostedWorkspace />, {
      searchParams: "?demo=true&agent=support_agent&tab=traces",
      onUrlUpdate,
    });
    expect(postMessage).toHaveBeenCalledWith({ channel: "litellm-lens:v1", type: "ready" }, window.location.origin);
    send({ type: "theme", theme: "dark" }, parent, "https://other.example");
    expect(screen.getByRole("group", { name: "Color theme" })).toBeVisible();

    send({ type: "theme", theme: "dark" });
    expect(document.documentElement).toHaveClass("dark");
    expect(screen.queryByRole("complementary", { name: "Lens navigation" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Color theme" })).not.toBeInTheDocument();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "navigation",
        navigation: expect.objectContaining({
          activeTab: "traces",
          currentAgent: "support_agent",
          agentLabel: "Agent",
          tabs: expect.arrayContaining([expect.objectContaining({ value: "findings" })]),
        }),
      }),
      window.location.origin,
    );

    send({ type: "tab", value: "findings" }, window);
    expect(onUrlUpdate).not.toHaveBeenCalled();
    send({ type: "tab", value: "findings" });
    expect(await screen.findByRole("grid", { name: "Findings" })).toBeVisible();
    await expectUrl(onUrlUpdate, (url) => expect(url.get("tab")).toBe("findings"));
    send({ type: "agent", value: "release_agent" });
    await expectUrl(onUrlUpdate, (url) => expect(url.get("agent")).toBe("release_agent"));
    send({ type: "theme", theme: "light" });
    expect(document.documentElement).toHaveClass("light");
    expect(window.localStorage.getItem("lens-frame-test")).toBeNull();
  } finally {
    parentProperty.mockRestore();
    window.history.replaceState(null, "", originalUrl);
    document.documentElement.className = originalClass;
    document.documentElement.style.colorScheme = originalScheme;
  }
});

it("should switch color themes from the sidebar and restore the saved preference after reopening", async () => {
  const user = userEvent.setup();
  const initialClassName = document.documentElement.className;
  const initialColorScheme = document.documentElement.style.colorScheme;
  const storageKey = "lens-theme-test";
  const workspace = (
    <ThemeProvider attribute="class" defaultTheme="light" storageKey={storageKey}>
      <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
    </ThemeProvider>
  );

  try {
    const first = renderWithProviders(workspace, {
      searchParams: "?demo=true",
    });
    expect(document.documentElement).toHaveClass("light");
    expect(screen.getByRole("button", { name: "Light mode" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Dark mode" }));
    expect(document.documentElement).toHaveClass("dark");
    expect(screen.getByRole("button", { name: "Dark mode" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Light mode" })).toHaveAttribute("aria-pressed", "false");
    expect(window.localStorage.getItem(storageKey)).toBe("dark");

    first.unmount();
    document.documentElement.classList.remove("dark");
    const reopened = renderWithProviders(workspace, {
      searchParams: "?demo=true",
    });
    expect(document.documentElement).toHaveClass("dark");
    expect(screen.getByRole("button", { name: "Dark mode" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Light mode" }));
    expect(document.documentElement).toHaveClass("light");
    expect(document.documentElement).not.toHaveClass("dark");
    expect(screen.getByRole("button", { name: "Light mode" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Dark mode" })).toHaveAttribute("aria-pressed", "false");
    expect(window.localStorage.getItem(storageKey)).toBe("light");

    await user.click(screen.getByRole("button", { name: "Collapse navigation" }));
    await user.click(screen.getByRole("button", { name: "Toggle color theme" }));
    expect(document.documentElement).toHaveClass("dark");
    expect(window.localStorage.getItem(storageKey)).toBe("dark");
    await user.click(screen.getByRole("button", { name: "Expand navigation" }));
    expect(screen.getByRole("button", { name: "Dark mode" })).toHaveAttribute("aria-pressed", "true");
    reopened.unmount();
  } finally {
    document.documentElement.className = initialClassName;
    document.documentElement.style.colorScheme = initialColorScheme;
    window.localStorage.removeItem(storageKey);
  }
});

it.each(["standalone", "embedded"] as const)(
  "keeps %s page actions usable as forms open and the selected tab changes",
  async (surface) => {
    const user = userEvent.setup();
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens")
        return Response.json({
          lenses: [],
          workers: [],
          tracing_enabled: true,
        });
      if (path === "/lens/evals" || path === "/lens/admin/datasets") return Response.json([]);
      if (path === "/v1/traces/agents") return Response.json({ agents: [] });
      return defaultResponse(path, true);
    });
    renderWithProviders(
      <LensHostProvider host={{ surface, analysis: "deployment" }}>
        <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
      </LensHostProvider>,
      { searchParams: "?tab=evals" },
    );
    const actions = within(await screen.findByRole("group", { name: "Page actions" }));
    await user.click(await actions.findByRole("button", { name: "New eval" }));
    const form = await screen.findByRole("form", { name: "New eval" });
    fireEvent.change(within(form).getByRole("textbox", { name: "Name", exact: true }), {
      target: { value: "regressions" },
    });
    expect(actions.queryByRole("button", { name: "New eval" })).not.toBeInTheDocument();
    await user.click(within(form).getByRole("button", { name: "Cancel" }));
    expect(await actions.findByRole("button", { name: "New eval" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Agents" }));
    expect(actions.queryByRole("button", { name: "New eval" })).not.toBeInTheDocument();
    await user.click(await actions.findByRole("button", { name: "Connect agent" }));
    expect(
      await screen.findByRole("button", {
        name: surface === "standalone" ? "Copy instructions with new key" : "Copy setup instructions",
      }),
    ).toBeVisible();
    expect(screen.getByRole("region", { name: "Connect an agent" })).toBeVisible();
    expect(actions.queryByRole("button", { name: "Connect agent" })).not.toBeInTheDocument();
  },
);

it("lets an unselected Profiles page choose an agent from its empty state", async () => {
  const user = userEvent.setup();
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, {
    searchParams: "?demo=true&tab=profiles&agent=*",
  });
  await user.click(
    await screen.findByRole("button", {
      name: "Choose an agent for profiles: Select an agent",
    }),
  );
  await user.click(
    within(screen.getByRole("list", { name: "Agents" })).getByRole("button", {
      name: /support_agent/,
    }),
  );
  expect(screen.getByRole("tab", { name: "Profiles", selected: true })).toBeVisible();
  expect(await screen.findByRole("list", { name: "Profiles ranked by runs" })).toBeVisible();
  expect(screen.queryByText("Select an agent to explore its tasks")).not.toBeInTheDocument();
});

it("keeps page filtering visible and changes agent without leaving Findings", async () => {
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, {
    searchParams: "?demo=true&tab=findings&agent=support_agent",
    onUrlUpdate,
  });
  const scope = within(screen.getByRole("group", { name: "Page agent filter" }));
  expect(scope.getByRole("button", { name: "Filter page by agent: support_agent" })).toBeVisible();
  await user.click(scope.getByRole("button", { name: "Show all agents" }));
  await expectUrl(onUrlUpdate, (url) => expect(url.get("agent")).toBe("*"));
  expect(screen.getByRole("tab", { name: "Findings", selected: true })).toBeVisible();
  expect(await screen.findByRole("button", { name: "View all investigations" })).toBeVisible();
  expect(screen.queryByText(/Next run:/)).not.toBeInTheDocument();
  await user.click(scope.getByRole("button", { name: "Filter page by agent: All agents" }));
  await user.click(
    within(screen.getByRole("list", { name: "Agents" })).getByRole("button", {
      name: /research_agent/,
    }),
  );
  expect(
    await scope.findByRole("button", {
      name: "Filter page by agent: research_agent",
    }),
  ).toBeVisible();
  expect(screen.getByRole("tab", { name: "Findings", selected: true })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Datasets" }));
  expect(screen.queryByRole("group", { name: "Page agent filter" })).not.toBeInTheDocument();
});

it("caps only unread Findings at 9+ and remembers opening one across a reload", async () => {
  const user = userEvent.setup();
  const lens = createLensDemoData().lenses[0];
  const original = lens.findings.find((finding) => finding.kind === "issue")!;
  const findings = Array.from({ length: 10 }, (_, index) => ({
    ...original,
    id: `finding-${index}`,
    title: `Failure ${index}`,
  }));
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens")
      return Response.json({
        lenses: [{ ...lens, findings }],
        workers: [],
        tracing_enabled: true,
      });
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(path, true);
  });
  const props = { accessToken: "test", userRole: "Admin", readOnly: false };
  const first = renderWithProviders(<LensWorkspace {...props} />, {
    searchParams: "?tab=findings",
  });
  const tab = await screen.findByRole("tab", { name: "Findings" });
  await waitFor(() => expect(tab).toHaveAccessibleDescription("10 unread findings"));
  expect(within(tab).getByText("9+")).toBeVisible();
  expect(screen.getByRole("tab", { name: "Alerts" })).not.toHaveAccessibleDescription();
  await user.click(screen.getByRole("row", { name: "Failure 0", exact: true }));
  await waitFor(() => expect(tab).toHaveAccessibleDescription("9 unread findings"));
  first.unmount();
  renderWithProviders(<LensWorkspace {...props} />, {
    searchParams: "?tab=findings",
  });
  await waitFor(() =>
    expect(screen.getByRole("tab", { name: "Findings" })).toHaveAccessibleDescription("9 unread findings"),
  );
  expect(
    within(screen.getByRole("row", { name: "Failure 0", exact: true })).queryByLabelText("Unread"),
  ).not.toBeInTheDocument();
});

it("preserves a report draft through model setup and refreshes readiness on return", async () => {
  let configured = false;
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    if (path === "/lens/admin/reports") return Response.json({ configured, reports: [] });
    if (path === "/lens/admin/reports/plan")
      return Response.json({
        metrics: { traces: 12 },
        sampled_traces: 8,
        estimated_cost_usd: 0.02,
        issue: null,
      });
    if (path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    if (path === "/lens/admin/signals") return Response.json({ signals: [] });
    return defaultResponse(path, true);
  });
  renderWithProviders(
    <LensHostProvider host={{ surface: "standalone" }}>
      <LensWorkspace accessToken="live-token" userRole="Admin" readOnly={false} />
    </LensHostProvider>,
    {
      searchParams: "?tab=reports&report_view=generate&report_template=custom",
    },
  );
  const user = userEvent.setup();
  const question = await screen.findByRole("textbox", {
    name: "Question",
    exact: true,
  });
  fireEvent.change(question, {
    target: { value: "Which handoffs should we fix first?" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "What to look for" }), {
    target: { value: "Check permission failures." },
  });
  await user.click(screen.getByRole("button", { name: "Set up analysis" }));
  expect(screen.getByRole("tab", { name: "Settings", selected: true })).toBeVisible();
  configured = true;
  await user.click(screen.getByRole("button", { name: "Back to report" }));
  expect(screen.getByRole("textbox", { name: "Question", exact: true })).toHaveValue(
    "Which handoffs should we fix first?",
  );
  expect(screen.getByRole("textbox", { name: "What to look for" })).toHaveValue("Check permission failures.");
  expect(await screen.findByText("12 matching traces · 8 selected for analysis")).toBeVisible();
  expect(screen.getByRole("button", { name: "Generate report" })).toBeEnabled();
});

it("publishes company tabs to the gateway while keeping the user picker in the workspace", async () => {
  const postMessage = vi.spyOn(window.parent, "postMessage");
  try {
    renderWithProviders(
      <LensHostProvider host={{ surface: "embedded", gatewayFrameNavigation: true }}>
        <LensWorkspace accessToken="" userRole="Admin" readOnly={false} />
      </LensHostProvider>,
      { searchParams: "?demo=true&experience=company" },
    );
    expect(await screen.findByRole("button", { name: "Filter users: All users" })).toBeVisible();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "navigation",
        navigation: expect.objectContaining({
          activeTab: "overview",
          tabs: expect.arrayContaining([expect.objectContaining({ value: "work" }), expect.objectContaining({ value: "insights", label: "Insights" })]),
          currentAgent: null,
          agents: [],
          agentLabel: "User",
        }),
      }),
      window.location.origin,
    );
  } finally {
    postMessage.mockRestore();
  }
});

it("opens an empty Signals page without reading company usage", async () => {
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens/workspace/experience")
      return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: {
      ...defaultConfig, signals: [], model: "decision", embedding_model: "embedding", efficient_model: "chat", smart_model: "chat",
    } });
    if (path === "/lens/company/models")
      return Response.json({ decision: ["decision"], chat: ["chat"], embedding: ["embedding"] });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=signals",
  });
  expect(await screen.findByText("No trace signals configured.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Add signal" })).toBeEnabled();
  expect(network.mock.calls.map(([input]) => requestPath(input))).not.toContain("/lens/company/dashboard");
});

it("creates a Choice signal in the company demo and reopens its alert and tuning controls", async () => {
  const user = userEvent.setup();
  renderWithProviders(<LensWorkspace accessToken="" userRole="Admin" readOnly={false} />, {
    searchParams: "?demo=true&experience=company&tab=signals",
  });
  expect(await screen.findByText("No trace signals configured.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Tune from traces" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Add signal" }));
  const editor = within(await screen.findByRole("dialog"));
  await user.type(editor.getByLabelText("Signal name"), "Requested review");
  await user.type(editor.getByLabelText("Question for Requested review"), "Which review was requested?");
  await user.click(editor.getByRole("radio", { name: "Choice" }));
  await user.type(editor.getByLabelText("Option 1"), "Code");
  await user.type(editor.getByLabelText("Option 2"), "Design");
  await user.click(editor.getByLabelText("Alert when answer is Code"));
  await user.click(editor.getByRole("button", { name: "Save signal" }));
  await user.click(await screen.findByRole("button", { name: "Edit Requested review" }));
  const saved = within(await screen.findByRole("dialog"));
  expect(saved.getByLabelText("Option 1")).toHaveValue("Code");
  expect(saved.getByLabelText("Alert when answer is Code")).toBeChecked();
  await user.click(saved.getByRole("button", { name: "Tune from traces" }));
  const tuning = within(await screen.findByRole("region", { name: "Tune from traces" }));
  expect(await tuning.findByRole("button", { name: "Code" })).toBeEnabled();
  expect(tuning.getByRole("button", { name: "Design" })).toBeEnabled();
});

it("reopens the workspace automatically after a confirmed memory limit clears", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const settled = Promise.withResolvers<Response>();
  network.mockResolvedValueOnce(Response.json({ detail: "Lens storage is unavailable", code: "storage_memory_limit" }, { status: 503 }));
  network.mockImplementationOnce(() => settled.promise);
  try {
    renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />);
    expect(await screen.findByText(/ClickHouse reached its memory limit/)).toBeVisible();
    expect(screen.getByText(/check ClickHouse memory usage and running queries/)).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText("Checking again…")).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();
    settled.resolve(Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true }));
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeVisible();
    expect(screen.queryByText(/ClickHouse reached/)).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("leaves a forbidden workspace for the user to resolve without polling", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  network.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  try {
    renderWithProviders(<LensWorkspace accessToken="test" userRole="Internal User" readOnly={true} />);
    expect(await screen.findByText("Ask your proxy administrator for access.")).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(network).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/automatically|ClickHouse/)).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes cached settings and usage after a failed poll and drops data when access expires", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const settings = (name: string) => Response.json({ revision: 1, config: {
    ...defaultConfig, model: "judge", embedding_model: "vector", efficient_model: "chat", smart_model: "chat",
    signals: [{ id: "errors", name, kind: "metadata", field: "tool_errors", minimum: 2 }],
  } });
  const counts = (count: number) => Response.json({ totals: emptyMetrics(), groups: {}, signals: { errors: count } });
  const config = vi.fn(() => settings("Tool errors"));
  const dashboard = vi.fn(() => counts(2));
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens/workspace/experience") return Response.json({ mode: "company", can_manage: true, can_scope: true });
    if (path === "/lens/company/models") return Response.json({ decision: ["judge"], embedding: ["vector"], chat: ["chat"] });
    if (path === "/lens/company/config") return config();
    if (path === "/lens/company/dashboard") return dashboard();
    return defaultResponse(path, true);
  });
  const tick = () => act(async () => vi.advanceTimersByTimeAsync(60_000));
  try {
    renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, { searchParams: "?tab=signals" });
    expect(await screen.findByText("2 matches")).toBeVisible();
    config.mockImplementationOnce(() => Response.json({}, { status: 409 }));
    dashboard.mockImplementationOnce(() => Response.json({}, { status: 409 }));
    await tick();
    expect(config).toHaveBeenCalledTimes(2);
    expect(dashboard).toHaveBeenCalledTimes(2);
    expect(screen.getByText("2 matches")).toBeVisible();
    config.mockImplementationOnce(() => settings("Repeated tool errors"));
    dashboard.mockImplementationOnce(() => counts(5));
    await tick();
    expect(screen.getByText("Repeated tool errors")).toBeVisible();
    expect(screen.getByText("5 matches")).toBeVisible();
    dashboard.mockImplementationOnce(() => Response.json({}, { status: 403 }));
    await tick();
    expect(screen.getByText("Count unavailable")).toBeVisible();
    expect(screen.queryByText("5 matches")).not.toBeInTheDocument();
    config.mockImplementationOnce(() => Response.json({}, { status: 401 }));
    await tick();
    expect(screen.getByText("Sign in again, then reopen Lens.")).toBeVisible();
    expect(screen.queryByText("Tool errors")).not.toBeInTheDocument();
    await tick();
    expect(config).toHaveBeenCalledTimes(5);
    expect(dashboard).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { tab: "overview", body: {}, memory: false },
  { tab: "work", body: { code: "storage_memory_limit" }, memory: true },
])("keeps partial usage and navigation on $tab when the usage query fails", async ({ tab, body, memory }) => {
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens/workspace/experience")
      return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true, user_id: "example", name: "Example" });
    if (path === "/lens/company/breakdown") return Response.json({ rows: [{
      kind: "model", name: "Measured model", traces: 0, responses: 127, priced: 127, spend: 42,
    }] });
    if (path === "/lens/company/dashboard") return Response.json(body, { status: 503 });
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: { ...defaultConfig, signals: [{ id: "review", name: "Review requested", kind: "decision", question: "Was a review requested?" }], model: "Example", embedding_model: "Vector", efficient_model: "Lightweight chat", smart_model: "Smart chat" } });
    if (path === "/lens/company/models") return Response.json({ decision: ["Example"], chat: ["Lightweight chat", "Smart chat"], embedding: ["Vector"] });
    return defaultResponse(path, true);
  });
  const user = userEvent.setup();
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, { searchParams: "?tab=" + tab });
  expect(await screen.findByRole("heading", { name: "Usage couldn’t load for this date range" })).toBeVisible();
  if (memory) expect(screen.getByText(/ClickHouse reached its memory limit/)).toBeVisible();
  else expect(screen.queryByText(/ClickHouse/)).not.toBeInTheDocument();
  expect(await screen.findByRole("row", { name: "Measured model 127 $42.00" })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Signals" }));
  expect(await screen.findByRole("button", { name: "Add signal" })).toBeVisible();
  expect(screen.getByText("Count unavailable")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Settings" }));
  await user.click(await screen.findByRole("button", { name: "Configure models" }));
  expect(screen.getByRole("combobox", { name: "Decision model" })).toHaveTextContent("Example");
});

it("keeps a Work deep link open until settings confirm that setup is required", async () => {
  const settings = Promise.withResolvers<Response>();
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens/workspace/experience") return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/config") return settings.promise;
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, { searchParams: "?tab=work" });
  expect(await screen.findByText("Loading workspace settings…")).toBeVisible();
  expect(screen.getByRole("heading", { name: "Work" })).toBeVisible();
  settings.resolve(Response.json({ revision: 1, config: defaultConfig }));
  expect(await screen.findByRole("button", { name: "Set up models" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "Overview" })).toBeVisible();
});

it("preserves a configured model missing from the catalog when saving the other roles", async () => {
  const user = userEvent.setup();
  const writes: unknown[] = [];
  const partial = { ...defaultConfig, model: "Saved judge" };
  network.mockImplementation(async (input, init) => {
    const { path, method, body } = await readRequest(input, init);
    if (path === "/lens/workspace/experience")
      return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/config" && method === "PUT") {
      writes.push(body);
      return Response.json({ revision: 2, config: partial });
    }
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: partial });
    if (path === "/lens/company/models")
      return Response.json({ status: "ready", decision: [], embedding: ["Vector"], chat: ["Writer"] });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />);
  await user.click(await screen.findByRole("button", { name: "Set up models" }));
  const editor = within(screen.getByRole("dialog"));
  expect(editor.getByRole("combobox", { name: "Decision model" })).toHaveTextContent("Saved judge");
  await user.click(editor.getByRole("button", { name: "Save progress" }));
  await waitFor(() => expect(writes).toEqual([expect.objectContaining({
    config: expect.objectContaining({ model: "Saved judge", embedding_model: "Vector", smart_model: "Writer" }),
  })]));
});

it.each(["acknowledged", "response lost"] as const)(
  "unlocks Work after adding a gateway model and saving (%s)", async (outcome) => {
  const user = userEvent.setup();
  let refreshed = false;
  let saved = false;
  const progress = Promise.withResolvers<Response>();
  const confirmed = { revision: 2, config: { ...defaultConfig, model: "judge", embedding_model: "vectors", efficient_model: "gpt-7-luna", smart_model: "gpt-7-astra" } };
  network.mockImplementation(async (input, init) => {
    const { path, method, body } = await readRequest(input, init);
    if (path === "/lens/workspace/experience") return Response.json({ mode: "unconfigured", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/config" && method === "PUT") {
      expect(body).toMatchObject({ config: confirmed.config, analyze_recent: true });
      saved = true;
      if (outcome === "response lost") throw new TypeError("Connection interrupted");
      return Response.json(confirmed);
    }
    if (path === "/lens/company/config" && saved) {
      if (outcome === "response lost") return Response.json({ ...confirmed, recent_sample: { size: 3, processed: 0 } });
      return progress.promise;
    }
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: defaultConfig, sample_limit: 3 });
    if (path === "/lens/admin/gateway/refresh" && method === "POST") {
      refreshed = true;
      return Response.json({ configured: true, connected: true });
    }
    if (path === "/lens/company/models") return Response.json({
      status: "ready", decision: ["judge"], chat: ["gpt-7-luna", "gpt-7-astra"], embedding: refreshed ? ["vectors"] : [],
    });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />);
  await user.click(await screen.findByRole("button", { name: "Set up models" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByRole("combobox", { name: "Embedding model" })).toBeDisabled();
  await user.click(dialog.getByRole("button", { name: "Refresh models" }));
  await waitFor(() => expect(dialog.getByRole("combobox", { name: "Embedding model" })).toHaveTextContent("vectors"));
  await user.click(dialog.getByRole("button", { name: "Save and analyze recent work" }));
  try {
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("tab", { name: "Work" })).not.toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("tab", { name: "Work" }));
    expect(await screen.findByRole("heading", { name: "Work" })).toBeVisible();
  } finally {
    progress.resolve(Response.json(confirmed));
  }
});

it("finds a team's skill for the selected day while usage totals are unavailable", async () => {
  const user = userEvent.setup();
  const date = "2024-04-03";
  const requests: string[] = [];
  network.mockImplementation(async (input, init) => {
    const { path, query } = await readRequest(input, init);
    requests.push(path);
    if (path === "/lens/workspace/experience") return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/models") return Response.json({ decision: ["decision"], chat: ["chat"], embedding: ["embedding"] });
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: {
      ...defaultConfig, model: "decision", embedding_model: "embedding", efficient_model: "chat", smart_model: "chat",
    } });
    if (path === "/lens/company/dashboard") return Response.json({}, { status: 503 });
    if (path === "/lens/admin/company/skills/audiences") {
      return Response.json(query.get("date") === date && query.get("search") === "design" ? [
        { value: "team:Design", label: "Design", caption: "" },
      ] : []);
    }
    if (path === "/lens/company/skills" && query.get("date") !== date) return Response.json({
      status: "failed", retrying: true, reason: "rate_limited", skill: null,
    });
    if (path === "/lens/company/skills") return Response.json({
      status: "ready", date, cluster_count: query.get("scope") === "team:Design" ? 3 : 0,
      eligible_trace_count: 20, skill: query.get("scope") === "team:Design" ? {
        title: "Review handoff", text: "Review the handoff checklist.",
        evidence: {
          trace_count: 5, user_count: 3, team_count: 1, input_tokens: 60,
          examples: ["first", "second"].map(id => ({
            trace_ref: id, trace_id: id, instruction: "Start by checking the review notes.", input_tokens: 12,
          })),
        },
        token_estimate: { tokens_per_30_days: 250, skill_tokens: 10, method: "" },
      } : null,
    });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=opportunities&skill_date=" + date,
  });
  expect(await screen.findByText(/Organization-wide · 0 clusters/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Skill audience: Everyone" }));
  await user.type(screen.getByRole("textbox", { name: "Find a user or team" }), "design");
  await user.click(await screen.findByRole("button", { name: "Design" }));
  expect(await screen.findByText("For Design · 3 clusters across 20 traces")).toBeVisible();
  expect(screen.getByRole("button", { name: "Skill audience: Design" })).toBeVisible();
  expect(screen.getByText("Repeated in 5 traces from 3 people.")).toBeVisible();
  expect(screen.getByText("Start by checking the review notes.")).toBeVisible();
  await user.click(screen.getByText("Also seen in 1 other trace"));
  expect(screen.getByRole("button", { name: "Trace second" })).toBeVisible();
  fireEvent.change(screen.getByLabelText("Skill date (UTC)"), { target: { value: new Date().toISOString().slice(0, 10) } });
  expect(await screen.findByText("Model rate limit reached. Lens will retry automatically.")).toBeVisible();
  expect(requests).not.toContain("/lens/company/dashboard");
});

it("opens the new daily skill after midnight and keeps a selected past day", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const midnight = new Date();
    midnight.setUTCHours(24, 0, 0, 0);
    const before = new Date(midnight.getTime() - 30_000);
    vi.setSystemTime(before);
    renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, {
      searchParams: "?demo=true&experience=company&tab=opportunities",
    });
    const date = await screen.findByLabelText("Skill date (UTC)");
    const previous = before.toISOString().slice(0, 10);
    expect(date).toHaveValue(previous);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(date).toHaveValue(midnight.toISOString().slice(0, 10));
    fireEvent.change(date, { target: { value: previous } });
    vi.setSystemTime(midnight.getTime() + 86_400_000);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(date).toHaveValue(previous);
  } finally {
    vi.useRealTimers();
  }
});

it("opens the traces behind an insight for the same person and date range", async () => {
  setupIntersectionMocking(vi.fn);
  const user = userEvent.setup();
  const range = { start: "2024-04-03", end: "2024-04-09", scope: "user:analyst" };
  const summaries = createLensDemoData(Date.parse("2024-04-06")).runs.slice(0, 2).map(({ trace }, index) => ({
    ...trace.summary, llm_calls: 0, tool_calls: 0, input_preview: `Captured startup failure ${index + 1}`,
  }));
  const matches: URLSearchParams[] = [];
  network.mockImplementation(async (input, init) => {
    const { path, query } = await readRequest(input, init);
    if (path === "/lens/workspace/experience") return Response.json({ mode: "company", can_manage: true, can_scope: true });
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: {
      ...defaultConfig, model: "decision", embedding_model: "embedding", efficient_model: "chat", smart_model: "chat",
    } });
    if (path === "/lens/company/models") return Response.json({ decision: ["decision"], chat: ["chat"], embedding: ["embedding"] });
    if (path === "/lens/company/dashboard") {
      const inScope = Object.entries(range).every(([key, value]) => query.get(key) === value);
      return Response.json({ totals: {}, groups: {}, savings: inScope ? 8 : 0, opportunities: inScope
        ? { failures: { dollars: 8, traces: 2, users: 1, teams: { Design: 8 } } } : {} });
    }
    if (path === "/lens/company/matches") {
      matches.push(query);
      return Response.json({ data: [], summaries: query.get("include_internal") === "true" ? summaries : [], next_cursor: null });
    }
    if (path === "/v1/traces") return Response.json({ data: summaries, next_cursor: null });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, {
    searchParams: "?tab=insights&company_scope=user%3Aanalyst&start=2024-04-03&end=2024-04-09&q=unrelated&agent=unrelated&status=ok&internal=false",
  });
  await user.click(await screen.findByText("Review billed failures"));
  expect(screen.getByText("1 user · 2 traces")).toBeVisible();
  expect(screen.getByText("Design · $8")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "View supporting traces" }));
  const clear = await screen.findByRole("button", { name: /Review billed failures · Clear filter/ });
  expect(await screen.findByText("Captured startup failure 1")).toBeVisible();
  expect(screen.getByText("Captured startup failure 2")).toBeVisible();
  const toggle = screen.getByRole("switch", { name: "Internal traces" });
  expect(toggle).toBeChecked();
  await user.click(toggle);
  await waitFor(() => expect(matches.map(query => Object.fromEntries(query))).toContainEqual({
    ...range, match: "opportunity:failures", summaries: "true", include_internal: "false",
  }));
  await waitFor(() => expect(screen.queryByText("Captured startup failure 1")).not.toBeInTheDocument());
  await user.click(toggle);
  expect(await screen.findByText("Captured startup failure 1")).toBeVisible();
  await user.click(clear);
  expect(screen.getByRole("switch", { name: "Internal traces" })).not.toBeChecked();
});

it("opens traces from the model breakdown while scoped totals are still preparing", async () => {
  setupIntersectionMocking(vi.fn);
  const user = userEvent.setup();
  const matches: URLSearchParams[] = [];
  network.mockImplementation(async (input, init) => {
    const { path, query } = await readRequest(input, init);
    if (path === "/lens/workspace/experience")
      return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/models") return Response.json({ decision: ["decision"], chat: ["chat"], embedding: ["embedding"] });
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: {
      ...defaultConfig, model: "decision", embedding_model: "embedding", efficient_model: "chat", smart_model: "chat",
    } });
    if (path === "/lens/company/dashboard") return Response.json({ exact: { ready: false }, totals: null });
    if (path === "/lens/company/breakdown") return Response.json({ sample_size: 2000, rows: [
      { kind: "model", name: "example-model", responses: 2000, priced: 1500, spend: 75, traces: 0 },
    ] });
    if (path === "/lens/company/matches") {
      matches.push(query);
      return Response.json({ data: [], summaries: [], next_cursor: null });
    }
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, {
    searchParams: "?company_scope=team%3Aengineering",
  });
  await user.click(await screen.findByRole("button", { name: "example-model" }));
  await waitFor(() => expect(matches.some(query =>
    query.get("match") === "model:example-model" && query.get("scope") === "team:engineering",
  )).toBe(true));
});

it("updates an open overview from a model sample to complete gateway billing while sessions are preparing", async () => {
  setupIntersectionMocking(vi.fn);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let prepared = false;
    network.mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === "/lens/workspace/experience")
        return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
      if (path === "/lens/company/models")
        return Response.json({ decision: ["decision"], chat: ["chat"], embedding: ["embedding"] });
      if (path === "/lens/company/config") return Response.json({ revision: 1, config: {
        ...defaultConfig, model: "decision", embedding_model: "embedding", efficient_model: "chat", smart_model: "chat",
      } });
      if (path === "/lens/company/dashboard") return Response.json({ exact: { ready: false }, totals: null });
      if (path === "/lens/company/breakdown") return Response.json({
        ...(prepared ? { billing: { responses: 3200, priced: 0, tokens: 16000, spend: 0 } } : { sample_size: 2000 }),
        rows: [{ kind: "model", name: "example", responses: prepared ? 3200 : 2000, priced: 0, spend: 0 }],
      });
      return defaultResponse(path, true);
    });
    renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />);
    expect(await screen.findByText("Sample of gateway usage")).toBeVisible();
    prepared = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(await screen.findByText("3,200 gateway responses · 16K tokens")).toBeVisible();
    expect(screen.queryByText("Sample of gateway usage")).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the breakdown usable during backfill and shows exact totals when ready", async () => {
  setupIntersectionMocking(vi.fn);
  const user = userEvent.setup();
  let rolled = false;
  const totals = { ...emptyMetrics(), sessions: 12, calls: 120, priced: 120, spend: 1200 };
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens/workspace/experience")
      return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/models") return Response.json({ decision: ["decision"], chat: ["chat"], embedding: ["embedding"] });
    if (path === "/lens/company/config") return Response.json({ revision: 1, analysis_pause: {
      reason: "rate_limited", retry_at: new Date(Date.now() + 60_000).toISOString(),
    }, config: {
      ...defaultConfig, model: "decision", embedding_model: "embedding", efficient_model: "chat", smart_model: "chat",
    } });
    if (path === "/lens/company/breakdown") return Response.json({ rows:
      ["Prepare a handoff", "Debugging", "Testing", "Documentation", "Review", "Planning", "Research"]
        .map((name) => ({ kind: "work", name, traces: 5, responses: 0, priced: 0, spend: 0 })),
    });
    if (path === "/lens/company/dashboard") return Response.json(rolled ? {
      exact: { ready: true }, totals, groups: { work: { "Prepare a handoff": totals } },
      top_sessions: [], user_teams: {}, work_top_models: {}, opportunities: {}, signals: {}, updated: 0, savings: 0, metadata_savings: 0,
    } : { exact: { ready: false, progress: { processed: 3, total: 7 } } });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />);
  expect(await screen.findByText("Preparing usage totals. 3 of 7 days processed.")).toBeVisible();
  expect(screen.getByText("Analysis paused at the model rate limit")).toBeVisible();
  expect(await screen.findByRole("button", { name: "Prepare a handoff" })).toBeVisible();
  expect(screen.getByText("35 classified traces")).toBeVisible();
  expect(screen.queryByRole("columnheader", { name: "Classified traces" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Research" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "View all 7 work types" }));
  expect(await screen.findByRole("button", { name: "Research" })).toBeVisible();
  expect(screen.getByRole("columnheader", { name: "Classified traces" })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Overview" }));
  expect(screen.queryByText("Recorded spend")).toBeNull();
  rolled = true;
  expect(await screen.findByText("Recorded spend", {}, { timeout: 8000 })).toBeVisible();
  expect(screen.queryByText("Preparing usage totals. 3 of 7 days processed.")).toBeNull();
}, 12000);

it.each([
  ["Overview", "", "true", true],
  ["Work", "?tab=work", "true", true],
  ["Insights", "?tab=insights", "true", true],
  ["Traces", "?tab=traces", "false", true],
  ["Traces before model setup", "?tab=traces", "false", false],
] as const)("lets an admin pick a scope on %s without waiting for usage totals", async (_tab, searchParams, gateway, configured) => {
  setupIntersectionMocking(vi.fn);
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  const lookups: string[] = [];
  network.mockImplementation(async (input, init) => {
    const { path, query } = await readRequest(input, init);
    if (path === "/lens/workspace/experience")
      return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/models") return Response.json({ decision: ["decision"], chat: ["chat"], embedding: ["embedding"] });
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: configured ? {
      ...defaultConfig, model: "decision", embedding_model: "embedding", efficient_model: "chat", smart_model: "chat",
    } : defaultConfig });
    if (path === "/lens/company/dashboard") return Response.json({ exact: { ready: false }, totals: null });
    if (path === "/lens/admin/company/directory") {
      lookups.push(query.get("gateway") + ":" + query.get("search"));
      return Response.json(query.get("search") === "analyst" ? [
        { value: "user:analyst", label: "analyst", caption: "finance" },
      ] : [{ value: "team:engineering", label: "engineering", caption: "" }]);
    }
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, { searchParams, onUrlUpdate });
  await user.click(await screen.findByRole("button", { name: "Filter users: All users" }));
  expect(await screen.findByRole("button", { name: "engineering" })).toBeVisible();
  await user.type(screen.getByRole("textbox", { name: "Find a user or team" }), "analyst");
  await user.click(await screen.findByRole("button", { name: /^analyst/ }));
  expect(await screen.findByRole("button", { name: "Filter users: analyst" })).toBeVisible();
  expect(onUrlUpdate.mock.lastCall?.[0].searchParams.get("company_scope")).toBe("user:analyst");
  expect(lookups).toEqual([gateway + ":", gateway + ":analyst"]);
});

it("can select a team from the loaded Overview when the directory is unavailable", async () => {
  setupIntersectionMocking(vi.fn);
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  const totals = { ...emptyMetrics(), sessions: 1, calls: 1 };
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens/workspace/experience")
      return Response.json({ mode: "company", revision: 1, can_manage: true, can_scope: true });
    if (path === "/lens/company/config") return Response.json({ revision: 1, config: {
      ...defaultConfig, model: "decision", embedding_model: "embedding", efficient_model: "chat", smart_model: "chat",
    } });
    if (path === "/lens/company/models") return Response.json({ decision: ["decision"], chat: ["chat"], embedding: ["embedding"] });
    if (path === "/lens/company/dashboard") return Response.json({
      totals, groups: { teams: { Design: totals } }, top_sessions: [], user_teams: {},
      work_top_models: {}, opportunities: {}, signals: {}, updated: 0, savings: 0, metadata_savings: 0,
    });
    if (path === "/lens/admin/company/directory") return new Response(null, { status: 503 });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, { onUrlUpdate });
  await screen.findByText("Recorded spend");
  await user.click(screen.getByRole("button", { name: "Filter users: All users" }));
  const teams = await screen.findByRole("region", { name: "Teams" });
  await user.click(within(teams).getByRole("button", { name: "Design" }));
  await expectUrl(onUrlUpdate, params => expect(params.get("company_scope")).toBe("team:Design"));
});

it("opens traces before setup and unlocks analytics immediately after saving all four roles", async () => {
  setupIntersectionMocking(vi.fn);
  const user = userEvent.setup();
  const onUrlUpdate = vi.fn();
  renderWithProviders(
    <LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />,
    {
      searchParams: "?demo=true&experience=company&demo_models=off",
      onUrlUpdate,
    },
  );
  expect(await screen.findByRole("heading", { name: "Set up your models" })).toBeVisible();
  const nav = within(screen.getByRole("tablist", { name: "Lens" }));
  expect(nav.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Overview", "Traces", "Work", "Insights", "Potential Skills", "Signals", "Settings"]);
  for (const name of ["Work", "Insights", "Potential Skills", "Signals"]) {
    const locked = nav.getByRole("tab", { name });
    expect(locked).toHaveAttribute("aria-disabled", "true");
    expect(locked).toHaveAccessibleDescription("Set up your models to start using Lens");
  }
  await user.click(nav.getByRole("tab", { name: "Work" }));
  expect(nav.getByRole("tab", { name: "Overview", selected: true })).toBeVisible();
  await user.click(nav.getByRole("tab", { name: "Traces" }));
  expect(await screen.findByRole("heading", { name: "Traces", level: 1 })).toBeVisible();
  await user.click(nav.getByRole("tab", { name: "Overview" }));
  await user.click(screen.getByRole("button", { name: "Set up models" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByRole("combobox", { name: "Decision model" })).toHaveTextContent("Demo decision");
  expect(dialog.getByRole("combobox", { name: "Embedding model" })).toHaveTextContent("Demo embedding");
  await user.click(dialog.getByRole("button", { name: "Save models" }));
  expect(await screen.findByRole("button", { name: "Explore these sessions" })).toBeVisible();
  expect(nav.getByRole("tab", { name: "Work" })).not.toHaveAttribute("aria-disabled", "true");
  await user.click(
    await screen.findByRole("button", { name: "Filter users: All users" }),
  );
  const teams = screen.getByRole("region", { name: "Teams" });
  expect(
    within(screen.getByRole("region", { name: "Users" })).getByRole("button", {
      name: /Alex Morgan/,
    }),
  ).toBeVisible();
  await user.click(within(teams).getByRole("button", { name: "Engineering" }));
  await expectUrl(onUrlUpdate, (params) =>
    expect(params.get("company_scope")).toBe("team:Engineering"),
  );
  await user.click(screen.getByRole("button", { name: /Usage date range/ }));
  const start = screen.getByLabelText("Start date") as HTMLInputElement;
  const end = screen.getByLabelText("End date") as HTMLInputElement;
  expect((Date.parse(end.value) - Date.parse(start.value)) / 86400000 + 1).toBe(
    7,
  );
  await user.click(screen.getByRole("button", { name: "Last 30 days" }));
  await expectUrl(onUrlUpdate, (params) =>
    expect(
      Date.parse(params.get("end")!) - Date.parse(params.get("start")!),
    ).toBe(29 * 86400000),
  );
  expect(network).not.toHaveBeenCalled();
});

it("previews a service deletion and submits only the selected preview", async () => {
  const user = userEvent.setup();
  const base = "/lens/admin/trace-deletions";
  const preview = { id: "preview-one", service: "example-worker", cutoff_ms: Date.now(), count: 18 };
  const selections: unknown[] = [];
  const confirmations: string[] = [];
  network.mockImplementation(async (input, init) => {
    const { path, method, body } = await readRequest(input, init);
    if (path === base) return Response.json(null);
    if (path === base + "/services") return Response.json(["example-worker"]);
    if (path === base + "/preview") {
      selections.push(body);
      return Response.json(preview);
    }
    if (method === "POST" && path === base + "/preview-one") {
      confirmations.push(path);
      return Response.json({ ...preview, status: "running" }, { status: 202 });
    }
    if (path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="fixture" userRole="Admin" readOnly={false} />, { searchParams: "?tab=traces" });
  await user.click(await screen.findByRole("button", { name: "Delete traces" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Delete traces" }));
  await user.type(dialog.getByRole("combobox", { name: "Service name" }), preview.service);
  await user.click(dialog.getByRole("button", { name: "Preview deletion" }));
  const confirm = await dialog.findByRole("button", { name: "Delete 18 traces" });
  expect(selections).toEqual([{ scope: "service", service: preview.service }]);
  expect(confirmations).toEqual([]);
  await user.click(confirm);
  expect(await dialog.findByText(/Deleting 18 traces/)).toBeVisible();
  expect(confirmations).toEqual([base + "/preview-one"]);
});

it("updates the capacity warning when a poll hits the ClickHouse memory limit and when it recovers", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const capacity = vi.fn()
    .mockResolvedValueOnce(Response.json({ detail: { code: "storage_memory_limit" } }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ status: "healthy", memory: { tracked_bytes: 30, resident_bytes: 40, merge_bytes: 0, limit_bytes: 100 } }));
  network.mockImplementation(async (input) => {
    const path = requestPath(input);
    if (path === "/lens/workspace/experience") return Response.json({
      mode: "developer", revision: 1, can_manage: true, can_scope: true,
      storage_capacity: { status: "warning", memory: { tracked_bytes: 72, resident_bytes: 86, merge_bytes: 7, limit_bytes: 100 } },
    });
    if (path === "/lens/admin/storage/capacity") return capacity();
    if (path === "/lens") return Response.json({ lenses: [], workers: [], tracing_enabled: true });
    if (path === "/v1/traces/agents") return Response.json({ agents: [] });
    return defaultResponse(path, true);
  });
  try {
    renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />);
    expect(await screen.findByText(/ClickHouse is using 86% of its memory budget/)).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText(/ClickHouse reached its memory limit/)).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText(/Lens can’t check ClickHouse memory/)).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(capacity).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/ClickHouse is using|ClickHouse reached its memory limit|Lens can’t check ClickHouse memory/)).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("manages gateway keys and deletes only a confirmed trace selection when analysis settings are unavailable", async () => {
  const user = userEvent.setup();
  const record = (name: string) => ({ id: name, name, created_at: "2026-01-01", expires_at: null });
  let keys = [record("First"), record("Second")];
  const writes: { path: string; body: unknown }[] = [];
  const endpoint = "/lens/admin/tracing/keys";
  const deletions = "/lens/admin/trace-deletions";
  network.mockImplementation(async (input, init) => {
    const { path, method, body } = await readRequest(input, init);
    if (method === "POST") writes.push({ path, body });
    if (path === "/lens/workspace/experience") return Response.json({ mode: "company", can_manage: true, can_scope: true });
    if (path === "/lens/company/config") return Response.json({}, { status: 503 });
    if (path === "/lens/company/trace-sources") return Response.json([]);
    if (path === endpoint && method === "POST") {
      const created = record("Notebook");
      keys = [...keys, created];
      return Response.json({ key: "synthetic-test-value", record: created, active: true });
    }
    if (path === endpoint) return Response.json(keys);
    if (path === endpoint + "/actions/revoke") {
      keys = [record("Created elsewhere")];
      return Response.json(true);
    }
    if (path === deletions) return Response.json(null);
    if (path === deletions + "/services") return Response.json(["alpha"]);
    if (path === deletions + "/preview") return Response.json({ id: "preview-id", count: 4, cutoff_ms: Date.now() });
    if (path === deletions + "/preview-id") return Response.json({ id: "preview-id", status: "completed", count: 4 });
    return defaultResponse(path, true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false} />, { searchParams: "?tab=settings" });
  expect(await screen.findByText("Second")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "New tracing key" }));
  fireEvent.change(screen.getByLabelText("Key name"), { target: { value: "Notebook" } });
  await user.click(screen.getByRole("button", { name: "Create tracing key" }));
  await user.click(await screen.findByRole("button", { name: "Done" }));
  expect(await screen.findByRole("region", { name: "Notebook" })).toBeVisible();
  expect(writes).toContainEqual({ path: endpoint, body: { name: "Notebook" } });
  await user.click(screen.getByRole("button", { name: "Revoke all keys" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(writes.map((write) => write.path)).not.toContain(endpoint + "/actions/revoke");
  await user.click(screen.getByRole("button", { name: "Revoke all keys" }));
  expect(screen.getByRole("heading", { name: "Revoke all 3 tracing keys?" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Confirm revoke" }));
  expect(await screen.findByText("Created elsewhere")).toBeVisible();
  expect(writes.find((write) => write.path.endsWith("/actions/revoke"))?.body).toEqual({ ids: expect.arrayContaining(["First", "Second", "Notebook"]) });
  await user.click(screen.getByRole("button", { name: "Delete traces" }));
  await user.click(screen.getByRole("radio", { name: "All services" }));
  await user.click(screen.getByRole("button", { name: "Preview deletion" }));
  expect(await screen.findByRole("button", { name: "Delete 4 traces" })).toBeVisible();
  await user.click(screen.getByText("Close", { selector: "button" }));
  expect(writes.map((write) => write.path)).not.toContain(deletions + "/preview-id");
  await user.click(screen.getByRole("button", { name: "Delete traces" }));
  await user.click(screen.getByRole("button", { name: "Preview deletion" }));
  await user.click(await screen.findByRole("button", { name: "Delete 4 traces" }));
  expect(await screen.findByText(/Last deletion completed/)).toBeVisible();
  expect(writes).toContainEqual({ path: deletions + "/preview", body: { scope: "all" } });
});

it.each([["viewer",true],["member",false]] as const)("opens trace sources with %s permissions", async (_role, canScope) => {
  const user = userEvent.setup();
  let keysRead = false;
  const onUrlUpdate = vi.fn();
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    if (path === "/lens/workspace/experience") return Response.json({ mode:"company", can_manage:false, can_scope:canScope });
    if (path === "/lens/company/config") return Response.json({ config: defaultConfig });
    if (path === "/lens/company/trace-sources") return Response.json([{name:"Support agent",runs:2}]);
    if (path === "/lens/admin/tracing/keys") { keysRead = true; return Response.json([]); }
    return defaultResponse(path,true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole={canScope ? "proxy_admin_viewer" : "internal_user"} readOnly />, { searchParams:"?tab=settings", onUrlUpdate });
  const source = await screen.findByRole("button", { name: /Support agent/ });
  expect(keysRead).toEqual(canScope);
  expect(screen.queryByRole("button", { name:"New tracing key" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name:"Delete traces" })).not.toBeInTheDocument();
  await user.click(source);
  await expectUrl(onUrlUpdate, (params) => expect(params.get("match")).toBe("source:Support agent"));
  expect(await screen.findByRole("heading", { name:"Traces", level:1 })).toBeVisible();
});

it.each([
  ["processing", { queued: 90, recent: 30, active_minutes: 5 }, null, "Processing sessions", "About 30 min left"],
  ["all checked sessions categorized", { queued: 90, recent: 30, active_minutes: 5 }, null, "Processing sessions", "About 30 min left"],
  ["no measured pace", { queued: 90, recent: 0, active_minutes: 0 }, null, "Sessions queued for analysis", "ETA pending"],
  ["model retry", { queued: 90, recent: 30, active_minutes: 5 }, "rate_limited", "Analysis paused at the model rate limit", "Retry at"],
  ["history excluded", { queued: 0, recent: 0, active_minutes: 0 }, null, "Historical sessions excluded", "Review history settings"],
] as const)("shows %s before the exact dashboard is ready", async (_case, counters, reason, title, detail) => {
  const deferred = Promise.withResolvers<Response>();
  const now = Date.now();
  const allCategorized = _case === "all checked sessions categorized";
  network.mockImplementation(async (input, init) => {
    const { path } = await readRequest(input, init);
    if (path === "/lens/workspace/experience") return Response.json({ mode: "company", can_manage:true, can_scope:true });
    if (path === "/lens/company/config") return Response.json({ config:{ ...defaultConfig, model:"Judge", embedding_model:"Vector", efficient_model:"Small", smart_model:"Large" }, analysis_pause:reason && {reason, retry_at:new Date(now + 600_000).toISOString()} });
    if (path === "/lens/company/models") return Response.json({decision:["Judge"], embedding:["Vector"], chat:["Small","Large"]});
    if (path === "/lens/company/analysis-progress") return Response.json({ ...counters, last_completed:Math.floor(now/1000), categorized:allCategorized ? 10 : 7,no_content:allCategorized ? 0 : 3,excluded:allCategorized ? 0 : 20,waiting_idle:0 });
    if (path === "/lens/company/dashboard") return deferred.promise;
    return defaultResponse(path,true);
  });
  renderWithProviders(<LensWorkspace accessToken="test" userRole="Admin" readOnly={false}/>);
  const progress = within(await screen.findByRole("region", { name:"Analysis progress" }));
  expect(await progress.findByText(title)).toBeVisible();
  expect(await progress.findByText(detail,{exact:false})).toBeVisible();
  if (counters.queued) {
    expect(progress.getByText("10 of 100 checked")).toBeVisible();
    expect(screen.queryByText(/7 categorized/)).not.toBeInTheDocument();
    if (allCategorized) {
      expect(progress.queryByRole("button", { name: "Analysis details" })).toBeNull();
      expect(progress.queryByText(/10 categorized/)).toBeNull();
    } else {
      await userEvent.setup().click(progress.getByRole("button", { name: "Analysis details" }));
      expect(await screen.findByText(/7 categorized · 3 without captured content/)).toBeVisible();
      await userEvent.setup().keyboard("{Escape}");
    }
  }
  if (reason || counters.recent === 0) expect(progress.queryByText(/min left/)).not.toBeInTheDocument();
  if (!counters.queued) {
    await userEvent.setup().click(progress.getByRole("button", { name: "Review history settings" }));
    const dialog = within(screen.getByRole("dialog", { name: "Workspace experience" }));
    expect(dialog.getByRole("checkbox", { name: "Analyze historical traces too" })).not.toBeChecked();
    await userEvent.setup().click(dialog.getByRole("button", { name: "Cancel" }));
  }
  await act(async () => { deferred.resolve(Response.json({ exact:{ready:false} })); });
});
