import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithLens } from "../../../../../tests/lens-test-utils";
import { testQueryClient } from "../../../../../tests/test-utils";

import type { SignalConfig } from "../../model/types";
import { SignalForm } from "./SignalSettings";
import { LensHostProvider } from "../../../../host/LensHost";

const saved: SignalConfig = {
  model: "jev",
  threshold: 0.5,
  signals: [{ id: "user_frustration", name: "User frustration", question: "Is the user frustrated?" }],
};

const updated: SignalConfig = {
  ...saved,
  model: "new-jev",
  threshold: 0.8,
};

const network = vi.fn<typeof fetch>();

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
        "Lens sends trace content to this model automatically. Your provider may charge for these requests.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save signals" })).toBeInTheDocument();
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

  it("updates a clean draft when saved settings change", async () => {
    const { rerender } = renderWithLens(<SignalForm saved={saved} />);
    const model = await screen.findByRole("combobox", { name: "Evaluation model" });

    expect(model).toHaveValue("jev");
    rerender(<SignalForm saved={updated} />);

    expect(model).toHaveValue("new-jev");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps dirty edits until the user loads the latest settings", async () => {
    const user = userEvent.setup();
    const { rerender } = renderWithLens(<SignalForm saved={saved} />);
    const threshold = await screen.findByRole("spinbutton", { name: "Match threshold" });

    fireEvent.change(threshold, { target: { value: "70" } });
    rerender(<SignalForm saved={updated} />);

    expect(threshold).toHaveValue(70);
    expect(screen.getByRole("alert")).toHaveTextContent("Signals were changed elsewhere");
    await user.click(screen.getByRole("button", { name: "Load latest" }));

    expect(threshold).toHaveValue(80);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps a custom Tool failure signal separate while toggling the library signal", async () => {
    const user = userEvent.setup();
    const customQuestion = "Does this custom failure condition apply?";
    const customSignal = { id: "tool_failure", name: "Tool failure", question: customQuestion };
    const customConfig: SignalConfig = {
      ...saved,
      signals: [customSignal],
    };
    renderWithLens(<SignalForm saved={customConfig} />);

    const question = await screen.findByRole("textbox", { name: "Question for Tool failure" });
    const model = await screen.findByRole("combobox", { name: "Evaluation model" });
    const threshold = screen.getByRole("spinbutton", { name: "Match threshold" });
    expect(question).toHaveValue(customQuestion);
    expect(screen.getByRole("button", { name: /^Tool failure/ })).toHaveAttribute("aria-pressed", "false");
    expect(model).toHaveValue("jev");
    expect(threshold).toHaveValue(50);

    await user.click(screen.getByRole("button", { name: /^Tool failure/ }));
    expect(screen.getByRole("button", { name: /^Tool failure/ })).toHaveAttribute("aria-pressed", "true");
    expect(question).toHaveValue(customQuestion);

    const editedQuestion = "Does this edited custom failure condition apply?";
    fireEvent.change(question, { target: { value: editedQuestion } });
    expect(question).toHaveValue(editedQuestion);
    expect(screen.getByRole("button", { name: /^Tool failure/ })).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "Remove Tool failure" }));
    expect(screen.queryByRole("textbox", { name: "Question for Tool failure" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Tool failure/ })).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: /^Tool failure/ }));
    expect(screen.getByRole("button", { name: /^Tool failure/ })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Pick at least one signal to flag traces")).toBeInTheDocument();
    expect(model).toHaveValue("jev");
    expect(threshold).toHaveValue(50);
  });

  it("removes only the library signal when toggling it off beside a custom signal", async () => {
    const user = userEvent.setup();
    const customQuestion = "Does this custom failure condition apply?";
    const customConfig: SignalConfig = {
      ...saved,
      signals: [{ id: "tool_failure", name: "Tool failure", question: customQuestion }],
    };
    renderWithLens(<SignalForm saved={customConfig} />);

    const question = await screen.findByRole("textbox", { name: "Question for Tool failure" });
    const tile = screen.getByRole("button", { name: /^Tool failure/ });

    await user.click(tile);
    expect(tile).toHaveAttribute("aria-pressed", "true");
    await user.click(tile);

    expect(screen.getByRole("button", { name: /^Tool failure/ })).toHaveAttribute("aria-pressed", "false");
    expect(question).toHaveValue(customQuestion);
  });

  it("saves a custom signal as off without removing its name or question", async () => {
    const user = userEvent.setup();
    let config = saved;
    let rejectSave = true;
    const put = async (request: Request) => {
      if (rejectSave) return Response.json({ detail: "Save unavailable" }, { status: 503 });
      const next: SignalConfig = await request.json();
      config = next;
      return Response.json(next);
    };
    network.mockImplementation(async (request) =>
      request instanceof Request && request.method === "PUT"
        ? put(request)
        : Response.json({ data: [] }),
    );
    const { rerender } = renderWithLens(<SignalForm saved={config} />);
    const toggle = await screen.findByRole("switch", { name: "Apply User frustration" });
    expect(toggle).toBeChecked();
    expect(screen.getByText("Applied")).toBeVisible();

    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(screen.getByText("Off")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save signals" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save signals: Save unavailable");
    expect(config).toEqual(saved);
    expect(toggle).not.toBeChecked();

    rejectSave = false;
    await user.click(screen.getByRole("button", { name: "Save signals" }));
    expect(await screen.findByText("Saved")).toBeVisible();

    expect(config).toEqual({ ...saved, signals: [{ ...saved.signals[0], enabled: false }] });
    rerender(<SignalForm saved={config} />);
    expect(screen.getByText("Signals are off")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Question for User frustration" })).toHaveValue(
      saved.signals[0].question,
    );
    await user.click(toggle);
    expect(toggle).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Save signals" }));
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(config).toEqual(saved);
  });

  it("should distinguish model discovery errors from missing configuration and keep the draft on retry", async () => {
    const user = userEvent.setup();
    network.mockImplementation(async () => Response.json({ detail: "Model discovery unavailable" }, { status: 503 }));
    renderWithLens(<SignalForm saved={saved} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load evaluation models: Model discovery unavailable",
    );
    expect(screen.queryByText("Choose a model to start checking traces")).not.toBeInTheDocument();
    const model = screen.getByRole("combobox", { name: "Evaluation model" });
    const threshold = screen.getByRole("spinbutton", { name: "Match threshold" });
    act(() => fireEvent.change(threshold, { target: { value: "70" } }));
    expect(model).toHaveValue(saved.model);
    network.mockImplementation(async () =>
      Response.json({ data: [{ model_group: saved.model, providers: ["typesafe"], mode: "evaluation" }] }),
    );
    await user.click(screen.getByRole("button", { name: "Retry model check" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(model).toHaveValue(saved.model);
    expect(threshold).toHaveValue(70);
    expect(screen.getByRole("button", { name: "Save signals" })).toBeEnabled();
  });

  it("accepts a chat model configured for analysis as the judge", async () => {
    network.mockImplementation(async () =>
      Response.json({
        data: [
          { model_group: "jev", providers: ["typesafe"], mode: "evaluation" },
          { model_group: "long-context-chat", providers: ["openai_compatible"], mode: "chat" },
          { model_group: "embeddings", providers: ["openai"], mode: "embedding" },
        ],
      }),
    );
    renderWithLens(<SignalForm saved={{ ...saved, model: "long-context-chat" }} />);
    const threshold = await screen.findByRole("spinbutton", { name: "Match threshold" });
    await waitFor(() => expect(network).toHaveBeenCalled());
    act(() => fireEvent.change(threshold, { target: { value: "70" } }));

    expect(screen.getByRole("combobox", { name: "Evaluation model" })).toHaveValue("long-context-chat");
    await waitFor(() => expect(screen.getByRole("button", { name: "Save signals" })).toBeEnabled());
    expect(screen.queryByText(/is not in the current model list/)).not.toBeInTheDocument();
  });

  it("does not accept a model that can neither decide nor chat", async () => {
    network.mockImplementation(async () =>
      Response.json({ data: [{ model_group: "embeddings", providers: ["openai"], mode: "embedding" }] }),
    );
    renderWithLens(<SignalForm saved={{ ...saved, model: "embeddings" }} />);

    expect(
      await screen.findByText("embeddings is not in the current model list. Your selection is kept."),
    ).toBeVisible();
  });

  it("should retain a saved model that disappears from the discovered catalogue", async () => {
    network.mockImplementation(async () =>
      Response.json({ data: [{ model_group: "another-jev", providers: ["typesafe"], mode: "evaluation" }] }),
    );
    renderWithLens(<SignalForm saved={saved} />);
    expect(await screen.findByText("jev is not in the current model list. Your selection is kept.")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Evaluation model" })).toHaveValue(saved.model);
    expect(screen.getByRole("button", { name: "Save signals" })).toBeDisabled();
  });
});
