import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders, testQueryClient } from "../../../../tests/test-utils";
import { renderWithLens, stubGateway, type GatewayRequest } from "../../../../tests/lens-test-utils";
import { LensServicesProvider } from "../data/LensServices";
import { createLensDemo } from "../data/demo/createLensDemo";
import type { Dataset, DatasetSummary } from "../datasets/types";
import { LensHostProvider } from "../../../host/LensHost";
import { EvalsView } from "./EvalsView";
import { RunsTab } from "./runs/RunsTab";
import { diff, evalRun, httpAgentIo, runCase, step, summary, trial } from "./runs/testRuns";
import type { EvalDefinition, EvalRun, RunCase } from "./runs/types";

vi.mock("../../../lib/http/requests", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/http/requests")>()),
  proxyBaseUrl: "",
  getProxyBaseUrl: () => "",
}));

const dataset: Dataset = {
  id: "ds-1",
  name: "Refund agent regressions",
  agent_name: "refund-agent",
  team_id: "",
  created_at: "2026-10-01T10:00:00Z",
  revision: 2,
  created_by: "admin",
  cases: [],
};

const datasetSummary: DatasetSummary = {
  id: dataset.id,
  name: dataset.name,
  agent_name: dataset.agent_name,
  revision: dataset.revision,
  case_count: 0,
  updated_at: "2026-10-02T10:00:00Z",
};

const definition: EvalDefinition = {
  name: "agent-regressions",
  spec: {
    agent: "refund-agent",
    dataset_id: dataset.id,
    revision: null,
    scorers: [
      { kind: "task_completed" },
      { kind: "called_before", first: "check_refund_policy", then: "issue_refund" },
    ],
    trials: 3,
    baseline: "main",
    gate: { regressions: 0, critical: 0, pass_rate: null, cost_per_case: null, min: {} },
    timeout_per_trial_ms: 1_200_000,
  },
  updated_at: "2026-10-08T10:00:00Z",
};

const regression = diff("case-refund", {
  title: "Can I get a refund for order 42?",
  critical: true,
});

const mainRun = evalRun("run-main", {
  version: "1111111aaaa",
  summary: summary({
    passed: 4,
    baseline_run_id: null,
    baseline_version: null,
  }),
});

const redRun = evalRun("run-red", {
  branch: "drop-policy-check",
  version: "2222222bbbb",
  pr: 7,
  summary: summary({
    regressions: [regression],
    gate: {
      passed: false,
      reasons: ["1 critical case regressed against main"],
    },
  }),
});

const erroredRun = evalRun("run-error", {
  branch: "flaky-ci",
  version: "3333333cccc",
  pr: 8,
  status: "failed",
  summary: null,
  failure: "dataset revision 9 not found",
});

const failedCheck = { scorer: "called_before", passed: false };
const cases: Record<string, RunCase> = {
  "run-main": runCase(true, [
    trial(1, [step("lookup_order", 0), step("check_refund_policy", 10_000_000), step("issue_refund", 20_000_000)], {
      checks: [{ ...failedCheck, passed: true }],
    }),
  ]),
  "run-red": runCase(false, [
    trial(1, [step("lookup_order", 0), step("issue_refund", 20_000_000)], {
      checks: [failedCheck],
    }),
  ]),
};

let proxy = stubGateway();

