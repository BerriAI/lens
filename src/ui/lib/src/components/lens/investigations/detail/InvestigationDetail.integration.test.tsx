import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import {
  renderWithLens,
  stubGateway,
} from "../../../../../tests/lens-test-utils";
import { testQueryClient } from "../../../../../tests/test-utils";
import { createLensDemoData } from "../../data/demo/fixtures";
import { liveLensServices } from "../../data/LensServices";
import { recordedHistory } from "../../model/frequency";
import type { Lens } from "../../model/types";
import { InvestigationDetail } from "./InvestigationDetail";

const support = createLensDemoData().lenses[0];
const issue = support.findings.find((finding) => finding.kind === "issue")!;
const [first, ...others] = support.jobs[0].sample!.executions;
const later = Array.from({ length: 6 }, (_, index) => ({
  ...first,
  id: `later-${index}`,
  trace_id: `later-${index}`,
}));
const sampled = (id: string, executions: typeof later) => ({
  ...support.jobs[0],
  id,
  sample: { ...support.jobs[0].sample!, executions },
});
const latest = sampled("latest", later);
const earlier = sampled("earlier", [first, ...others]);
const lens: Lens = {
  ...support,
  findings: [{ ...issue, occurrences: [first.id] }],
  jobs: [latest],
};
const total = others.length + 1 + later.length;

const serve = (history: Pick<Lens, "jobs" | "findings">) =>
  stubGateway().get.mockImplementation(async (path) => {
    if (path.endsWith("/frequency")) return recordedHistory(history);
    return path.endsWith("/reviews") ? { reviews: [], reviewed: 0 } : [];
  });

const detail = (current: Lens) => {
  const intent = vi.fn();
  return (
    <InvestigationDetail
      lens={current}
      readOnly
      ready
      busy={false}
      connected
      queue={{
        api: liveLensServices("test").lens,
        lenses: [current],
        workers: [],
        onConnect: intent,
        onOpenLens: intent,
      }}
      onReviewFinding={intent}
      onEdit={intent}
      onDuplicate={intent}
      onPause={intent}
      onEnableMonitoring={intent}
      onCancelRun={intent}
      onRunNow={intent}
      onConnectWorker={intent}
    />
  );
};

const shownRate = async () => {
  const panel = await screen.findByRole("complementary", {
    name: "Finding details",
  });
  return within(panel).getByRole("region", { name: "Frequency" });
};

beforeEach(() => {
  testQueryClient.clear();
  serve({ ...lens, jobs: [earlier, latest] });
});

it.each([
  { run: "all", rate: new RegExp(`1 of ${total} traces affected`) },
  { run: "latest", rate: new RegExp(`0 of ${later.length} traces affected`) },
])(
  "measures a finding opened under run=$run against the runs that view covers",
  async ({ run, rate }) => {
    renderWithLens(detail(lens), {
      searchParams: `?run=${run}&finding=${issue.id}`,
    });
    const frequency = await shownRate();
    await waitFor(() => expect(frequency).toHaveTextContent(rate));
  },
);

it("measures again once the investigation's latest run changes, keeping the rate on screen meanwhile", async () => {
  const view = renderWithLens(detail(lens), {
    searchParams: `?run=all&finding=${issue.id}`,
  });
  const frequency = await shownRate();
  await waitFor(() =>
    expect(frequency).toHaveTextContent(`1 of ${total} traces affected`),
  );
  const next = sampled("next", [
    { ...first, id: "next-0", trace_id: "next-0" },
  ]);
  const finding = { ...issue, occurrences: [first.id, "next-0"] };
  serve({ findings: [finding], jobs: [earlier, latest, next] });
  view.rerender(detail({ ...lens, findings: [finding], jobs: [next] }));
  expect(frequency).not.toHaveTextContent("Trace rate unavailable");
  await waitFor(() =>
    expect(frequency).toHaveTextContent(`2 of ${total + 1} traces affected`),
  );
});
