import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { renderWithProviders, testQueryClient } from "../../../../tests/test-utils";
import { PromptManagement } from "./PromptManagement";
import { ConfigWorkbench } from "./ConfigWorkbench";
import { ApiError } from "../../../lib/http/client";
import { apiClient } from "../../../lib/http/requests";

vi.mock("../../../lib/http/requests", () => ({ apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, modelProviders: vi.fn(async () => ({})) }));

afterEach(() => {
  cleanup();
  testQueryClient.clear();
  vi.resetAllMocks();
});

it("shows production adoption examples with typed variables and environment-based credentials", async () => {
  const user = userEvent.setup();
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/versions/1")) return {
      id: "prompt-id", agent: "card-delivery", version: 1, author: "editor",
      created_at: "2026-01-01T00:00:00Z", message: "Initial version",
      config: { model: "gateway-model", params: {}, prompts: { system: {
        template: "{{tier}} {{days}} {{tracked}} {{score}}",
        variables: { tier: { type: "enum", values: ["gold"] }, days: { type: "int" }, tracked: { type: "bool" }, score: { type: "float" } },
      } } },
    };
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    if (path.endsWith("/pickup")) return [];
    return { labels: { production: 1 }, versions: [{ version: 1, author: "editor", message: "Initial version", created_at: "2026-01-01T00:00:00Z" }] };
  });
  renderWithProviders(<ConfigWorkbench name="card-delivery" team="payments-team" accessToken="" readOnly={false} onBack={() => {}} />);
  await user.click(await screen.findByRole("button", { name: "Use in code" }));
  const dialog = screen.getByRole("dialog", { name: "Use card-delivery in code" });
  expect(within(dialog).getByRole("link", { name: "Prompt Management quickstart" })).toHaveAttribute(
    "href", "https://docs.litellm.ai/docs/proxy/lens/prompt-management",
  );
  expect(within(dialog).getByRole("tabpanel")).toHaveTextContent('"tier": "gold", "days": 3, "tracked": True, "score": 0.5');
  for (const name of ["OpenAI TS", "LiteLLM SDK", "LangGraph", "Claude Agent SDK", "curl"]) {
    await user.click(within(dialog).getByRole("tab", { name }));
    const panel = within(dialog).getByRole("tabpanel", { name });
    expect(panel).toHaveTextContent("card-delivery");
    expect(panel).toHaveTextContent("LITELLM_PROXY_API_KEY");
    expect(panel).toHaveTextContent("gold");
  }
  const curl = within(dialog).getByRole("tabpanel", { name: "curl" });
  expect(curl).toHaveTextContent('-H "Content-Type: application/json"');
  expect(curl).toHaveTextContent("--data-raw");
});