const serve = (path: string, request: GatewayRequest) => {
  if (path === "/lens/admin/datasets") return [datasetSummary];
  if (path === `/lens/admin/datasets/${dataset.id}`) return dataset;
  if (path === "/lens/evals") return [definition];
  if (path === `/lens/evals/${definition.name}`) return definition;
  if (path === "/lens/evals/runs" && request.query.eval === definition.name) return [redRun, erroredRun, mainRun];
  const run = [mainRun, redRun, erroredRun].find((item) => path === `/lens/evals/runs/${item.id}`);
  if (run) return run;
  const listedRunId = path.match(/^\/lens\/evals\/runs\/([^/]+)\/cases$/)?.[1];
  if (listedRunId)
    return cases[listedRunId]
      ? [
          { ...cases[listedRunId], case_id: regression.case_id, title: regression.title },
          { case_id: "unchanged-pass", title: "Keeps existing files", critical: false, passed: true },
        ]
      : [];
  if (path === "/lens/github/status") return { configured: false, app_slug: null, connection: null };
  const runId = path.match(/^\/lens\/evals\/runs\/([^/]+)\/cases\/case-refund$/)?.[1];
  if (runId && cases[runId]) return cases[runId];
  throw new Error(`unexpected GET ${path} ${JSON.stringify(request.query)}`);
};

beforeEach(() => {
  testQueryClient.clear();
  proxy = stubGateway();
  proxy.get.mockImplementation(serve);
});

async function expectCaseResult() {
  const result = await screen.findByRole("region", { name: "Case result" });
  expect(result).toHaveTextContent(regression.title);
  expect(await within(result).findByText("Trace unavailable")).toBeInTheDocument();
  expect(within(result).getByRole("list", { name: "Checks" })).toHaveTextContent("Failedcalled_before");
  expect(screen.queryByRole("region", { name: "Case comparison" })).not.toBeInTheDocument();
}

const evalPage = `?tab=evals&eval=${definition.name}`;

