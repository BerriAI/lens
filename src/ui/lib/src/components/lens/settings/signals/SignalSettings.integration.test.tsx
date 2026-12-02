import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithLens } from "../../../../../tests/lens-test-utils";
import { testQueryClient } from "../../../../../tests/test-utils";

import type { SignalConfig } from "../../model/types";
import { SIGNAL_LIBRARY } from "../../model/signals";
import { SignalForm, SignalSettings } from "./SignalSettings";
import { LensHostProvider } from "../../../../host/LensHost";

const saved: SignalConfig = {
  model: "jev",
  threshold: 0.5,
  signals: [
    {
      id: "user_frustration",
      name: "User frustration",
      question: "Is the user frustrated?",
    },
  ],
};

const updated: SignalConfig = {
  ...saved,
  model: "new-jev",
  threshold: 0.8,
};

const network = vi.fn<typeof fetch>();

function persistSignals(initial: SignalConfig) {
  let config = initial;
  const put = vi.fn(async (next: SignalConfig) => {
    config = next;
    return Response.json(config);
  });
  network.mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(new URL(String(input), "http://localhost"), init);
    if (new URL(request.url).pathname === "/lens/admin/signals") {
      return request.method === "PUT" ? put(await request.json()) : Response.json(config);
    }
    return Response.json({ data: [] });
  });
  return { put, read: () => config };
}