it("imports a detected prompt and applies chat tool changes without saving a version", async () => {
  const user = userEvent.setup();
  const config = { model: "gateway-model", params: {}, prompts: { system: { template: "Say hello" } } };
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/teams")) return ["payments-team"];
    if (path.endsWith("/list")) return [];
    if (path.endsWith("/detected")) return { config, trace_id: "trace-1" };
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    return { versions: [], labels: {} };
  });
  vi.mocked(apiClient.post).mockResolvedValueOnce({
    config: { ...config, params: { max_tokens: 128 }, prompts: { system: { template: "Say goodbye {{name}}", variables: { name: { type: "str", required: false } } } } },
    message: "Use a farewell.",
    steps: [
      { tool: "read_context", detail: "Based on 3 recent traces, 1 finding", changes: [] },
      { tool: "set_prompt", changes: [{ field: "prompts.system.template", before: "Say hello {{name}}", after: "Say goodbye {{name}}" }] },
      { tool: "set_parameters", changes: [{ field: "params.max_tokens", before: null, after: 128 }] },
    ],
  });
  renderWithProviders(<PromptManagement agent="support" agents={[]} accessToken="" readOnly={false} />);
  expect(screen.getByRole("heading", { name: "Prompt Management for support" })).toBeVisible();
  await user.click(await screen.findByRole("button", { name: "New prompt" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Prompt name" }), { target: { value: "support" } });
  const open = screen.getByRole("button", { name: "Open editor" });
  await waitFor(() => expect(open).toBeEnabled());
  await user.click(open);
  await screen.findByText("No prompt versions yet.");
  expect(screen.getByText("Import a prompt from a recent trace, or tell the assistant what you want your agent to do.")).toBeVisible();
  expect(screen.queryByRole("combobox", { name: "Team" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Import detected system prompt" }));
  await screen.findByText(/System prompt imported from trace trace-1/);
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue("gateway-model");
  fireEvent.change(screen.getByRole("textbox", { name: "Template" }), { target: { value: "Say hello {{name}}" } });
  expect(screen.getByText("Undeclared variable: name")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Add variable" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Variable 1 name" }), { target: { value: "name" } });
  expect(screen.queryByText("Undeclared variable: name")).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("spinbutton", { name: "Temperature" }), { target: { value: "0.2" } });
  await user.selectOptions(screen.getByRole("combobox", { name: "Assistant model" }), "gateway-model");
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Say goodbye instead" } });
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("+ Say goodbye {{name}}")).toBeVisible();
  expect(screen.getByText("− Say hello {{name}}")).toBeVisible();
  expect(screen.getByText("Based on 3 recent traces, 1 finding")).toBeVisible();
  expect(screen.getByText("Use a farewell.")).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Template" })).toHaveValue("Say goodbye {{name}}");
  expect(screen.getByRole("spinbutton", { name: "Max tokens" })).toHaveValue(128);
  expect(screen.getByRole("checkbox", { name: "Variable 1 required" })).not.toBeChecked();
  expect(apiClient.post).toHaveBeenCalledWith("/lens/admin/agents/config/chat", expect.objectContaining({
    query: { agent: "support", name: "support", team: "payments-team" },
    body: expect.objectContaining({ messages: [{ role: "user", content: "Say goodbye instead" }], config: {
      model: "gateway-model",
      params: { temperature: 0.2 },
      prompts: { system: { template: "Say hello {{name}}", variables: { name: { type: "str" } }, output_schema: undefined } },
    } }),
  }));
  expect(apiClient.post).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Undo turn" }));
  expect(screen.getByRole("textbox", { name: "Template" })).toHaveValue("Say hello {{name}}");
  expect(screen.getByRole("spinbutton", { name: "Temperature" })).toHaveValue(0.2);
  fireEvent.change(screen.getByRole("spinbutton", { name: "Temperature" }), { target: { value: "" } });
  vi.mocked(apiClient.post).mockResolvedValueOnce({
    config: { ...config, params: {} }, message: "No changes.", steps: [],
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Review the current draft" } });
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("No changes.")).toBeVisible();
  expect(apiClient.post).toHaveBeenLastCalledWith("/lens/admin/agents/config/chat", expect.objectContaining({
    body: expect.objectContaining({ config: expect.objectContaining({ params: {} }) }),
  }));
  expect(apiClient.put).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Save as v1" })).toBeVisible();
});

it("creates a standalone prompt in the empty registry without a traced agent", async () => {
  const user = userEvent.setup();
  const config = { model: "gateway-model", params: {}, prompts: { system: { template: "Say hello", variables: {} } } };
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/list")) return [];
    if (path.endsWith("/teams")) return [""];
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    return { versions: [], labels: {} };
  });
  vi.mocked(apiClient.post).mockResolvedValueOnce({
    id: "prompt-id", agent: "orders", name: "orders", version: 1, author: "editor", created_at: "2026-01-01T00:00:00Z",
    message: "Initial version", config,
  });
  renderWithProviders(<PromptManagement agents={[]} accessToken="" readOnly={false} />);
  expect(await screen.findByRole("heading", { name: "No prompts yet" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "New prompt" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Prompt name" }), { target: { value: "orders" } });
  const open = screen.getByRole("button", { name: "Open editor" });
  await waitFor(() => expect(open).toBeEnabled());
  await user.click(open);
  await screen.findByText("No prompt versions yet.");
  expect(screen.queryByRole("button", { name: "Import detected system prompt" })).not.toBeInTheDocument();
  const model = screen.getByRole("combobox", { name: "Model" });
  await within(model).findByRole("option", { name: "gateway-model" });
  await user.selectOptions(model, "gateway-model");
  fireEvent.change(screen.getByRole("textbox", { name: "Template" }), { target: { value: "Say hello" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Version message (required)" }), { target: { value: "Initial version" } });
  await user.click(screen.getByRole("button", { name: "Save as v1" }));
  expect(await screen.findByText("Saved v1. Labels are unchanged.")).toBeVisible();
  expect(apiClient.post).toHaveBeenCalledWith("/lens/admin/agents/config", expect.objectContaining({
    query: { agent: undefined, name: "orders", team: "" },
  }));
});

it.each([
  {
    body: { code: "stale_version", detail: "A newer version was saved." },
    expected: "The configuration changed. Reload the draft or compare versions before trying again.",
  },
  {
    body: { detail: "Enable developer analysis in workspace Settings." },
    expected: "Enable developer analysis in workspace Settings.",
  },
  {
    body: { detail: "Configuration changed; refresh and try again" },
    expected: "Configuration changed; refresh and try again",
    concurrentSave: true,
  },
])("shows $expected for a save conflict", async ({ body, expected, concurrentSave }) => {
  const user = userEvent.setup();
  const revision = { id: "orders-id", agent: "orders", version: 1, author: "editor", message: "Other update", created_at: "2026-01-01T00:00:00Z", config: { model: "gateway-model", params: {}, prompts: { system: { template: "Other draft" } } } };
  let versions: typeof revision[] = [];
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    if (path.endsWith("/versions/1")) return revision;
    return { versions, labels: {} };
  });
  vi.mocked(apiClient.post).mockImplementationOnce(async () => {
    if (concurrentSave) versions = [revision];
    throw new ApiError(body.detail, 409, body);
  });
  renderWithProviders(<ConfigWorkbench name="orders" accessToken="" readOnly={false} onBack={() => {}} />);
  const model = await screen.findByRole("combobox", { name: "Model" });
  await within(model).findByRole("option", { name: "gateway-model" });
  await user.selectOptions(model, "gateway-model");
  const template = screen.getByRole("textbox", { name: "Template" });
  fireEvent.change(template, { target: { value: "Keep this draft" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Version message (required)" }), { target: { value: "Update greeting" } });
  await user.click(screen.getByRole("button", { name: "Save as v1" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  expect(template).toHaveValue("Keep this draft");
  if (concurrentSave) {
    const load = await screen.findByRole("button", { name: "Load latest" });
    expect(screen.getByRole("button", { name: "Save as v2" })).toBeDisabled();
    await user.click(load);
    expect(await screen.findByLabelText("Template")).toHaveTextContent("Other draft");
  }
});

it("shows production pickup and replay independently of newer staging traffic", async () => {
  const user = userEvent.setup();
  const revision = { id: "orders-id", agent: "orders", version: 1, author: "editor", message: "Production prompt", created_at: "2026-01-01T00:00:00Z", config: { model: "gateway-model", params: {}, prompts: { system: { template: "Production template" } } } };
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    if (path.endsWith("/pickup")) return [{ version: 1, last_seen_ms: Date.now() - 20_000 }, { version: 2, last_seen_ms: Date.now() }];
    if (path.endsWith("/versions/1")) return revision;
    return { versions: [revision, { ...revision, version: 2 }], labels: { production: 1, staging: 2 } };
  });
  vi.mocked(apiClient.post).mockResolvedValueOnce({ production: null, production_error: "The production model could not complete this case.", draft: "Dispatched" });
  renderWithProviders(<ConfigWorkbench name="orders" accessToken="" readOnly={false} onBack={() => {}} />);
  expect(await screen.findByText(/production v1 · Last seen/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Try it" }));
  fireEvent.change(screen.getByRole("textbox", { name: "User message" }), { target: { value: "Has my card shipped?" } });
  await user.click(screen.getByRole("button", { name: "Run case" }));
  expect(await screen.findByText("Production error: The production model could not complete this case.")).toBeVisible();
  expect(screen.getByText("Dispatched")).toBeVisible();
});

it("blocks saving a non-default temperature after switching models and lets users clear it", async () => {
  const user = userEvent.setup();
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/list")) return [];
    if (path.endsWith("/teams")) return [""];
    if (path.endsWith("/models")) return { data: [
      { model_group: "gateway-model" },
      { model_group: "claude-opus-5-5", supported_openai_params: ["temperature", "max_tokens"], supports_sampling_params: false },
    ] };
    return { versions: [], labels: {} };
  });
  renderWithProviders(<PromptManagement agents={[]} accessToken="" readOnly={false} />);
  await user.click(await screen.findByRole("button", { name: "New prompt" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Prompt name" }), { target: { value: "orders" } });
  const open = screen.getByRole("button", { name: "Open editor" });
  await waitFor(() => expect(open).toBeEnabled());
  await user.click(open);
  const model = screen.getByRole("combobox", { name: "Model" });
  await within(model).findByRole("option", { name: "gateway-model" });
  await user.selectOptions(model, "gateway-model");
  const temperature = screen.getByRole("spinbutton", { name: "Temperature" });
  fireEvent.change(temperature, { target: { value: "0.5" } });
  await user.selectOptions(model, "claude-opus-5-5");
  expect(temperature).toHaveAccessibleDescription("Use the model default. Clear this field before saving.");
  expect(screen.getByRole("button", { name: "Save as v1" })).toBeDisabled();
  expect(apiClient.post).not.toHaveBeenCalled();
  fireEvent.change(temperature, { target: { value: "" } });
  expect(temperature).toHaveAttribute("readonly");
  expect(screen.getByRole("button", { name: "Save as v1" })).toBeEnabled();
});

it("searches and filters prompts and displays a readable admin author", async () => {
  const user = userEvent.setup();
  const common = { team: "payments", production: 1, model: "gateway-model", updated_at: "2026-01-01T00:00:00Z" };
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/list")) return [
      { ...common, name: "Refunds", agent: "support", author: "editor@example.com" },
      { ...common, name: "Orders", agent: null, author: "default_user_id" },
    ];
    return { data: [] };
  });
  renderWithProviders(<PromptManagement agents={[]} accessToken="" readOnly />);
  expect(await screen.findByRole("cell", { name: "Admin" })).toBeVisible();
  expect(screen.getByRole("cell", { name: "editor@example.com" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Sort by Prompt" }));
  expect(screen.getAllByRole("rowheader")[0]).toHaveTextContent("Orders");
  await user.selectOptions(screen.getByRole("combobox", { name: "Filter by agent link" }), "standalone");
  expect(screen.queryByRole("rowheader", { name: /Refunds/ })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "Search prompts" }), { target: { value: "refund" } });
  expect(screen.getByText("No prompts match your search or filter.")).toBeVisible();
});

it("promotes the latest saved version to the environment selected in the header", async () => {
  const user = userEvent.setup();
  const revision = {
    id: "orders-id", agent: "Orders", version: 2, author: "editor", message: "Updated", created_at: "2026-01-01T00:00:00Z",
    config: { model: "gateway-model", params: {}, prompts: { system: { template: "Say hello" } } },
  };
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/list")) return [{ name: "Orders", agent: null, team: "payments", model: "gateway-model", updated_at: revision.created_at, author: revision.author, production: 1 }];
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    if (path.endsWith("/config")) return { versions: [revision], labels: { production: 1 } };
    return revision;
  });
  vi.mocked(apiClient.put).mockResolvedValueOnce({ versions: [revision], labels: { production: 1, staging: 2 } });
  renderWithProviders(<PromptManagement agents={[]} accessToken="" readOnly={false} />);
  await user.click(await screen.findByRole("button", { name: "Orders" }));
  await user.click(screen.getByRole("button", { name: "staging" }));
  const promote = screen.getByRole("button", { name: "Promote latest" });
  await waitFor(() => expect(promote).toBeEnabled());
  await user.click(promote);
  expect(await screen.findByRole("heading", { name: "Review staging: unset → v2" })).toBeVisible();
  expect(screen.getByText("+ Say hello")).toBeVisible();
  expect(apiClient.put).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Confirm deployment" })).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "Deployment reason (required)" }), { target: { value: "Validate in staging" } });
  await user.click(screen.getByRole("button", { name: "Confirm deployment" }));
  expect(await screen.findByText("staging now resolves to v2.")).toBeVisible();
  expect(apiClient.put).toHaveBeenCalledWith("/lens/admin/agents/config/labels", expect.objectContaining({
    body: { label: "staging", version: 2, base_version: 0, reason: "Validate in staging" },
  }));
});

it("opens the active version read-only and starts a draft from the version selected in the rail", async () => {
  const user = userEvent.setup();
  const v1 = {
    id: "orders-id", agent: "Orders", version: 1, author: "editor", message: "Initial prompt", created_at: "2026-01-01T00:00:00Z",
    config: { model: "gateway-model", params: {}, prompts: { system: { template: "Hello {{name}}", variables: { name: { type: "str" } } } } },
  };
  const v2 = {
    ...v1, version: 2, message: "Update greeting",
    config: { ...v1.config, prompts: { system: { template: "Welcome {{name}}", variables: { name: { type: "str" } } } } },
  };
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    if (path.endsWith("/pickup")) return [];
    if (path.endsWith("/config")) return { versions: [v1, v2], labels: { production: 1 } };
    return path.endsWith("/versions/2") ? v2 : v1;
  });
  renderWithProviders(<ConfigWorkbench name="Orders" accessToken="" readOnly={false} onBack={() => {}} />);
  expect(await screen.findByLabelText("Template")).toHaveTextContent("Hello {{name}}");
  expect(screen.getByText("name (str)")).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "Template" })).not.toBeInTheDocument();
  const rail = screen.getByRole("complementary", { name: "Versions" });
  await user.click(within(rail).getByRole("button", { name: /v2 Update greeting/ }));
  expect(await screen.findByLabelText("Template")).toHaveTextContent("Welcome {{name}}");
  await user.click(screen.getByRole("button", { name: "New version" }));
  expect(screen.getByRole("textbox", { name: "Template" })).toHaveValue("Welcome {{name}}");
});

it("runs a standalone case and reviews the unsaved prompt before publishing v1", async () => {
  const user = userEvent.setup();
  const config = { model: "gateway-model", params: {}, prompts: { system: { template: "Return the delivery status in {{days}} days.", variables: { days: { type: "int" } } } } };
  const revision = { id: "card-delivery-id", agent: "card-delivery", version: 1, author: "editor", message: "Publish delivery status", created_at: "2026-01-01T00:00:00Z", config };
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    if (path.endsWith("/pickup")) return [];
    return { versions: [], labels: {} };
  });
  vi.mocked(apiClient.post).mockImplementation(async (path) => {
    if (path.endsWith("/try")) return { production: null, draft: "Dispatched" };
    if (path.endsWith("/review")) return { valid: true };
    return revision;
  });
  vi.mocked(apiClient.put).mockResolvedValue({ versions: [revision], labels: { production: 1 } });
  renderWithProviders(<ConfigWorkbench name="card-delivery" team="payments-team" accessToken="" readOnly={false} onBack={() => {}} />);
  const model = await screen.findByRole("combobox", { name: "Model" });
  await within(model).findByRole("option", { name: "gateway-model" });
  await user.selectOptions(model, "gateway-model");
  fireEvent.change(screen.getByRole("textbox", { name: "Template" }), { target: { value: config.prompts.system.template } });
  await user.click(screen.getByRole("button", { name: "Add variable" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Variable 1 name" }), { target: { value: "days" } });
  await user.selectOptions(screen.getByRole("combobox", { name: "Variable 1 type" }), "int");
  await user.click(screen.getByRole("button", { name: "days (int)" }));
  await user.click(screen.getByRole("button", { name: "Try it" }));
  fireEvent.change(screen.getByRole("textbox", { name: "User message" }), { target: { value: "Has my card shipped?" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: "days int" }), { target: { value: "3" } });
  await user.click(screen.getByRole("button", { name: "Run case" }));
  expect(await screen.findByText("Dispatched")).toBeVisible();
  expect(apiClient.post).toHaveBeenCalledWith("/lens/admin/agents/config/try", expect.objectContaining({
    body: expect.objectContaining({ case: { input: "Has my card shipped?", variables: { days: 3 } } }),
  }));
  await user.click(screen.getByRole("button", { name: "Close" }));
  await user.click(screen.getByRole("button", { name: "Review draft" }));
  expect(await screen.findByText("Typed contract and model capability checks passed.")).toBeVisible();
  expect(apiClient.put).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "Deployment reason (required)" }), { target: { value: "Publish delivery status" } });
  await user.click(screen.getByRole("button", { name: "Publish" }));
  expect(await screen.findByText("production now resolves to v1.")).toBeVisible();
  expect(apiClient.put).toHaveBeenCalledWith("/lens/admin/agents/config/labels", expect.objectContaining({
    body: { label: "production", version: 1, base_version: 0, reason: "Publish delivery status" },
  }));
});
