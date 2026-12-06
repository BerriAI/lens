import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "../../../../../tests/test-utils";
import { Inspector } from "../../../shared/Inspector";
import traceList from "../__fixtures__/trace_list.json";
import { AgentTracesTable, gridWidth, runCost } from "./AgentTracesTable";
import { traceKey } from "../routing";
import type { TracePage, TraceSummary } from "../types";
import { LOW_SCORE, type TraceFeedbackState } from "./useTraceFeedback";

const inList = (table: React.ReactElement) => (
  <Inspector.Root
    items={[]}
    itemKey={traceKey}
    selected={null}
    onSelectedChange={vi.fn()}
    noun="trace"
    storageKey="test"
  >
    {table}
  </Inspector.Root>
);

const renderEmpty = (rangeEmpty: boolean) => {
  const onSetUpTracing = vi.fn();
  render(
    inList(
      <AgentTracesTable
        traces={[]}
        findings={new Map()}
        isLoading={false}
        error={null}
        hasMore={false}
        onLoadMore={vi.fn()}
        rangeEmpty={rangeEmpty}
        onSetUpTracing={onSetUpTracing}
      />,
    ),
  );
  return onSetUpTracing;
};

describe("AgentTracesTable empty state", () => {
  it.each([
    { rangeEmpty: true, message: "No runs in this time range" },
    { rangeEmpty: false, message: "No runs match these filters" },
  ])("offers setup only for an empty range ($rangeEmpty)", ({ rangeEmpty, message }) => {
    const onSetUpTracing = renderEmpty(rangeEmpty);
    expect(screen.getByText(message)).toBeInTheDocument();
    if (rangeEmpty) {
      fireEvent.click(screen.getByRole("button", { name: "Connect agent" }));
      expect(onSetUpTracing).toHaveBeenCalledOnce();
    } else {
      expect(screen.queryByRole("button", { name: "Connect agent" })).not.toBeInTheDocument();
      expect(onSetUpTracing).not.toHaveBeenCalled();
    }
  });
});

describe("AgentTracesTable loading state", () => {
  it("fills the first page load with skeleton rows instead of an empty table", () => {
    render(
      inList(
        <AgentTracesTable
          traces={[]}
          findings={new Map()}
          isLoading
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          rangeEmpty
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Loading runs…");
    const placeholders = screen.getAllByTestId("runs-placeholder");
    expect(placeholders.length).toBeGreaterThanOrEqual(8);
    const columnCount = screen.getAllByRole("columnheader").length;
    expect(within(placeholders[0]).getAllByRole("cell", { hidden: true })).toHaveLength(columnCount);
    expect(screen.queryByText(/No runs/)).not.toBeInTheDocument();
  });
});

describe("AgentTracesTable virtualization", () => {
  const template = (traceList as TracePage).data[0] as TraceSummary;
  const manyRuns: TraceSummary[] = Array.from({ length: 500 }, (_, i) => ({
    ...template,
    trace_id: `trace-${i}`,
    input_preview: `question ${i}`,
  }));

  it("renders only the rows near the viewport as the list scrolls", () => {
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={manyRuns}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    expect(screen.getAllByTestId("agent-trace-row").length).toBeLessThan(50);
    expect(screen.getByText("question 0")).toBeInTheDocument();

    const scroller = screen.getByTestId("runs-table");
    scroller.scrollTop = 36 * 480;
    fireEvent.scroll(scroller);

    expect(screen.getAllByTestId("agent-trace-row").length).toBeLessThan(50);
    expect(screen.getByText("question 499")).toBeInTheDocument();
    expect(screen.queryByText("question 0")).not.toBeInTheDocument();
  });
});

describe("runCost", () => {
  it.each([
    {
      spend: 0.42,
      priced_calls: 20,
      llm_calls: 20,
      expected: { label: "$0.42", partial: null },
    },
    {
      spend: 0.38,
      priced_calls: 18,
      llm_calls: 20,
      expected: {
        label: "≥ $0.38",
        partial: { short: "18/20 priced", long: "18 of 20 calls priced" },
      },
    },
    { spend: null, priced_calls: 0, llm_calls: 20, expected: null },
    { spend: 0, priced_calls: 0, llm_calls: 0, expected: null },
  ])("prices $priced_calls of $llm_calls calls", ({ expected, ...summary }) => {
    expect(runCost(summary)).toEqual(expected);
  });
});

describe("AgentTracesTable cost cell", () => {
  const template = (traceList as TracePage).data[0] as TraceSummary;
  const costCell = (run: Partial<TraceSummary>) => {
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[{ ...template, llm_calls: 20, ...run }]}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    const costColumn = screen.getAllByRole("columnheader").findIndex((header) => header.textContent === "Cost");
    return within(screen.getByTestId("agent-trace-row")).getAllByRole("cell")[costColumn];
  };

  it("shows an exact cost when every call is priced", () => {
    expect(costCell({ spend: 0.42, priced_calls: 20 })).toHaveTextContent("$0.42");
  });

  it("marks a partial cost as a lower bound and says how many calls were priced", () => {
    const cell = costCell({ spend: 0.38, priced_calls: 18 });
    expect(cell).toHaveTextContent("≥ $0.38");
    expect(cell).toHaveTextContent("18/20 priced");
    expect(within(cell).getByTitle("18 of 20 calls priced")).toBeInTheDocument();
  });

  it("shows a dash when no call is priced", () => {
    expect(costCell({ spend: null, priced_calls: 0 })).toHaveTextContent("—");
  });
});

describe("AgentTracesTable input cell", () => {
  it("shows the whole preview on one line instead of only its first line", () => {
    const template = (traceList as TracePage).data[0] as TraceSummary;
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[
            {
              ...template,
              input_preview: "CURRENT USER REQUEST:\n\n- add feedback to Lens",
            },
          ]}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    expect(screen.getByText("CURRENT USER REQUEST: - add feedback to Lens")).toBeInTheDocument();
  });

  it("says no input was recorded instead of passing the run's model name off as its input", () => {
    const template = (traceList as TracePage).data[0] as TraceSummary;
    const run = {
      ...template,
      name: "chat openai/gpt-6-astra",
      input_preview: "",
    };
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[run]}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    expect(screen.getByText("No input recorded")).toBeInTheDocument();
    expect(screen.queryByText(run.name)).not.toBeInTheDocument();
  });
});

