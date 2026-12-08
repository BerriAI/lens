import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { renderWithProviders } from "../../../../tests/test-utils";
import { AgentConfigView } from "./AgentConfigView";
import { apiClient } from "../../../lib/http/requests";

vi.mock("../../../lib/http/requests", () => ({ apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));

it("imports a detected prompt and applies an AI proposal without saving a version", async () => {
  const user = userEvent.setup();
  const config = { model: "gateway-model", params: {}, prompts: { system: { template: "Say hello" } } };
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path.endsWith("/teams")) return ["payments-team"];
    if (path.endsWith("/detected")) return { config, trace_id: "trace-1" };
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    return { versions: [], labels: {} };
  });
  vi.mocked(apiClient.post).mockResolvedValueOnce({
    config: { ...config, prompts: { system: { template: "Say goodbye" } } },
    rationale: "Use a farewell.",
    recent_traces: 3,
    recent_findings: 1,
  });
  renderWithProviders(<AgentConfigView agent="support" accessToken="" readOnly={false} />);
  await screen.findByText("No versions yet.");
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
  await user.click(screen.getByRole("button", { name: "Improve with AI" }));
  await user.selectOptions(screen.getByRole("combobox", { name: "Gateway model" }), "gateway-model");
  fireEvent.change(screen.getByRole("textbox", { name: "Instruction" }), { target: { value: "Say goodbye instead" } });
  await user.click(screen.getByRole("button", { name: "Generate proposal" }));
  expect(await screen.findByText("+ Say goodbye")).toBeVisible();
  expect(screen.getByText("− Say hello {{name}}")).toBeVisible();
  expect(screen.getByText("Based on 3 recent traces, 1 finding")).toBeVisible();
  expect(screen.getByText("Use a farewell.")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Accept into editor" }));
  expect(screen.getByRole("textbox", { name: "Template" })).toHaveValue("Say goodbye");
  expect(apiClient.post).toHaveBeenCalledWith("/lens/admin/agents/config/improve", expect.objectContaining({
    query: { agent: "support", team: "payments-team" },
    body: expect.objectContaining({ config: {
      model: "gateway-model",
      params: { temperature: 0.2 },
      prompts: { system: { template: "Say hello {{name}}", variables: { name: { type: "str" } }, output_schema: undefined } },
    } }),
  }));
  expect(apiClient.post).toHaveBeenCalledTimes(1);
  expect(apiClient.put).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Save as v1" })).toBeVisible();
});
