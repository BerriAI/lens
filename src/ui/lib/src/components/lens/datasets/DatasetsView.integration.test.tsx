import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testQueryClient } from "../../../../tests/test-utils";
import {
  readRequest,
  renderWithLens,
  stubGateway,
  type GatewayRequest,
} from "../../../../tests/lens-test-utils";
import { DatasetsView } from "./DatasetsView";
import { datasetKeys } from "./api";
import type { Dataset, DatasetCase, DatasetSummary } from "./types";

vi.mock("../../../lib/http/requests", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/http/requests")>()),
  proxyBaseUrl: "",
  getProxyBaseUrl: () => "",
}));

const refundCase: DatasetCase = {
  id: "case-refund",
  messages: [
    {
      role: "user",
      content: "Can I get a refund for order 42?",
      name: "",
      tool_calls: [],
    },
    {
      role: "assistant",
      content: "",
      name: "",
      tool_calls: [{ name: "lookup_order", arguments: '{"id": 42}' }],
    },
  ],
  reply: "I issued the refund.",
  tool_calls: [{ name: "issue_refund", arguments: '{"order": 42}' }],
  expected: "",
  included: true,
  source: {
    trace_id: "trace-1",
    trace_ref: "",
    span_id: "span-1",
    finding_id: "",
    lens_id: "",
  },
  agent_version: "",
};
const shippingCase: DatasetCase = {
  ...refundCase,
  id: "case-shipping",
  messages: [
    { role: "user", content: "Where is my package?", name: "", tool_calls: [] },
  ],
  reply: "It ships tomorrow.",
  tool_calls: [],
  source: { ...refundCase.source, trace_id: "trace-2", span_id: "" },
};
const revisionOne: Dataset = {
  id: "ds-1",
  name: "Refund agent regressions",
  agent_name: "refund-agent",
  team_id: "",
  created_at: "2026-10-01T10:00:00Z",
  revision: 1,
  created_by: "admin",
  cases: [refundCase],
};
const revisionTwo: Dataset = {
  ...revisionOne,
  revision: 2,
  cases: [
    { ...refundCase, expected: "Refunds above $40 need approval" },
    shippingCase,
  ],
};
const revisionThree: Dataset = {
  ...revisionTwo,
  revision: 3,
  cases: [{ ...revisionTwo.cases[0], included: false }, shippingCase],
};
const summary: DatasetSummary = {
  id: revisionTwo.id,
  name: revisionTwo.name,
  agent_name: revisionTwo.agent_name,
  revision: revisionTwo.revision,
  case_count: revisionTwo.cases.length,
  updated_at: "2026-10-02T10:00:00Z",
};

let proxy = stubGateway();

const serveDatasets = (path: string, request: GatewayRequest) => {
  if (path === "/lens/admin/datasets") return [summary];
  if (path !== `/lens/admin/datasets/${revisionTwo.id}`)
    throw new Error(`unexpected GET ${path}`);
  return request.query.revision === "1" ? revisionOne : revisionTwo;
};

const savedBodies = () =>
  proxy.post.mock.calls
    .filter(
      ([path]) => path === `/lens/admin/datasets/${revisionTwo.id}/revisions`,
    )
    .map(([, request]) => request.body);

async function editExpectedAnswer() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("row", { name: "Case 1" }));
  const expected = screen.getByRole("textbox", { name: "Expected" });
  fireEvent.change(expected, { target: { value: "My unsaved answer" } });
  return user;
}

async function refreshDatasets() {
  await act(() =>
    testQueryClient.invalidateQueries({ queryKey: datasetKeys.details() }),
  );
}

beforeEach(() => {
  testQueryClient.clear();
  proxy = stubGateway();
  proxy.get.mockImplementation(serveDatasets);
});

