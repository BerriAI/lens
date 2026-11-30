import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithLens, stubGateway } from "../../../../tests/lens-test-utils";
import { testQueryClient } from "../../../../tests/test-utils";
import { ContinuousProfiles } from "./ContinuousProfiles";
import { CategoryEditor } from "./CategoryEditor";
import type { ProfileSettingsView, Taxonomy, TaxonomyView } from "./schemas";

const models = {
  discovery: "discovery-model",
  embedding: "embedding-model",
  classification: "decision-model",
};
const active: Taxonomy = {
  taxonomy_id: "tax",
  agent: "assistant",
  version: 2,
  revision: 7,
  status: "frozen",
  tasks: [
    {
      task_id: "debug",
      name: "Debug tests",
      description: "Fix a failing test",
      inclusion_criteria: "A test failed",
      exclusion_criteria: "Adding new features",
      required_capabilities: ["vision"],
      example_trace_ids: ["trace-1"],
    },
  ],
  points: [],
  job: null,
  discovered_at: "2026-11-02T12:00:00Z",
  frozen_at: null,
  error: null,
  models: {
    distill: models.discovery,
    synthesis: models.discovery,
    embedding: models.embedding,
    decision: models.classification,
  },
  discovery: {
    start_ms: 0,
    end_ms: 86_400_000,
    requested_runs: 200,
    sampled_runs: 120,
  },
  windows: [{ start_ms: 0, end_ms: null }],
};

function serve(configured = false) {
  const proxy = stubGateway();
  const server: { settings: ProfileSettingsView; taxonomy: TaxonomyView } = {
    settings: {
      settings: {
        agent: "assistant",
        models,
        revision: 4,
        enabled: configured,
        updated_at: null,
        automation: configured ? { start_ms: 1000 } : null,
      },
      defaults: models,
      options: {
        discovery: [models.discovery],
        embedding: [models.embedding],
        classification: [models.classification],
      },
      can_write: true,
    },
    taxonomy: {
      active: configured ? active : null,
      taxonomy: null,
      can_write: true,
      discovery_available: configured,
    },
  };
  proxy.get.mockImplementation(async (path) => {
    if (path === "/lens/profiles/settings") return server.settings;
    if (path === "/lens/profiles/taxonomy") return server.taxonomy;
    throw new Error(`Unexpected ${path}`);
  });
  proxy.post.mockImplementation(async (path) => {
    if (path === "/lens/profiles/discovery/preview") return { eligible_runs: 0, sample_runs: 0, previews: [] };
    if (path === "/lens/profiles/start") {
      server.settings.settings = {
        ...server.settings.settings,
        enabled: true,
        automation: { start_ms: 1000 },
        revision: server.settings.settings.revision + 1,
      };
      return server.taxonomy;
    }
    throw new Error(`Unexpected ${path}`);
  });
  proxy.put.mockImplementation(async (path) => {
    if (path === "/lens/profiles/categories") return server.taxonomy;
    server.settings.settings = {
      ...server.settings.settings,
      enabled: false,
      revision: server.settings.settings.revision + 1,
    };
    return server.settings.settings;
  });
  return { proxy, server };
}

beforeEach(() => testQueryClient.clear());
afterEach(() => vi.restoreAllMocks());

it("starts from three saved model choices without requiring traffic or a separate activation", async () => {
  const { proxy } = serve();
  const onConfiguring = vi.fn();
  renderWithLens(<ContinuousProfiles agent="assistant" window={{ startMs: 0, endMs: 1 }} configuring onConfiguring={onConfiguring} />);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Start classifying" }));
  await waitFor(() =>
    expect(proxy.post).toHaveBeenCalledWith(
      "/lens/profiles/start",
      expect.objectContaining({
        body: expect.objectContaining({
          agent: "assistant",
          revision: 4,
          models,
          reclassify: false,
          start_ms: expect.any(Number),
        }),
      }),
    ),
  );
  expect(await screen.findByText(/Waiting for traffic/)).toBeVisible();
  expect(onConfiguring).toHaveBeenCalledWith(false);
  expect(proxy.post).not.toHaveBeenCalledWith("/lens/profiles/taxonomy/activate", expect.anything());
});

it("pauses and resumes without requesting a reset or reclassification", async () => {
  const { proxy } = serve(true);
  const user = userEvent.setup();
  renderWithLens(<ContinuousProfiles agent="assistant" window={{ startMs: 0, endMs: 1 }} configuring={false} onConfiguring={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "Pause" }));
  expect(await screen.findByText("Task discovery paused")).toBeVisible();
  expect(screen.getByRole("button", { name: "Edit categories" })).toBeVisible();
  expect(proxy.put).toHaveBeenCalledWith(
    "/lens/profiles/settings",
    expect.objectContaining({
      body: { agent: "assistant", revision: 4, models, enabled: false },
    }),
  );
  await user.click(screen.getByRole("button", { name: "Resume" }));
  expect(await screen.findByText("Classifying incoming runs")).toBeVisible();
  expect(proxy.post).toHaveBeenCalledWith(
    "/lens/profiles/start",
    expect.objectContaining({
      body: { agent: "assistant", revision: 5, models, start_ms: 1000 },
    }),
  );
});