describe("AgentTracesTable owner cell", () => {
  const template = (traceList as TracePage).data[0] as TraceSummary;

  it.each([
    {
      alias: "Work key",
      email: "dev@example.com",
      keyLabel: "Work key",
      userLabel: "dev@example.com",
    },
    { alias: "", email: "", keyLabel: "1234567890ab", userLabel: "dev-id" },
  ])("shows $keyLabel and $userLabel once Owner is turned on", async ({ alias, email, keyLabel, userLabel }) => {
    localStorage.clear();
    const user = userEvent.setup();
    const run = {
      ...template,
      owner: {
        key_alias: alias,
        api_key_hash: "1234567890abcdef",
        user_email: email,
        user_id: "dev-id",
        team_id: "infra",
      },
    };
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[run]}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    const owner = () => screen.getAllByRole("columnheader").findIndex((cell) => cell.textContent === "Owner");
    expect(owner()).toBe(-1);
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(await screen.findByTestId("view-option-owner"));
    const index = owner();
    const cell = within(screen.getByTestId("agent-trace-row")).getAllByRole("cell")[index];
    expect(within(cell).getByText(keyLabel)).toBeVisible();
    expect(within(cell).getByText(userLabel)).toBeVisible();
    expect(within(cell).queryByText("1234567890abcdef")).not.toBeInTheDocument();
  });
});

describe("AgentTracesTable output cell", () => {
  const template = (traceList as TracePage).data[0] as TraceSummary;
  const renderRun = (run: TraceSummary) => {
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[run]}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    const index = screen.getAllByRole("columnheader").findIndex((cell) => cell.textContent === "Last Output");
    return within(screen.getByTestId("agent-trace-row")).getAllByRole("cell")[index];
  };

  it("shows the last reply on one line next to the first input", () => {
    const cell = renderRun({
      ...template,
      input_preview: "Rename the helper",
      output_preview: "Done.\n\nRenamed it",
    });
    expect(cell).toHaveTextContent("Done. Renamed it");
    expect(cell).not.toHaveTextContent("Rename the helper");
  });

  it("leaves the cell blank for a run without a recorded reply", () => {
    const { output_preview: _, ...run } = {
      ...template,
      input_preview: "Rename the helper",
      output_preview: "",
    };
    expect(renderRun(run)).toHaveTextContent(/^—$/);
  });
});