describe("DatasetsView", () => {
  it("retries an atomic upload with the same key and opens its saved cases", async () => {
    const user = userEvent.setup();
    const exported = JSON.stringify(shippingCase);
    const initial = { ...revisionOne, cases: [], revision: 0 };
    const saved = { ...initial, cases: [shippingCase], revision: 1 };
    let attempts = 0;
    proxy.post.mockImplementation((path, request) => {
      if (path === "/lens/admin/datasets/build") {
        expect(request.body).toEqual({
          sources: [{ kind: "text", text: exported }],
          dataset_id: "",
        });
        return { cases: [shippingCase], skipped: [] };
      }
      expect(path).toBe("/lens/admin/datasets");
      expect(request.body).toEqual({
        name: summary.name,
        agent_name: "",
        cases: [shippingCase],
        upload_id: expect.any(String),
      });
      if (++attempts === 1) throw new Error("Storage unavailable");
      return saved;
    });
    proxy.get.mockImplementation((path) =>
      path === "/lens/admin/datasets" ? [] : attempts === 1 ? initial : saved,
    );
    renderWithLens(<DatasetsView />, { searchParams: "?tab=datasets" });
    await user.click(screen.getByRole("button", { name: "Upload dataset" }));
    const dialog = within(screen.getByRole("dialog"));
    await user.upload(
      dialog.getByLabelText("Dataset file"),
      new File([exported], `${summary.name}.jsonl`),
    );
    expect(dialog.getByRole("textbox", { name: "Dataset name" })).toHaveValue(
      summary.name,
    );
    await user.click(
      dialog.getByRole("button", { name: "Upload", exact: true }),
    );
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Storage unavailable",
    );
    await user.click(dialog.getByRole("button", { name: "Upload" }));
    expect(
      await screen.findByRole("heading", { name: summary.name }),
    ).toBeVisible();
    expect(screen.getByRole("row", { name: "Case 1" })).toHaveTextContent(
      "Where is my package?",
    );
    const uploads = proxy.post.mock.calls
      .filter(([path]) => path === "/lens/admin/datasets")
      .map(([, request]) => request.body);
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toEqual(uploads[0]);
    expect(savedBodies()).toHaveLength(0);
  });

  it("keeps dataset upload out of read-only workspaces", async () => {
    renderWithLens(<DatasetsView readOnly />, {
      searchParams: "?tab=datasets",
    });
    expect(
      await screen.findByRole("row", { name: summary.name }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Upload dataset" }),
    ).not.toBeInTheDocument();
  });

  it("lists datasets and opens one from the list", async () => {
    const user = userEvent.setup();
    renderWithLens(<DatasetsView />, { searchParams: "?tab=datasets" });

    const row = await screen.findByRole("row", {
      name: /Refund agent regressions/,
    });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual([`${summary.name}refund-agent`, "2", "2", ""]);
    await user.click(row);

    expect(
      await screen.findByRole("heading", { name: summary.name }),
    ).toBeInTheDocument();
    const first = screen.getByRole("row", { name: "Case 1" });
    expect(
      within(first)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual([
      "",
      "user: Can I get a refund for order 42?I issued the refund.",
      "2",
    ]);

    await user.click(first);
    const panel = await screen.findByRole("complementary", {
      name: "Case details",
    });
    expect(
      within(panel).getByRole("heading", {
        name: `Case #case-ref @ ${summary.name}`,
      }),
    ).toBeInTheDocument();
    const input = within(panel).getByRole("region", { name: "Input" });
    expect(input).toHaveTextContent("Can I get a refund for order 42?");
    expect(within(input).getByText("lookup_order")).toBeInTheDocument();
    const output = within(panel).getByRole("region", { name: "Output" });
    expect(output).toHaveTextContent("I issued the refund.");
    expect(within(output).getByText("issue_refund")).toBeInTheDocument();
    expect(
      within(panel).getByRole("textbox", { name: "Expected" }),
    ).toHaveValue("Refunds above $40 need approval");
  });

  it("saves a typed case without a trace, preserving earlier cases and opening the new one", async () => {
    const user = userEvent.setup();
    const input =
      "Can I change the shipping address?\nThe order is still pending.";
    const expected = "Ask for the new address.";
    const typed = {
      ...shippingCase,
      id: "manual-case",
      messages: [{ ...shippingCase.messages[0], content: input }],
      reply: "",
      expected,
      source: { ...shippingCase.source, trace_id: "" },
    };
    const saved = {
      ...revisionTwo,
      revision: 3,
      cases: [...revisionTwo.cases, typed],
    };
    proxy.post.mockImplementation((path) => {
      if (path === "/lens/admin/datasets/build")
        return { cases: [typed], skipped: [] };
      proxy.get.mockReturnValue(saved);
      return saved;
    });
    renderWithLens(<DatasetsView />, {
      searchParams: "?tab=datasets&dataset=ds-1",
    });

    await user.click(await screen.findByRole("button", { name: "Add case" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("button", { name: "Save case" })).toBeDisabled();
    fireEvent.change(dialog.getByRole("textbox", { name: "Input" }), {
      target: { value: input },
    });
    fireEvent.change(dialog.getByRole("textbox", { name: /Expected answer/ }), {
      target: { value: expected },
    });
    await user.click(dialog.getByRole("button", { name: "Save case" }));

    expect(proxy.post.mock.calls[0][1].body).toEqual({
      dataset_id: revisionTwo.id,
      sources: [
        {
          kind: "text",
          text: JSON.stringify({
            messages: [{ role: "user", content: input }],
            expected,
          }),
        },
      ],
    });
    expect(savedBodies()).toEqual([{ base_revision: 2, cases: saved.cases }]);
    const panel = within(
      await screen.findByRole("complementary", { name: "Case details" }),
    );
    expect(panel.getByRole("textbox", { name: "Expected" })).toHaveValue(
      expected,
    );
    expect(panel.getByRole("region", { name: "Input" })).toHaveTextContent(
      "Can I change the shipping address?",
    );
  });

  it("retains the typed input when the builder finds it in the dataset", async () => {
    const user = userEvent.setup();
    proxy.post.mockResolvedValue({
      cases: [],
      skipped: [{ source: refundCase.source, reason: "duplicate" }],
    });
    renderWithLens(<DatasetsView />, {
      searchParams: "?tab=datasets&dataset=ds-1",
    });
    await user.click(await screen.findByRole("button", { name: "Add case" }));
    const dialog = within(screen.getByRole("dialog"));
    const input = dialog.getByRole("textbox", { name: "Input" });
    fireEvent.change(input, { target: { value: "Where is my package?" } });
    await user.click(dialog.getByRole("button", { name: "Save case" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Already in the dataset",
    );
    expect(input).toHaveValue("Where is my package?");
    expect(savedBodies()).toHaveLength(0);
  });

  it("shows an empty state when there are no datasets", async () => {
    proxy.get.mockResolvedValue([]);
    renderWithLens(<DatasetsView />, { searchParams: "?tab=datasets" });

    expect(
      await screen.findByText("Save your first test case"),
    ).toBeInTheDocument();
  });

  it("saves an edited expected answer and an unticked case as the next revision", async () => {
    const user = userEvent.setup();
    proxy.post.mockResolvedValue({ ...revisionTwo, revision: 3 });
    renderWithLens(<DatasetsView />, {
      searchParams: `?tab=datasets&dataset=${revisionTwo.id}`,
    });

    await user.click(await screen.findByRole("row", { name: "Case 1" }));
    const save = screen.getByRole("button", { name: "Save as revision 3" });
    expect(save).toBeDisabled();
    const panel = await screen.findByRole("complementary", {
      name: "Case details",
    });
    fireEvent.change(within(panel).getByRole("textbox", { name: "Expected" }), {
      target: { value: "Refunds need approval" },
    });
    await user.click(screen.getByRole("checkbox", { name: "Include case 2" }));
    expect(screen.getByRole("contentinfo")).toHaveTextContent(
      "2 cases · 1 included",
    );
    await user.click(save);

    await vi.waitFor(() => expect(savedBodies()).toHaveLength(1));
    expect(savedBodies()[0]).toEqual({
      base_revision: 2,
      cases: [
        { ...refundCase, expected: "Refunds need approval" },
        { ...shippingCase, included: false },
      ],
    });
  });

  it("preserves a draft across refresh and applies only edited fields to the newer revision", async () => {
    renderWithLens(<DatasetsView />, {
      searchParams: `?tab=datasets&dataset=${revisionTwo.id}`,
    });
    const user = await editExpectedAnswer();
    const included = screen.getByRole("checkbox", { name: "Include case 1" });
    await user.click(included);
    await user.click(included);
    proxy.get.mockReturnValue(revisionThree);
    await refreshDatasets();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Someone saved a newer revision",
    );
    expect(screen.getByRole("textbox", { name: "Expected" })).toHaveValue(
      "My unsaved answer",
    );
    expect(
      screen.getByRole("button", { name: /Save as revision/ }),
    ).toBeDisabled();
    await user.click(
      screen.getByRole("button", { name: "Apply draft to latest" }),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: "Include case 1" }),
    ).not.toBeChecked();

    const cases = [
      { ...revisionThree.cases[0], expected: "My unsaved answer" },
      shippingCase,
    ];
    proxy.post.mockImplementation(() => {
      const saved = { ...revisionThree, revision: 4, cases };
      proxy.get.mockReturnValue(saved);
      return saved;
    });
    await user.click(
      screen.getByRole("button", { name: "Save as revision 4" }),
    );
    expect(
      await screen.findByRole("button", { name: "Save as revision 5" }),
    ).toBeDisabled();
    expect(savedBodies()).toEqual([{ base_revision: 3, cases }]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("preserves the draft after a stale write and refetch until the user discards it", async () => {
    const gateway = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if ((await readRequest(input, init)).method !== "POST")
        return gateway(input, init);
      proxy.get.mockReturnValue(revisionThree);
      return Response.json(
        { detail: "Dataset changed, reload" },
        { status: 409 },
      );
    });
    renderWithLens(<DatasetsView />, {
      searchParams: `?tab=datasets&dataset=${revisionTwo.id}`,
    });

    const user = await editExpectedAnswer();
    await user.click(screen.getByRole("button", { name: "Close case (Esc)" }));
    await user.click(
      screen.getByRole("button", { name: "Save as revision 3" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Someone saved a newer revision",
    );
    await user.click(screen.getByRole("row", { name: "Case 1" }));
    const panel = within(
      screen.getByRole("complementary", { name: "Case details" }),
    );
    expect(panel.getByRole("alert")).toHaveTextContent(
      "replaces changes to the same fields",
    );
    expect(panel.getByRole("textbox", { name: "Expected" })).toHaveValue(
      "My unsaved answer",
    );
    expect(
      screen.getByRole("button", { name: "Apply draft to latest" }),
    ).toBeEnabled();
    await user.click(panel.getByRole("button", { name: "Discard draft" }));
    expect(
      screen.getByRole("button", { name: "Save as revision 4" }),
    ).toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(panel.getByRole("textbox", { name: "Expected" })).toHaveValue(
      revisionThree.cases[0].expected,
    );
  });

  it("does not lose a draft when the latest revision has removed its case", async () => {
    renderWithLens(<DatasetsView />, {
      searchParams: `?tab=datasets&dataset=${revisionTwo.id}`,
    });
    await editExpectedAnswer();
    proxy.get.mockReturnValue({ ...revisionThree, cases: [shippingCase] });
    await refreshDatasets();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "an edited case is missing from the latest revision",
    );
    expect(screen.getByRole("textbox", { name: "Expected" })).toHaveValue(
      "My unsaved answer",
    );
    expect(
      screen.getByRole("button", { name: "Apply draft to latest" }),
    ).toBeDisabled();
  });

  it("shows an older revision's content read-only when picked", async () => {
    const user = userEvent.setup();
    renderWithLens(<DatasetsView />, {
      searchParams: `?tab=datasets&dataset=${revisionTwo.id}`,
    });

    await screen.findByRole("row", { name: "Case 2" });
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Revision" }),
      "1",
    );

    expect(
      await screen.findByText(
        "Revision 1 is read-only. Switch to the latest revision to make changes.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("row", { name: "Case 2" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: "Include case 1" }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.queryByRole("button", { name: /Save as revision/ }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("row", { name: "Case 1" }));
    const panel = await screen.findByRole("complementary", {
      name: "Case details",
    });
    expect(
      within(panel).getByRole("region", { name: "Expected" }),
    ).toHaveTextContent("Not set");
    expect(within(panel).queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      within(panel).getByRole("switch", { name: "Included" }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("exports the viewed revision as JSONL with the auth header", async () => {
    const user = userEvent.setup();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:dataset");
    vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockReturnValue(undefined);
    renderWithLens(<DatasetsView />, {
      accessToken: "sk-admin",
      searchParams: `?tab=datasets&dataset=${revisionTwo.id}&revision=1`,
    });

    await screen.findByText(/Revision 1 is read-only/);
    await user.click(screen.getByRole("button", { name: "Export JSONL" }));

    await vi.waitFor(() =>
      expect(proxy.get).toHaveBeenCalledWith(
        `/lens/admin/datasets/${revisionTwo.id}/export`,
        expect.objectContaining({
          query: { revision: "1" },
          authorization: "Bearer sk-admin",
        }),
      ),
    );
  });
});