it("keeps discovery evidence and advanced controls reachable", async () => {
  serve(true);
  renderWithLens(<ContinuousProfiles agent="assistant" window={{ startMs: 0, endMs: 86_400_000 }} configuring onConfiguring={vi.fn()} />);
  expect(await screen.findByText(/from 120 runs/)).toBeVisible();
  await userEvent.setup().click(
    screen.getByRole("button", {
      name: "Discovery details and advanced controls",
    }),
  );
  expect(await screen.findByLabelText("Sample size")).toBeVisible();
  expect(screen.getByLabelText("From")).toBeVisible();
  expect(screen.getByRole("button", { name: "Rediscover categories" })).toBeVisible();
});

it("preserves matching rules and examples when editing a description", async () => {
  const { proxy } = serve(true);
  renderWithLens(<CategoryEditor agent="assistant" active={active} canWrite open onOpenChange={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("Description"), {
    target: { value: "Fix a broken integration test" },
  });
  await userEvent.setup().click(screen.getByRole("button", { name: "Save categories" }));
  await waitFor(() =>
    expect(proxy.put).toHaveBeenCalledWith(
      "/lens/profiles/categories",
      expect.objectContaining({
        body: {
          agent: "assistant",
          revision: 7,
          tasks: [
            {
              ...active.tasks[0],
              description: "Fix a broken integration test",
            },
          ],
        },
      }),
    ),
  );
});

it("keeps a stale category draft after a background refresh and refuses to overwrite newer edits", async () => {
  const { proxy, server } = serve(true);
  const latest = {
    ...active,
    revision: active.revision + 1,
    tasks: [{ ...active.tasks[0], description: "Another administrator changed the description" }],
  };
  const setOpen = vi.fn();
  const editor = (taxonomy: Taxonomy, open: boolean) => (
    <CategoryEditor agent="assistant" active={taxonomy} canWrite open={open} onOpenChange={setOpen} />
  );
  proxy.put.mockImplementation(async (_path, request) => {
    if ((request?.body as { revision: number }).revision !== latest.revision) {
      throw new Error("The taxonomy has changed");
    }
    return server.taxonomy;
  });
  const user = userEvent.setup();
  const view = renderWithLens(editor(active, true));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Rename locally" } });
  server.taxonomy.active = latest;
  view.rerender(editor(latest, true));

  await user.click(screen.getByRole("button", { name: "Save categories" }));
  expect(await screen.findByText(/The taxonomy has changed/)).toBeVisible();
  expect(screen.getByLabelText("Name")).toHaveValue("Rename locally");
  expect(setOpen).not.toHaveBeenCalled();

  view.rerender(editor(latest, false));
  view.rerender(editor(latest, true));
  expect(await screen.findByLabelText("Description")).toHaveValue(latest.tasks[0].description);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Rename locally" } });
  await user.click(screen.getByRole("button", { name: "Save categories" }));
  await waitFor(() => expect(setOpen).toHaveBeenCalledWith(false));
});

it("explains the administrator requirement when saved setup is forbidden", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({ detail: "Forbidden" }, { status: 403 })));
  renderWithLens(<ContinuousProfiles agent="assistant" window={{ startMs: 0, endMs: 1 }} configuring={false} onConfiguring={vi.fn()} />);
  expect(await screen.findByText("Task discovery is managed by your Lens administrator.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
});

it("clears a pending merge when removing a category changes the available targets", async () => {
  const { proxy } = serve(true);
  const tasks = [
    active.tasks[0],
    { ...active.tasks[0], task_id: "research", name: "Research", description: "Research a topic" },
    { ...active.tasks[0], task_id: "draft", name: "Draft", description: "Draft a reply" },
  ];
  const user = userEvent.setup();
  renderWithLens(<CategoryEditor agent="assistant" active={{ ...active, tasks }} canWrite open onOpenChange={vi.fn()} />);
  await user.selectOptions(screen.getByRole("combobox", { name: "Merge Debug tests into" }), "2");
  await user.click(screen.getAllByRole("button", { name: "Remove" })[1]);
  expect(screen.getByRole("combobox", { name: "Merge Debug tests into" })).toHaveValue("");
  expect(screen.getAllByRole("button", { name: "Merge", exact: true })[0]).toBeDisabled();
  await user.selectOptions(screen.getByRole("combobox", { name: "Merge Debug tests into" }), "1");
  await user.click(screen.getAllByRole("button", { name: "Merge", exact: true })[0]);
  await user.click(screen.getByRole("button", { name: "Save categories" }));
  await waitFor(() =>
    expect(proxy.put).toHaveBeenCalledWith(
      "/lens/profiles/categories",
      expect.objectContaining({
        body: {
          agent: "assistant",
          revision: 7,
          tasks: [
            {
              ...tasks[2],
              description: "Draft a reply Fix a failing test",
              inclusion_criteria: "A test failed OR A test failed",
              exclusion_criteria: "Adding new features; Adding new features",
            },
          ],
        },
      }),
    ),
  );
});