describe("AgentTracesTable last activity column", () => {
  const template = (traceList as TracePage).data[0] as TraceSummary;
  const renderRun = (run: TraceSummary, sort: "start" | "last_activity", onSortChange = vi.fn()) => {
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[run]}
          sort={sort}
          onSortChange={onSortChange}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    return onSortChange;
  };
  const cellUnder = (header: string) => {
    const index = screen.getAllByRole("columnheader").findIndex((cell) => cell.textContent?.startsWith(header));
    return within(screen.getByTestId("agent-trace-row")).getAllByRole("cell")[index];
  };

  it("shows when the latest record ended, apart from the start time", () => {
    renderRun(
      {
        ...template,
        start_time: "2026-10-03T10:00:00+00:00",
        last_activity_time: "2026-10-03T11:42:07+00:00",
      },
      "start",
    );
    expect(cellUnder("Last Activity")).toHaveTextContent(":42:07");
    expect(cellUnder("Time")).toHaveTextContent(":00:00");
  });

  it("puts Last Activity right after Time", () => {
    renderRun(template, "start");
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent ?? "");
    const time = headers.findIndex((header) => header.startsWith("Time"));
    expect(headers[time + 1]).toMatch(/^Last Activity/);
  });

  it("leaves the cell blank for a summary without the field", () => {
    const { last_activity_time: _, ...run } = {
      ...template,
      last_activity_time: "",
    };
    renderRun(run, "start");
    expect(cellUnder("Last Activity")).toBeEmptyDOMElement();
  });

  it.each([
    {
      sort: "start",
      pressed: "Time",
      other: "Last Activity",
      requested: "last_activity",
    },
    {
      sort: "last_activity",
      pressed: "Last Activity",
      other: "Time",
      requested: "start",
    },
  ] as const)(
    "marks $pressed as the sort and asks for the other on click",
    async ({ sort, pressed, other, requested }) => {
      const onSortChange = renderRun(template, sort);
      expect(screen.getByRole("button", { name: new RegExp(`^${pressed}`) })).toHaveAttribute("aria-pressed", "true");
      const otherButton = screen.getByRole("button", {
        name: new RegExp(`^${other}`),
      });
      expect(otherButton).toHaveAttribute("aria-pressed", "false");
      await userEvent.click(otherButton);
      expect(onSortChange).toHaveBeenCalledExactlyOnceWith(requested);
    },
  );
});

describe("AgentTracesTable trace ID column", () => {
  beforeEach(() => localStorage.clear());
  const template = (traceList as TracePage).data[0] as TraceSummary;
  const run = {
    ...template,
    trace_id: "0b8359ab2c99662c0f1e2d3c4b5a6978",
    input_preview: "How do I configure caching?",
  };
  const renderRun = () => {
    const onSelectedChange = vi.fn();
    renderWithProviders(
      <Inspector.Root
        items={[]}
        itemKey={traceKey}
        selected={null}
        onSelectedChange={onSelectedChange}
        noun="trace"
        storageKey="test"
      >
        <AgentTracesTable
          traces={[run]}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />
      </Inspector.Root>,
    );
    return onSelectedChange;
  };
  const cellUnder = (header: string) => {
    const index = screen.getAllByRole("columnheader").findIndex((cell) => cell.textContent === header);
    return within(screen.getByTestId("agent-trace-row")).getAllByRole("cell")[index];
  };

  const showTraceId = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(await screen.findByTestId("view-option-traceId"));
    await user.keyboard("{Escape}");
  };

  it("lets readers opt into the whole trace ID and keeps it out of the input cell", async () => {
    const user = userEvent.setup();
    renderRun();
    expect(screen.queryByRole("columnheader", { name: "Trace ID" })).not.toBeInTheDocument();
    await showTraceId(user);
    expect(cellUnder("Trace ID")).toHaveTextContent(run.trace_id);
    expect(cellUnder("First Input")).toHaveTextContent(run.input_preview);
    expect(cellUnder("First Input")).not.toHaveTextContent(run.trace_id);
  });

  it("copies the full trace ID without opening the run", async () => {
    const user = userEvent.setup();
    const onSelectedChange = renderRun();
    await showTraceId(user);
    await user.click(screen.getByRole("button", { name: "Copy trace ID" }));
    expect(await navigator.clipboard.readText()).toBe(run.trace_id);
    expect(onSelectedChange).not.toHaveBeenCalled();

    await user.click(cellUnder("First Input"));
    expect(onSelectedChange).toHaveBeenCalledTimes(1);
  });

  it("copies from the keyboard without opening the run", async () => {
    const user = userEvent.setup();
    const onSelectedChange = renderRun();
    await showTraceId(user);
    screen.getByRole("button", { name: "Copy trace ID" }).focus();
    await user.keyboard("{Enter}");
    expect(await navigator.clipboard.readText()).toBe(run.trace_id);
    expect(onSelectedChange).not.toHaveBeenCalled();
  });
});