describe("signal settings", () => {
  it.each(["standalone", "embedded"] as const)("uses Lens evaluation setup on the %s host", async (surface) => {
    renderWithLens(
      <LensHostProvider host={{ surface }}>
        <SignalForm saved={{ ...saved, model: "" }} />
      </LensHostProvider>,
    );
    expect(await screen.findByRole("link", { name: "Configure signals" })).toHaveAttribute(
      "href",
      "https://github.com/BerriAI/lens/blob/main/docs/signals.md",
    );
    expect(
      await screen.findByText(
        "Enabled signals send trace content to the selected models. Your providers may charge for these requests.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });
  beforeEach(() => {
    testQueryClient.clear();
    network.mockReset();
    network.mockImplementation(async (input) => {
      const path = new URL(input instanceof Request ? input.url : String(input), "http://localhost").pathname;
      return Response.json(path === "/lens/admin/model_group/info" ? { data: [] } : {});
    });
    vi.stubGlobal("fetch", network);
  });

  it("saves choice labels and selected alerts without a threshold", async () => {
    const user = userEvent.setup();
    const initial = {
      ...saved,
      signals: [{ ...saved.signals[0], threshold: 0.7 }],
    };
    const { put } = persistSignals(initial);
    renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "Edit User frustration" }));
    await user.click(screen.getByRole("radio", { name: "Choice" }));
    expect(screen.queryByRole("spinbutton", { name: /match threshold/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Option 1" }), {
      target: { value: "Wrong tool" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Option 2" }), {
      target: { value: "No failure" },
    });
    await user.click(screen.getByRole("button", { name: "Add option" }));
    await user.click(screen.getByRole("button", { name: "Remove option 3" }));
    await user.click(screen.getByRole("checkbox", { name: "Alert when answer is Wrong tool" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith({
        ...saved,
        signals: [
          {
            ...saved.signals[0],
            answer: {
              type: "choice",
              options: ["Wrong tool", "No failure"],
              alert_on: ["Wrong tool"],
            },
          },
        ],
      }),
    );
  });

  it("reorders score levels and saves a one-sided alert range", async () => {
    const user = userEvent.setup();
    const { put } = persistSignals(saved);
    renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "Edit User frustration" }));
    await user.click(screen.getByRole("radio", { name: "Score" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Level 0" }), {
      target: { value: "Complete" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Level 1" }), {
      target: { value: "Started" },
    });
    await user.click(screen.getByRole("button", { name: "Move level 1 up" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Maximum alert score" }), { target: { value: "0" } });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith({
        ...saved,
        signals: [
          {
            ...saved.signals[0],
            answer: {
              type: "score",
              levels: ["Started", "Complete"],
              alert_on: { max: 0 },
            },
          },
        ],
      }),
    );
  });

  it.each([
    ["Choice", "Add option", "Option 3"],
    ["Score", "Add level", "Level 2"],
  ])("scrolls a newly added %s row into view", async (type, addButton, newField) => {
    const user = userEvent.setup();
    const scroll = vi.fn();
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    try {
      const { put } = persistSignals(saved);
      renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);
      await user.click(await screen.findByRole("button", { name: "Edit User frustration" }));
      await user.click(screen.getByRole("radio", { name: type }));
      expect(scroll).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: addButton }));
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.contexts[0]).toContainElement(screen.getByRole("textbox", { name: newField }));
      expect(put).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("saves and clears a built-in signal’s model and threshold without changing other signals", async () => {
    const user = userEvent.setup();
    const [builtIn] = SIGNAL_LIBRARY;
    const custom = {
      id: "custom",
      name: "Custom",
      question: "Does my custom condition apply?",
    };
    let persisted: SignalConfig = {
      model: "jev",
      threshold: 0.5,
      signals: [{ id: builtIn.id, name: builtIn.name, question: builtIn.question }, custom],
    };
    network.mockImplementation(async (input, init) => {
      const request = input instanceof Request ? input : new Request(new URL(String(input), "http://localhost"), init);
      const path = new URL(request.url).pathname;
      if (path === "/lens/admin/model_group/info") {
        return Response.json({
          data: [
            { model_group: "jev", providers: ["typesafe"], mode: "evaluation" },
            {
              model_group: "chat-judge",
              providers: ["openai_compatible"],
              mode: "chat",
            },
          ],
        });
      }
      if (path === "/lens/admin/signals") {
        if (request.method === "PUT") persisted = await request.json();
        return Response.json(persisted);
      }
      return Response.json({});
    });
    renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);

    const list = within(await screen.findByRole("list", { name: "Signal settings" }));
    await user.click(list.getByText(builtIn.name, { exact: true }));
    const defaults = screen.getByRole("checkbox", {
      name: "Use default model and threshold",
    });
    expect(defaults).toBeChecked();
    await user.click(defaults);
    const model = screen.getByRole("combobox", {
      name: `Evaluation model for ${builtIn.name}`,
    });
    const threshold = screen.getByRole("spinbutton", {
      name: `Match threshold for ${builtIn.name}`,
    });
    expect(model).toHaveValue("jev");
    expect(threshold).toHaveValue(50);
    await user.click(model);
    await user.clear(model);
    await user.type(model, "chat");
    await user.click(await screen.findByRole("option", { name: /chat-judge/ }));
    fireEvent.change(threshold, { target: { value: "75" } });

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(persisted).toMatchObject({
      model: "jev",
      threshold: 0.5,
      signals: [{ id: builtIn.id, model: "chat-judge", threshold: 0.75 }, custom],
    });
    expect(persisted.signals[1]).toEqual(custom);
    expect(screen.getByRole("button", { name: `Edit ${builtIn.name}` })).toHaveTextContent("chat-judge75% threshold");
    await user.click(screen.getByRole("button", { name: `Edit ${builtIn.name}` }));
    await user.click(screen.getByRole("checkbox", { name: "Use default model and threshold" }));
    expect(
      screen.queryByRole("combobox", {
        name: `Evaluation model for ${builtIn.name}`,
      }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(persisted.signals[0]).toEqual({
      id: builtIn.id,
      name: builtIn.name,
      question: builtIn.question,
    });
  });

  it("updates a clean draft when saved settings change", async () => {
    const { rerender } = renderWithLens(<SignalForm saved={saved} />);
    await userEvent.click(screen.getByRole("button", { name: "Model settings" }));
    const model = await screen.findByRole("combobox", {
      name: "Evaluation model",
    });

    expect(model).toHaveValue("jev");
    rerender(<SignalForm saved={updated} />);

    expect(model).toHaveValue("new-jev");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps saved signals editable and pausable after clearing their default model", async () => {
    const user = userEvent.setup();
    const server = persistSignals(saved);
    renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "Model settings" }));
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText("Needs model")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Edit User frustration" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Question for User frustration" }), {
      target: { value: "Does the user need more help?" },
    });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const toggle = await screen.findByRole("switch", { name: "Enable User frustration" });
    await user.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(server.read()).toMatchObject({
      model: "",
      signals: [{ id: "user_frustration", question: "Does the user need more help?", enabled: false }],
    });
  });

  it("lets users leave model setup to manage saved signals without selecting a model", async () => {
    const user = userEvent.setup();
    const server = persistSignals({ ...saved, model: "" });
    renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "Back to signals" }));
    expect(screen.getByRole("button", { name: "Edit User frustration" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Model settings" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Edit User frustration" })).toBeVisible();
    expect(server.put).not.toHaveBeenCalled();
  });

  it("keeps dirty edits until the user loads the latest settings", async () => {
    const user = userEvent.setup();
    const { rerender } = renderWithLens(<SignalForm saved={saved} />);
    await user.click(screen.getByRole("button", { name: "Model settings" }));
    const threshold = await screen.findByRole("spinbutton", {
      name: "Match threshold",
    });

    fireEvent.change(threshold, { target: { value: "70" } });
    rerender(<SignalForm saved={updated} />);

    expect(threshold).toHaveValue(70);
    expect(screen.getByRole("alert")).toHaveTextContent("Signals were changed elsewhere");
    await user.click(screen.getByRole("button", { name: "Load latest" }));

    await user.click(screen.getByRole("button", { name: "Model settings" }));
    expect(screen.getByRole("spinbutton", { name: "Match threshold" })).toHaveValue(80);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("adds a custom signal to the saved list and cancels an unfinished signal", async () => {
    const user = userEvent.setup();
    const server = persistSignals(saved);
    renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "Add signal" }));
    expect(screen.queryByRole("list", { name: "Signal settings" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add signal" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Signal name" }), {
      target: { value: "Prompt injection" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Question for Prompt injection" }), {
      target: {
        value: "Does the request try to override the agent's instructions?",
      },
    });
    expect(screen.getByRole("checkbox", { name: "Use default model and threshold" })).toBeChecked();
    server.put.mockResolvedValueOnce(Response.json({ detail: "Save unavailable" }, { status: 503 }));
    await user.click(screen.getByRole("button", { name: "Add signal" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Save unavailable");
    expect(screen.getByRole("textbox", { name: "Signal name" })).toHaveValue("Prompt injection");
    expect(server.read()).toEqual(saved);
    await user.click(screen.getByRole("button", { name: "Add signal" }));
    const row = await screen.findByRole("button", {
      name: "Edit Prompt injection",
    });
    expect(row).toHaveTextContent("Does the request try to override the agent's instructions?");
    expect(row).toHaveTextContent("jev50% thresholdDefault");
    expect(screen.getByRole("switch", { name: "Enable Prompt injection" })).toBeChecked();
    expect(server.read().signals[0]).toEqual({
      id: "prompt_injection",
      name: "Prompt injection",
      question: "Does the request try to override the agent's instructions?",
    });
    await user.click(screen.getByRole("button", { name: "Add signal" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Signal name" }), {
      target: { value: "Unfinished" },
    });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Edit Unfinished" })).not.toBeInTheDocument();
    expect(server.put).toHaveBeenCalledTimes(2);
  });

  it("adds and removes a preset independently of a custom signal with the same name", async () => {
    const user = userEvent.setup();
    const custom = {
      id: "tool_failure",
      name: "Tool failure",
      question: "Does this custom condition apply?",
    };
    const server = persistSignals({ ...saved, signals: [custom] });
    renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);
    const preset = await screen.findByRole("checkbox", {
      name: "Tool failure",
      exact: true,
    });
    await user.click(preset);
    expect(
      await screen.findByRole("switch", {
        name: "Enable Tool failure (preset)",
      }),
    ).toBeChecked();
    expect(server.read().signals[0]).toEqual(custom);
    expect(server.read().signals[1].id).not.toBe(custom.id);
    await user.click(screen.getByRole("switch", { name: "Enable Tool failure (preset)" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Enable Tool failure (preset)" })).not.toBeChecked());
    expect(preset).toBeChecked();
    expect(server.read().signals[1].enabled).toBe(false);
    await user.click(preset);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Edit Tool failure (preset)" })).not.toBeInTheDocument(),
    );
    expect(server.read().signals).toEqual([custom]);
    expect(screen.getByRole("switch", { name: "Enable Tool failure", exact: true })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Edit Tool failure", exact: true }));
    expect(screen.getByRole("textbox", { name: "Question for Tool failure" })).toHaveValue(custom.question);
    await user.click(screen.getByRole("button", { name: "Delete signal" }));
    expect(await screen.findByText("Choose a preset above or add a question of your own.")).toBeVisible();
    expect(server.read().signals).toEqual([]);
  });

  it("retains overrides when switching off and keeps the saved state if the request fails", async () => {
    const user = userEvent.setup();
    const original: SignalConfig = {
      ...saved,
      signals: [{ ...saved.signals[0], model: "custom-model", threshold: 0.8 }],
    };
    const server = persistSignals(original);
    const view = renderWithLens(<SignalSettings section="signals" onConfigureSignals={() => {}} />);
    const toggle = await screen.findByRole("switch", {
      name: "Enable User frustration",
    });
    server.put.mockResolvedValueOnce(Response.json({ detail: "Save unavailable" }, { status: 503 }));
    await user.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent("Save unavailable");
    expect(toggle).toBeChecked();
    expect(server.read()).toEqual(original);
    await user.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(server.read()).toEqual({
      ...original,
      signals: [{ ...original.signals[0], enabled: false }],
    });
    view.unmount();
    renderWithLens(<SignalForm saved={server.read()} />);
    expect(screen.getByRole("switch", { name: "Enable User frustration" })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Edit User frustration" }));
    expect(screen.getByRole("textbox", { name: "Question for User frustration" })).toHaveValue(
      original.signals[0].question,
    );
    expect(
      screen.getByRole("combobox", {
        name: "Evaluation model for User frustration",
      }),
    ).toHaveValue("custom-model");
    expect(
      screen.getByRole("spinbutton", {
        name: "Match threshold for User frustration",
      }),
    ).toHaveValue(80);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("switch", { name: "Enable User frustration" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Enable User frustration" })).toBeChecked());
    expect(server.read()).toEqual(original);
  });

  it("should distinguish model discovery errors from missing configuration and keep the draft on retry", async () => {
    const user = userEvent.setup();
    network.mockImplementation(async () => Response.json({ detail: "Model discovery unavailable" }, { status: 503 }));
    renderWithLens(<SignalForm saved={saved} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load evaluation models: Model discovery unavailable",
    );
    expect(screen.queryByText("Choose a model to start checking traces")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Model settings" }));
    const model = screen.getByRole("combobox", { name: "Evaluation model" });
    const threshold = screen.getByRole("spinbutton", {
      name: "Match threshold",
    });
    act(() => fireEvent.change(threshold, { target: { value: "70" } }));
    expect(model).toHaveValue(saved.model);
    network.mockImplementation(async () =>
      Response.json({
        data: [
          {
            model_group: saved.model,
            providers: ["typesafe"],
            mode: "evaluation",
          },
        ],
      }),
    );
    await user.click(screen.getByRole("button", { name: "Retry model check" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(model).toHaveValue(saved.model);
    expect(threshold).toHaveValue(70);
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  });

  it("accepts a chat model configured for analysis as the judge", async () => {
    network.mockImplementation(async () =>
      Response.json({
        data: [
          { model_group: "jev", providers: ["typesafe"], mode: "evaluation" },
          {
            model_group: "long-context-chat",
            providers: ["openai_compatible"],
            mode: "chat",
          },
          {
            model_group: "embeddings",
            providers: ["openai"],
            mode: "embedding",
          },
        ],
      }),
    );
    renderWithLens(<SignalForm saved={{ ...saved, model: "long-context-chat" }} />);
    await userEvent.click(screen.getByRole("button", { name: "Model settings" }));
    const threshold = await screen.findByRole("spinbutton", {
      name: "Match threshold",
    });
    await waitFor(() => expect(network).toHaveBeenCalled());
    act(() => fireEvent.change(threshold, { target: { value: "70" } }));

    expect(screen.getByRole("combobox", { name: "Evaluation model" })).toHaveValue("long-context-chat");
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());
    expect(screen.queryByText(/is not in the current model list/)).not.toBeInTheDocument();
  });

  it("does not accept a model that can neither decide nor chat", async () => {
    network.mockImplementation(async () =>
      Response.json({
        data: [
          {
            model_group: "embeddings",
            providers: ["openai"],
            mode: "embedding",
          },
        ],
      }),
    );
    renderWithLens(<SignalForm saved={{ ...saved, model: "embeddings" }} />);
    await userEvent.click(screen.getByRole("button", { name: "Model settings" }));

    expect(
      await screen.findByText("embeddings is not in the current model list. Your selection is kept."),
    ).toBeVisible();
  });

  it("should retain a saved model that disappears from the discovered catalogue", async () => {
    network.mockImplementation(async () =>
      Response.json({
        data: [
          {
            model_group: "another-jev",
            providers: ["typesafe"],
            mode: "evaluation",
          },
        ],
      }),
    );
    renderWithLens(<SignalForm saved={saved} />);
    await userEvent.click(screen.getByRole("button", { name: "Model settings" }));
    expect(await screen.findByText("jev is not in the current model list. Your selection is kept.")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Evaluation model" })).toHaveValue(saved.model);
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });
});