describe("Evals", () => {
  it("imports a chosen POST operation and only submits its reviewed URL and fields when tested", async () => {
    const user = userEvent.setup();
    const media = (field: string) => ({ content: { "application/json": { schema: {
      type: "object", properties: { [field]: { type: "string" } },
    } } } });
    const post = { summary: "Support staging", requestBody: media("question"), responses: { 200: media("reply") } };
    const file = new File([JSON.stringify({ openapi: "3.0.3", info: { title: "Agents", version: "1" },
      servers: [{ url: "https://agent.example.com" }], paths: { "/summarize": { post }, "/support": { post } },
    })], "agents.json", { type: "application/json" });
    const url = "https://staging.example.com/support";
    proxy.get.mockImplementation((path, request) => path === "/lens/agent-endpoints"
      ? { endpoints: [], datasets: [], supports_sample_config: true } : serve(path, request));
    proxy.post.mockReturnValue({ id: "support", url, name: "Support staging", sample_input: "Hello", sample_output: "Welcome" });
    renderWithLens(<LensHostProvider host={{ agentRegistration: true }}><EvalsView /></LensHostProvider>);
    await user.click(screen.getByRole("button", { name: "Register agent endpoint" }));
    const dialog = within(screen.getByRole("dialog"));
    await user.click(await dialog.findByText("Import OpenAPI or Swagger file"));
    await user.upload(dialog.getByLabelText("API specification (JSON or YAML)"), file);
    await user.selectOptions(await dialog.findByRole("combobox", { name: "POST operation" }), "/support");
    const address = dialog.getByRole("textbox", { name: "Agent endpoint URL" });
    expect(address).toHaveValue("https://agent.example.com/support");
    expect(dialog.getByRole("combobox", { name: "Input field in request" })).toHaveValue("/question");
    fireEvent.change(address, { target: { value: url } });
    expect(proxy.post).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Test and register" }));
    expect(await dialog.findByText("Welcome")).toBeVisible();
    expect(proxy.post).toHaveBeenCalledExactlyOnceWith("/lens/agent-endpoints", expect.objectContaining({ body: {
      url, name: "Support staging", mapping: { input_pointer: "/question", output_pointer: "/reply", include_request_id: false },
    } }));
  });

  it("requires a reply field when an imported reply may be a string or an object", async () => {
    const user = userEvent.setup();
    const field = { type: "string" };
    const json = (schema: object) => ({ content: { "application/json": { schema } } });
    const post = {
      requestBody: json({ type: "object", properties: { input: field } }),
      responses: { 200: json({ oneOf: [field, { type: "object", properties: { answer: field, summary: field } }] }) },
    };
    const file = new File([JSON.stringify({ openapi: "3.1.0", info: { title: "Agent", version: "1" },
      servers: [{ url: "https://agent.example.com" }], paths: { "/invoke": { post } },
    })], "agent.json", { type: "application/json" });
    proxy.get.mockImplementation((path, request) => path === "/lens/agent-endpoints"
      ? { endpoints: [], datasets: [], supports_sample_config: true } : serve(path, request));
    renderWithLens(<LensHostProvider host={{ agentRegistration: true }}><EvalsView /></LensHostProvider>);
    await user.click(screen.getByRole("button", { name: "Register agent endpoint" }));
    const dialog = within(screen.getByRole("dialog"));
    await user.click(await dialog.findByText("Import OpenAPI or Swagger file"));
    await user.upload(dialog.getByLabelText("API specification (JSON or YAML)"), file);
    expect(await dialog.findByText(/Choose the question and reply fields/)).toBeVisible();
    const submit = dialog.getByRole("button", { name: "Test and register" });
    expect(submit).toBeDisabled();
    fireEvent.change(dialog.getByRole("combobox", { name: "Output field in response" }), { target: { value: "/answer" } });
    expect(submit).toBeEnabled();
  });

  it("saves an endpoint name and optional JSON field mappings after a successful sample", async () => {
    const user = userEvent.setup();
    const url = "https://support.example.com/invoke";
    const mapping = { input_pointer: "/ticket/question", output_pointer: "/reply/text" };
    proxy.get.mockImplementation((path, request) => path === "/lens/agent-endpoints"
      ? { endpoints: [], datasets: [], suggested_url: url, supports_sample_config: true } : serve(path, request));
    proxy.post.mockReturnValue({ id: "staging", url, name: "Support staging", mapping,
      sample_input: "Where is my refund?", sample_output: "Your refund was issued." });
    renderWithLens(<LensHostProvider host={{ agentRegistration: true }}><EvalsView /></LensHostProvider>, { searchParams: "?tab=evals" });
    await user.click(screen.getByRole("button", { name: "Register agent endpoint" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(await dialog.findByRole("textbox", { name: /Endpoint name/ }), { target: { value: "Support staging" } });
    await user.click(dialog.getByText("Advanced configuration"));
    fireEvent.change(dialog.getByRole("textbox", { name: "Input field in request" }), { target: { value: mapping.input_pointer } });
    fireEvent.change(dialog.getByRole("textbox", { name: "Output field in response" }), { target: { value: mapping.output_pointer } });
    await user.click(dialog.getByRole("checkbox", { name: /Include request_id/ }));
    fireEvent.change(dialog.getByLabelText(/Sample input/), { target: { value: "Where is my refund?" } });
    await user.click(dialog.getByRole("button", { name: "Test and register" }));
    expect(await dialog.findByText("Your refund was issued.")).toBeVisible();
    expect(proxy.post).toHaveBeenCalledExactlyOnceWith("/lens/agent-endpoints", expect.objectContaining({
      body: { url, name: "Support staging", sample_input: "Where is my refund?", mapping: { ...mapping, include_request_id: false } },
    }));
    await user.click(dialog.getByRole("button", { name: "New eval" }));
    expect(dialog.getByRole("combobox", { name: "Agent" })).toHaveDisplayValue("Support staging");
  });

  it("prefills only the exact registered endpoint path", async () => {
    const user = userEvent.setup();
    const url = "https://support.example.com/invoke";
    const endpoints = [
      { id: "one", name: "No slash", url },
      { id: "two", name: "With slash", url: url + "/" },
    ];
    proxy.get.mockImplementation((path, request) => path === "/lens/agent-endpoints"
      ? { endpoints, suggested_url: url, datasets: [] } : serve(path, request));
    renderWithLens(<LensHostProvider host={{ agentRegistration: true }}><EvalsView /></LensHostProvider>, { searchParams: "?tab=evals" });
    await user.click(screen.getByRole("button", { name: "Register agent endpoint" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(await dialog.findByLabelText(/Endpoint name/)).toHaveValue("No slash");
    fireEvent.change(dialog.getByLabelText("Agent endpoint URL"), { target: { value: url + "/" } });
    expect(dialog.getByLabelText(/Endpoint name/)).toHaveValue("With slash");
  });

  it("registers an endpoint in Evals and runs the selected dataset against it", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    const url = "https://support.example.com/invoke";
    const agent = { id: "support", name: "Support", url, sample_input: "Has my refund cleared?", sample_output: "Your refund was issued." };
    const first = { id: "other", name: "Other questions", revision: 1, cases: 2 };
    const tickets = { id: dataset.id, name: dataset.name, revision: 4, cases: 6 };
    proxy.get.mockImplementation((path, request) => path === "/lens/agent-endpoints"
      ? { endpoints: [{ ...agent, id: "earlier", name: "Earlier build" }], datasets: [first, tickets] } : serve(path, request));
    proxy.post.mockImplementation((path) => {
      if (path === "/lens/agent-endpoints") return agent;
      if (path === "/lens/agent-endpoints/support/test-runs") return { agent: definition.spec.agent, eval: definition.name, run_id: redRun.id };
      throw new Error("Unexpected endpoint");
    });
    renderWithLens(<LensHostProvider host={{ agentRegistration: true }}><EvalsView /></LensHostProvider>, { searchParams: "?tab=evals", onUrlUpdate });
    await user.click(screen.getByRole("button", { name: "Register agent endpoint" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(await dialog.findByRole("textbox", { name: "Agent endpoint URL" }), { target: { value: url } });
    await user.click(dialog.getByRole("button", { name: "Test and register" }));
    expect(await dialog.findByText(agent.sample_output)).toBeVisible();
    expect(proxy.post).toHaveBeenCalledExactlyOnceWith("/lens/agent-endpoints", expect.objectContaining({ body: { url } }));
    await user.click(dialog.getByRole("button", { name: "New eval" }));
    await user.selectOptions(dialog.getByRole("combobox", { name: "Dataset" }), tickets.id);
    expect(dialog.getByRole("combobox", { name: "Agent" })).toHaveValue(agent.id);
    await user.click(dialog.getByRole("button", { name: "Run eval" }));
    await waitFor(() => expect(onUrlUpdate.mock.lastCall?.[0].searchParams.get("eval_run")).toBe(redRun.id));
    expect(proxy.post).toHaveBeenCalledWith("/lens/agent-endpoints/support/test-runs", expect.objectContaining({
      body: { dataset_id: tickets.id, revision: tickets.revision },
    }));
  });

  it("opens New eval for a returning user and requires a registered endpoint before running", async () => {
    const user = userEvent.setup();
    proxy.get.mockImplementation((path, request) => path === "/lens/agent-endpoints"
      ? { endpoints: [], datasets: [{ id: dataset.id, name: dataset.name, revision: 2, cases: 3 }] } : serve(path, request));
    renderWithLens(<LensHostProvider host={{ agentRegistration: true }}><EvalsView /></LensHostProvider>, { searchParams: "?tab=evals" });
    await user.click(screen.getByRole("button", { name: "New eval" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(await dialog.findByRole("combobox", { name: "Dataset" })).toHaveValue(dataset.id);
    expect(dialog.getByRole("button", { name: "Run eval" })).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "Register agent endpoint" }));
    expect(await dialog.findByRole("textbox", { name: "Agent endpoint URL" })).toBeVisible();
  });

  it("should list evals and all cases, then open a case result", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    const first = renderWithLens(<EvalsView />, { searchParams: "?tab=evals", onUrlUpdate });

    const row = await screen.findByRole("row", { name: definition.name });
    expect(row).toHaveTextContent("Refund agent regressions@2");
    expect(row).toHaveTextContent("Code");

    await user.click(row);
    await user.click(await screen.findByRole("row", { name: "drop-policy-check@2222222" }));
    const caseList = await screen.findByRole("navigation", { name: "Test cases" });
    expect(within(caseList).getByRole("button", { name: /Keeps existing files/ })).toHaveTextContent("Passed");
    expect(screen.getByLabelText("Case totals")).toHaveTextContent("3 passed1 failed4 cases");
    await user.click(within(caseList).getByRole("button", { name: /Can I get a refund/ }));
    await expectCaseResult();
    const url = onUrlUpdate.mock.lastCall?.[0].queryString as string;
    expect(Object.fromEntries(new URLSearchParams(url))).toMatchObject({
      tab: "evals",
      eval: definition.name,
      eval_run: redRun.id,
      eval_case: regression.case_id,
    });
    first.unmount();
    testQueryClient.clear();

    renderWithLens(<EvalsView />, { searchParams: url });
    await expectCaseResult();
  });

  it("should open a case from a PR comment link without listing runs", async () => {
    renderWithLens(<EvalsView />, {
      searchParams: `${evalPage}&eval_run=${redRun.id}&eval_case=${regression.case_id}`,
    });

    await expectCaseResult();
    expect(proxy.get).not.toHaveBeenCalledWith("/lens/evals/runs", expect.anything());
  });

  it("should show why an errored run failed", async () => {
    const user = userEvent.setup();
    renderWithLens(<EvalsView />, { searchParams: evalPage });

    const row = await screen.findByRole("row", { name: "flaky-ci@3333333" });
    expect(within(row).getByText("Error")).toBeInTheDocument();

    await user.click(row);
    expect(await screen.findByRole("alert")).toHaveTextContent("dataset revision 9 not found");
    expect(screen.queryByText(/scoring/)).not.toBeInTheDocument();
  });

  it("should show a missing case honestly and return to all cases", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    renderWithLens(<EvalsView />, {
      searchParams: `${evalPage}&eval_run=${redRun.id}&eval_case=case-gone`,
      onUrlUpdate,
    });

    const missing = await screen.findByRole("alert", { name: "Case unavailable" });
    expect(missing).toHaveTextContent("Case case-gone was not found in this run");

    await user.click(within(missing).getByRole("button", { name: "All cases" }));
    expect(await screen.findByRole("button", { name: /Keeps existing files/ })).toBeInTheDocument();
    expect(new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString).has("eval_case")).toBe(false);
  });

  it("creates an eval from the form, stores it in Lens, and opens it", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    const created: EvalDefinition = { ...definition, name: "refund-order" };
    proxy.get.mockImplementation((path: string, request: GatewayRequest) =>
      path === "/lens/evals/refund-order" ? created : serve(path, request),
    );
    proxy.put.mockResolvedValue(created);
    renderWithLens(<EvalsView />, { searchParams: "?tab=evals", onUrlUpdate });

    await user.click(await screen.findByRole("button", { name: "New eval" }));
    const form = screen.getByRole("form", { name: "New eval" });
    act(() =>
      fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), { target: { value: "refund-order" } }),
    );
    await user.click(within(form).getByRole("combobox", { name: "Dataset" }));
    await user.click(await screen.findByRole("option", { name: "Refund agent regressions@2" }));
    expect(within(form).getByRole("textbox", { name: "Agent" })).toHaveValue("refund-agent");
    await user.click(within(form).getByRole("checkbox", { name: "Tool order" }));
    act(() =>
      fireEvent.change(within(form).getByRole("textbox", { name: "First tool" }), {
        target: { value: "check_refund_policy" },
      }),
    );
    act(() =>
      fireEvent.change(within(form).getByRole("textbox", { name: "Then tool" }), { target: { value: "issue_refund" } }),
    );
    await user.click(within(form).getByRole("button", { name: "Create eval" }));

    await waitFor(() => expect(proxy.put).toHaveBeenCalledOnce());
    expect(proxy.put.mock.lastCall?.[0]).toBe("/lens/evals/refund-order");
    expect(proxy.put.mock.lastCall?.[1].body).toEqual({
      agent: "refund-agent",
      dataset_id: dataset.id,
      scorers: [
        { kind: "task_completed" },
        { kind: "called_before", first: "check_refund_policy", then: "issue_refund" },
      ],
      trials: 3,
      baseline: "main",
      gate: { regressions: 0, critical: 0, pass_rate: null, cost_per_case: null, min: {} },
    });
    expect(await screen.findByRole("heading", { name: "refund-order" })).toBeInTheDocument();
    expect(new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString).get("eval")).toBe("refund-order");
  });

  it("registers an HTTP API with contract 2 and shows its local runner setup after saving", async () => {
    const user = userEvent.setup();
    const created: EvalDefinition = {
      ...definition,
      name: "api-regressions",
      spec: { ...definition.spec, agent_io: { ...httpAgentIo, base_url: "https://staging.example.com", submit: { ...httpAgentIo.submit, path: "/tasks", accepted_status: 202 }, completion: {
        kind: "poll", id_pointer: "/id", path_template: "/tasks/{id}", status_pointer: "/status",
        success: ["completed"], failure: ["failed", "cancelled"], interval_ms: 1000, timeout_ms: 600000,
      } } },
    };
    proxy.get.mockImplementation((path: string, request: GatewayRequest) => {
      if (path === "/lens/evals/api-regressions") return created;
      if (path === "/lens/evals/runs" && request.query.eval === created.name) return [];
      return serve(path, request);
    });
    proxy.put.mockResolvedValue(created);
    renderWithLens(<EvalsView />, { searchParams: "?tab=evals" });
    await user.click(await screen.findByRole("button", { name: "New eval" }));
    const form = screen.getByRole("form", { name: "New eval" });
    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), { target: { value: created.name } });
    await user.click(within(form).getByRole("combobox", { name: "Dataset" }));
    await user.click(await screen.findByRole("option", { name: "Refund agent regressions@2" }));
    fireEvent.change(within(form).getByRole("combobox", { name: "Execution type" }), { target: { value: "http" } });
    fireEvent.change(within(form).getByRole("textbox", { name: "Agent base URL (optional)" }), { target: { value: "https://staging.example.com" } });
    fireEvent.change(within(form).getByRole("textbox", { name: "POST path" }), { target: { value: "/tasks" } });
    fireEvent.change(within(form).getByRole("textbox", { name: "Accepted HTTP status" }), { target: { value: "202" } });
    fireEvent.change(within(form).getByRole("combobox", { name: "Response handling" }), { target: { value: "poll" } });
    fireEvent.change(within(form).getByRole("textbox", { name: "GET polling path" }), { target: { value: "/tasks/{id}" } });
    await user.click(within(form).getByRole("button", { name: "Create eval" }));
    await waitFor(() => expect(proxy.put).toHaveBeenCalledWith("/lens/evals/api-regressions", expect.objectContaining({
      body: expect.objectContaining({ agent_io: created.spec.agent_io, scorers: [{ kind: "judge", prompt: "Does the answer satisfy the expected outcome for this case?", model: "" }] }),
    })));
    const written = vi.mocked(fetch).mock.calls.find(([input, init]) =>
      (input instanceof Request ? input.method : init?.method) === "PUT");
    expect(written).toBeDefined();
    const [input, init] = written!;
    expect(new Headers(input instanceof Request ? input.headers : init?.headers).get("X-Lens-Contract")).toBe("2");
    await user.click(screen.getByRole("button", { name: "Run from CLI" }));
    const setup = await screen.findByRole("region", { name: "HTTP API runner setup" });
    expect(within(setup).getByText("https://staging.example.com")).toBeVisible();
    expect(within(setup).getByRole("textbox", { name: "Agent origin" })).toHaveValue("");
    expect(within(setup).getByText(/uv run lens eval --name 'api-regressions'/)).toBeVisible();
    fireEvent.change(within(setup).getByRole("textbox", { name: "Agent origin" }), { target: { value: "https://agent.example.com" } });
    fireEvent.change(within(setup).getByRole("combobox", { name: "Authentication" }), { target: { value: "none" } });
    expect(within(setup).getByText(/auth = "none"/)).toBeVisible();
    expect(within(setup).getByText(/export AGENT_BASE_URL='https:\/\/agent.example.com'/)).toBeVisible();
    expect(proxy.put).toHaveBeenCalledOnce();
    expect(await screen.findByRole("dialog", { name: "Run from CLI" })).toBeVisible();
  });

  it("opens the new endpoint run once and lets the user return to run history", async () => {
    const user = userEvent.setup();
    const saved = { ...definition, spec: { ...definition.spec, agent_io: httpAgentIo } };
    const onUrlUpdate = vi.fn();
    let runs: EvalRun[] = [];
    proxy.get.mockImplementation((path, request) => {
      if (path === "/lens/evals/agent-regressions") return saved;
      if (path.endsWith("/endpoints")) return [{ id: "stable", label: "Stable" }, { id: "candidate", label: "Candidate" }];
      if (path === "/lens/evals/runs") return runs;
      return serve(path, request);
    });
    proxy.post.mockImplementation((path) => {
      if (path === "/lens/evals/agent-regressions/invoke") {
        runs = [redRun];
        return { run_id: redRun.id };
      }
      throw new Error("Unexpected endpoint");
    });
    renderWithLens(<LensHostProvider host={{ endpointEvals: true }}><EvalsView /></LensHostProvider>, { searchParams: evalPage, onUrlUpdate });
    await user.selectOptions(await screen.findByRole("combobox", { name: "Agent deployment" }), "candidate");
    await user.click(screen.getByRole("button", { name: "Invoke agent endpoint" }));
    await waitFor(() => expect(onUrlUpdate).toHaveBeenCalledWith(expect.objectContaining({
      searchParams: expect.any(URLSearchParams),
    })));
    expect(onUrlUpdate.mock.lastCall?.[0].searchParams.get("eval_run")).toBe(redRun.id);
    expect(proxy.post).toHaveBeenCalledExactlyOnceWith("/lens/evals/agent-regressions/invoke", expect.objectContaining({
      body: { deployment: "candidate" },
    }));
    await user.click(await screen.findByRole("button", { name: "All runs" }));
    expect(await screen.findByRole("row", { name: /drop-policy-check/ })).toBeInTheDocument();
    expect(onUrlUpdate.mock.lastCall?.[0].searchParams.get("eval_run")).toBeNull();
  });

  it.each([
    { enabled: true, readOnly: true },
    { enabled: false, readOnly: false },
  ])("keeps CLI available without requesting deployments when endpointEvals=$enabled and readOnly=$readOnly", async ({ enabled, readOnly }) => {
    const saved = { ...definition, spec: { ...definition.spec, agent_io: httpAgentIo } };
    proxy.get.mockImplementation((path, request) => path === "/lens/evals/agent-regressions" ? saved : serve(path, request));
    renderWithLens(<LensHostProvider host={{ endpointEvals: enabled }}><EvalsView /></LensHostProvider>, {
      searchParams: evalPage, onboarding: { readOnly },
    });
    expect(await screen.findByRole("button", { name: "Run from CLI" })).toBeEnabled();
    expect(proxy.get.mock.calls.some(([path]) => path.endsWith("/endpoints"))).toBe(false);
    expect(screen.queryByRole("button", { name: "Invoke agent endpoint" })).not.toBeInTheDocument();
  });

  it("explains when the runner has no deployment for this eval", async () => {
    const saved = { ...definition, spec: { ...definition.spec, agent_io: httpAgentIo } };
    proxy.get.mockImplementation((path, request) => {
      if (path === "/lens/evals/agent-regressions") return saved;
      if (path.endsWith("/endpoints")) return [];
      return serve(path, request);
    });
    renderWithLens(<LensHostProvider host={{ endpointEvals: true }}><EvalsView /></LensHostProvider>, { searchParams: evalPage });
    expect(await screen.findByText("No deployment is connected to this eval.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Run from CLI" })).toBeEnabled();
  });

  it("opens GitHub setup for an eval with no runs, then opens the first run once it arrives", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    let runs: EvalRun[] = [];
    proxy.get.mockImplementation((path: string, request: GatewayRequest) => {
      if (path === "/lens/evals/runs") return runs;
      if (path === "/lens/github/status") return { configured: false, app_slug: null, connection: null };
      return serve(path, request);
    });
    renderWithLens(<EvalsView />, { searchParams: evalPage, onUrlUpdate });

    const connect = await screen.findByRole("region", {
      name: "Connect agent",
    });
    expect(within(connect).getByRole("button", { name: "Connect GitHub" })).toBeEnabled();
    expect(within(connect).queryByRole("tabpanel")).not.toBeInTheDocument();
    await user.click(within(connect).getByRole("button", { name: "Connect GitHub" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Connect GitHub",
    });
    expect(await within(dialog).findByRole("heading", { name: "GitHub connection unavailable" })).toBeVisible();
    expect(within(dialog).queryByRole("textbox", { name: "GitHub repository" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");

    runs = [redRun];
    await testQueryClient.invalidateQueries();

    expect(await screen.findByRole("button", { name: /Keeps existing files/ })).toBeInTheDocument();
    expect(new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString).get("eval_run")).toBe(redRun.id);
  });

  it("cancels a running eval from the history without opening the row", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const run = evalRun("run-active", { status: "running", summary: null, received_trials: 0 });
    let current = run;
    proxy.get.mockImplementation((path) => path === "/lens/evals/runs" ? [current, mainRun] : null);
    proxy.post.mockImplementation(() => {
      current = { ...run, status: "cancelled" };
      return current;
    });
    renderWithLens(
      <RunsTab definition={definition} datasetName={dataset.name} revision={dataset.revision} onOpen={onOpen} />,
    );
    await user.click(await screen.findByRole("button", { name: "Cancel run" }));
    const backdrop = document.querySelector("[data-slot='dialog-overlay']");
    if (!backdrop) throw new Error("No cancellation dialog backdrop");
    await user.click(backdrop);
    expect(onOpen).not.toHaveBeenCalled();
    expect(proxy.post).not.toHaveBeenCalled();

    await user.click(await screen.findByRole("button", { name: "Cancel run" }));
    const dialog = screen.getByRole("dialog", { name: "Cancel this eval run?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel run" }));

    expect(await screen.findByText("Cancelled")).toBeVisible();
    expect(onOpen).not.toHaveBeenCalled();
    expect(proxy.post).toHaveBeenCalledWith(`/lens/evals/runs/${run.id}/cancel`, expect.anything());
  });

  it("serves an empty run list in sample mode without calling the proxy", async () => {
    renderWithProviders(
      <LensServicesProvider services={createLensDemo()}>
        <RunsTab definition={definition} datasetName={dataset.name} revision={dataset.revision} onOpen={vi.fn()} />
      </LensServicesProvider>,
    );

    expect(await screen.findByRole("region", { name: "Connect agent" })).toBeInTheDocument();
    expect(proxy.get).not.toHaveBeenCalled();
  });
});