describe("AgentTracesTable column picker", () => {
  const runs = (traceList as TracePage).data as TraceSummary[];
  const renderRuns = () =>
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={runs}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
  const headers = () => screen.getAllByRole("columnheader").map((header) => header.textContent);

  beforeEach(() => localStorage.clear());

  it("hides a column from the header picker and keeps it hidden after a remount", async () => {
    const user = userEvent.setup();
    const { unmount } = renderRuns();
    const before = headers().length;
    expect(headers()).toContain("Cost");

    await user.click(screen.getByRole("button", { name: "Columns" }));
    expect(screen.queryByTestId("view-option-time")).not.toBeInTheDocument();
    expect(screen.queryByTestId("view-option-agent")).not.toBeInTheDocument();
    expect(screen.queryByTestId("view-option-open")).not.toBeInTheDocument();
    await user.click(await screen.findByTestId("view-option-cost"));

    expect(headers()).not.toContain("Cost");
    expect(headers()).toHaveLength(before - 1);
    const [firstRow] = screen.getAllByTestId("agent-trace-row");
    expect(within(firstRow).getAllByRole("cell")).toHaveLength(before - 1);

    unmount();
    renderRuns();
    expect(headers()).not.toContain("Cost");
    expect(headers()).toHaveLength(before - 1);
  });

  it("moves a column from the header picker and keeps the order after a remount", async () => {
    const user = userEvent.setup();
    const { unmount } = renderRuns();
    const before = headers();
    const input = before.indexOf("First Input");
    expect(before[input + 1]).toBe("Last Output");

    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(await screen.findByRole("button", { name: "Move Last Output up" }));

    const moved = before.map((header, index) =>
      index === input ? "Last Output" : index === input + 1 ? "First Input" : header,
    );
    expect(headers()).toEqual(moved);

    unmount();
    renderRuns();
    expect(headers()).toEqual(moved);
  });

  it("shapes loading skeletons to the columns still visible", async () => {
    const user = userEvent.setup();
    const { unmount } = renderRuns();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(await screen.findByTestId("view-option-cost"));
    unmount();

    render(
      inList(
        <AgentTracesTable
          traces={[]}
          findings={new Map()}
          isLoading
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          rangeEmpty
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    const columnCount = screen.getAllByRole("columnheader").length;
    const [placeholder] = screen.getAllByTestId("runs-placeholder");
    expect(within(placeholder).getAllByRole("cell", { hidden: true })).toHaveLength(columnCount);
  });
});

describe("gridWidth", () => {
  it("lets the grid fill the pane while one column is fluid, reserving room for it", () => {
    const narrow = gridWidth([100, undefined, 50]);
    expect(narrow.width).toBeUndefined();
    expect(narrow.minWidth).toBeGreaterThan(150);
    expect(gridWidth([200, undefined, 50]).minWidth - narrow.minWidth).toBe(100);
  });

  it("pins the grid to the sum of the widths once every column has one", () => {
    expect(gridWidth([100, 320, 50])).toEqual({ minWidth: 470, width: 470 });
  });
});

describe("AgentTracesTable column resizing", () => {
  const runs = (traceList as TracePage).data as TraceSummary[];
  const renderRuns = () =>
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={runs}
          findings={new Map()}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
  const handle = (column: string) => screen.getByLabelText(`Resize ${column} column`);
  const widthOf = (column: string) => {
    const index = screen.getAllByRole("columnheader").findIndex((header) => header.textContent?.startsWith(column));
    return document.querySelectorAll("col")[index].style.width;
  };
  const drag = (column: string, renderedWidth: number, by: number) => {
    const header = handle(column).closest("th") as HTMLElement;
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue({
      width: renderedWidth,
    } as DOMRect);
    fireEvent.pointerDown(handle(column), {
      button: 0,
      pointerId: 1,
      clientX: 500,
    });
    fireEvent.pointerMove(handle(column), { pointerId: 1, clientX: 500 + by });
    fireEvent.pointerUp(handle(column), { pointerId: 1 });
  };

  beforeEach(() => {
    localStorage.clear();
    Element.prototype.setPointerCapture = vi.fn();
  });

  it("gives every data column a handle and none to the column picker", () => {
    renderRuns();
    const dataColumns = screen.getAllByRole("columnheader").length - 1;
    expect(screen.getAllByRole("separator", { hidden: true })).toHaveLength(dataColumns);
    expect(screen.getByRole("columnheader", { name: "Agent" })).toBeInTheDocument();
  });

  it("widens a column by the dragged distance and keeps the width after a remount", () => {
    const { unmount } = renderRuns();
    const before = widthOf("Cost");
    drag("Cost", 140, 85);
    expect(widthOf("Cost")).toBe("225px");
    expect(widthOf("Cost")).not.toBe(before);

    unmount();
    renderRuns();
    expect(widthOf("Cost")).toBe("225px");
  });

  it("sizes the fluid First Input column from the width it is rendered at", () => {
    renderRuns();
    expect(widthOf("First Input")).toBe("");
    drag("First Input", 412, -100);
    expect(widthOf("First Input")).toBe("312px");
  });

  it("stops shrinking at a minimum width instead of collapsing the column", () => {
    renderRuns();
    drag("Agent", 160, -150);
    const floor = widthOf("Agent");
    expect(parseInt(floor, 10)).toBeGreaterThan(10);
    drag("Agent", parseInt(floor, 10), -500);
    expect(widthOf("Agent")).toBe(floor);
  });

  it("ignores pointer movement that is not part of a drag", () => {
    renderRuns();
    const before = widthOf("Cost");
    fireEvent.pointerMove(handle("Cost"), { pointerId: 1, clientX: 900 });
    expect(widthOf("Cost")).toBe(before);
    drag("Cost", 80, 40);
    fireEvent.pointerMove(handle("Cost"), { pointerId: 1, clientX: 900 });
    expect(widthOf("Cost")).toBe("120px");
  });

  it("puts a column back to its default width on double-click", () => {
    renderRuns();
    const before = widthOf("Duration");
    drag("Duration", 86, 60);
    expect(widthOf("Duration")).not.toBe(before);
    fireEvent.doubleClick(handle("Duration"));
    expect(widthOf("Duration")).toBe(before);
  });

  it("falls back to the default widths when the saved widths are unreadable", () => {
    localStorage.setItem("litellm_table_column_widths_lens-traces", JSON.stringify({ cost: "wide" }));
    renderRuns();
    const fallback = widthOf("Cost");
    localStorage.clear();
    drag("Cost", 140, 0);
    fireEvent.doubleClick(handle("Cost"));
    expect(widthOf("Cost")).toBe(fallback);
  });
});

describe("AgentTracesTable signals", () => {
  const [flaggedRun, cleanRun, queuedRun] = ((traceList as TracePage).data as TraceSummary[]).slice(0, 3);
  const key = (run: TraceSummary) => run.trace_ref || run.trace_id;
  const result = (
    run: TraceSummary,
    status: "classified" | "unclassified",
    flags: { signal_id: string; name: string; score: number }[] = [],
  ) => ({
    status: "ready" as const,
    signals: {
      trace_id: run.trace_id,
      trace_ref: run.trace_ref ?? "",
      status,
      flags,
      model: "jev",
      classified_at: null,
    },
  });
  const renderTable = (showSignals: boolean, onSetUpSignals?: () => void) =>
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[flaggedRun, cleanRun, queuedRun]}
          findings={new Map()}
          signals={
            new Map([
              [
                key(flaggedRun),
                result(flaggedRun, "classified", [
                  {
                    signal_id: "user_frustration",
                    name: "User frustration",
                    score: 0.92,
                  },
                  {
                    signal_id: "repeated_request",
                    name: "Repeated request",
                    score: 0.71,
                  },
                ]),
              ],
              [key(cleanRun), result(cleanRun, "classified")],
              [key(queuedRun), result(queuedRun, "unclassified")],
            ])
          }
          showSignals={showSignals}
          signalsColumn
          onSetUpSignals={onSetUpSignals}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          rangeEmpty={false}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );

  it("flags matching runs in red and names every detected signal", () => {
    renderTable(true);
    const rows = screen.getAllByTestId("agent-trace-row");
    expect(rows.map((row) => row.hasAttribute("data-flagged"))).toEqual([true, false, false]);
    const flagged = within(rows[0]).getByRole("list", { name: "Signals" });
    expect(
      within(flagged)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["User frustration", "Repeated request"]);
    expect(flagged).toHaveAttribute("title", "Signals: User frustration (92%), Repeated request (71%)");
    expect(within(rows[1]).getByTitle("No signals detected")).toBeInTheDocument();
    expect(within(rows[2]).getByText("Checking")).toBeInTheDocument();
  });

  it("shows no signal state for a run made by Lens itself, which is never checked", () => {
    const lensRun = { ...queuedRun, agent_names: ["lens-signals"] };
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[lensRun]}
          findings={new Map()}
          signals={new Map([[key(lensRun), result(lensRun, "unclassified")]])}
          showSignals
          signalsColumn
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          rangeEmpty={false}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );
    const row = screen.getByTestId("agent-trace-row");
    expect(within(row).queryByText("Checking")).not.toBeInTheDocument();
    expect(within(row).getByTitle("Lens does not check its own model calls")).toBeInTheDocument();
  });

  it.each([[], [{ signal_id: "user_frustration", name: "Frustration", score: 0.9 }]])(
    "labels partial checks even when no signals are flagged",
    (flags) => {
      const partial = result(flaggedRun, "classified", flags);
      renderWithProviders(
        inList(
          <AgentTracesTable
            traces={[flaggedRun]}
            findings={new Map()}
            signals={new Map([[key(flaggedRun), { ...partial, signals: { ...partial.signals, partial: true } }]])}
            showSignals
            signalsColumn
            isLoading={false}
            error={null}
            hasMore={false}
            onLoadMore={vi.fn()}
            rangeEmpty={false}
            onSetUpTracing={vi.fn()}
          />,
        ),
      );
      expect(screen.getByText("Partial check")).toBeInTheDocument();
      expect(screen.queryByTitle("No signals detected")).not.toBeInTheDocument();
    },
  );

  it("keeps the signals column with a setup link until signals are configured", async () => {
    const onSetUpSignals = vi.fn();
    renderTable(false, onSetUpSignals);
    const header = screen.getByRole("columnheader", { name: /Signals/ });
    await userEvent.click(within(header).getByRole("button", { name: "Set up signals" }));
    expect(onSetUpSignals).toHaveBeenCalledOnce();
    expect(screen.getAllByTitle("Signals are not set up")).toHaveLength(3);
    expect(screen.getAllByTestId("agent-trace-row").some((row) => row.hasAttribute("data-flagged"))).toBe(false);
  });
});

