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
    if (path.endsWith("/detected")) return { config, trace_id: "trace-1" };
    if (path.endsWith("/models")) return { data: [{ model_group: "gateway-model" }] };
    return { versions: [], labels: {} };
  });
  vi.mocked(apiClient.post).mockResolvedValueOnce({
    config: { ...config, prompts: { system: { template: "Say goodbye" } } },
    rationale: "Use a farewell.",
  });
  renderWithProviders(<AgentConfigView agent="support" accessToken="" readOnly={false} />);
  const importButton = screen.getByRole("button", { name: "Import detected system prompt" });
  await screen.findByText("No versions yet.");
  await user.click(importButton);
  await screen.findByText(/System prompt imported from trace trace-1/);
  await user.click(screen.getByRole("button", { name: "Improve with AI" }));
  await screen.findByRole("option", { name: "gateway-model" });
  await user.selectOptions(screen.getByRole("combobox", { name: "Gateway model" }), "gateway-model");
  fireEvent.change(screen.getByRole("textbox", { name: "Instruction" }), { target: { value: "Say goodbye instead" } });
  await user.click(screen.getByRole("button", { name: "Generate proposal" }));
  expect(await screen.findByText("+ Say goodbye")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Accept into editor" }));
  expect(screen.getByRole("textbox", { name: /Named prompts/ })).toHaveValue(
    JSON.stringify({ system: { template: "Say goodbye", variables: {} } }, null, 2),
  );
  expect(apiClient.post).toHaveBeenCalledTimes(1);
  expect(apiClient.put).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Save as v1" })).toBeVisible();
});
