import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { renderWithProviders } from "../../../../tests/test-utils";
import { PromptManagement } from "./PromptManagement";
import { apiClient } from "../../../lib/http/requests";

vi.mock("../../../lib/http/requests", () => ({ apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, modelProviders: vi.fn(async () => ({})) }));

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
  fireEvent.change(screen.getByRole("textbox", { name: "Version message" }), { target: { value: "Initial version" } });
  await user.click(screen.getByRole("button", { name: "Save as v1" }));
  expect(await screen.findByText("Saved v1. Labels are unchanged.")).toBeVisible();
  expect(apiClient.post).toHaveBeenCalledWith("/lens/admin/agents/config", expect.objectContaining({
    query: { agent: undefined, name: "orders", team: "" },
  }));
});