describe("AgentTracesTable feedback column", () => {
  const template = (traceList as TracePage).data[0] as TraceSummary;
  const renderFeedback = (state: TraceFeedbackState) =>
    renderWithProviders(
      inList(
        <AgentTracesTable
          traces={[template]}
          findings={new Map()}
          feedback={new Map([[template.trace_ref || template.trace_id, state]])}
          isLoading={false}
          error={null}
          hasMore={false}
          onLoadMore={vi.fn()}
          onSetUpTracing={vi.fn()}
        />,
      ),
    );

  it("shows the score and flags both the score and the row when a user scored the run low", () => {
    renderFeedback({
      status: "ready",
      summary: { count: 2, average: 5.5, lowest: LOW_SCORE },
    });
    const score = screen.getByTestId("feedback-score");
    expect(score).toHaveTextContent(/^5\.5\/10$/);
    expect(score).toHaveAttribute("data-low", "true");
    expect(score).toHaveAttribute("title", `User feedback: 2 ratings, lowest ${LOW_SCORE}/10`);
    const row = screen.getByTestId("agent-trace-row");
    expect(row).toHaveAttribute("data-flagged", "true");
    expect(row).toHaveAttribute("data-low-feedback", "true");
  });

  it("shows a single user's whole-number score plainly and leaves a well scored row unflagged", () => {
    renderFeedback({
      status: "ready",
      summary: { count: 1, average: 9, lowest: LOW_SCORE + 1 },
    });
    expect(screen.getByTestId("feedback-score")).toHaveTextContent(/^9\/10$/);
    expect(screen.getByTestId("feedback-score")).not.toHaveAttribute("data-low");
    expect(screen.getByTestId("agent-trace-row")).not.toHaveAttribute("data-flagged");
  });

  it("shows a dash for a run nobody has rated", () => {
    renderFeedback({
      status: "ready",
      summary: { count: 0, average: null, lowest: null },
    });
    expect(screen.queryByTestId("feedback-score")).not.toBeInTheDocument();
    expect(screen.getByTitle("No feedback yet")).toHaveTextContent("—");
  });
});
