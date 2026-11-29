"use client";

import { useQuery } from "@tanstack/react-query";
import { ScanLine } from "lucide-react";
import { Inspector, useInspector } from "../../shared/Inspector";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { useNow } from "../../../hooks/useNow";
import { formatActivityTimestamp } from "../../../utils/activityTimestamp";
import { useLensApi } from "../data/LensServices";
import { useLensUpdate } from "../data/mutations";
import { lensQueries } from "../data/queries";
import { agoLabel } from "../model/format";
import { percentLabel, type FindingSource } from "../model/frequency";
import {
  ALL_AGENTS,
  filterInbox,
  findingKey,
  inboxAgents,
  inboxFinding,
  inboxRows,
  inboxSampledRuns,
  type InboxRow,
  type Priority,
} from "../model/inbox";
import type { Finding } from "../model/types";
import { useEvidenceRoute, useInboxFilters, useIssueRoute } from "../route";
import { FINDING_PANEL_WIDTH_KEY } from "../storage";
import { LensPageHeader } from "../ui/LensPageHeader";
import { useFindingFrequency } from "../hooks/useFindingFrequency";
import { useWorkerConnected } from "../hooks/useWorkerConnected";
import { AutomaticAnalysis } from "./AutomaticAnalysis";
import { EvidenceView } from "./Evidence";
import { FindingDetails } from "./FindingDetails";
import { LoadingState } from "../../shared/LoadingState";
import { InvestigationError } from "./InvestigationStates";
import { PRIORITY_LABEL, PRIORITY_ORDER, PriorityDot } from "./PriorityMark";
import { isFindingUnread, useFindingReadState, useMarkFindingsRead } from "../model/readFindings";

const PRIORITIES: { value: Priority | "all"; label: string }[] = [
  { value: "all", label: "All priorities" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

function FilterSelect<T extends string>({
  label,
  value,
  items,
  onChange,
}: {
  label: string;
  value: T;
  items: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <Select items={items} value={value} onValueChange={(next: T | null) => next !== null && onChange(next)}>
      <SelectTrigger
        size="sm"
        className="h-8 min-w-0 flex-1 bg-background text-xs shadow-none hover:bg-muted"
        aria-label={label}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const frequencySources = (row: InboxRow): FindingSource[] =>
  row.sources.map(({ lens, finding }) => ({ lensId: lens.id, finding }));

function FindingRow({ row, now, unread }: { row: InboxRow; now: number; unread: boolean }) {
  const frequency = useFindingFrequency(frequencySources(row));
  const percent = percentLabel(frequency.affected, frequency.total);
  return (
    <Inspector.Row
      item={row}
      render={
        <div
          role="row"
          tabIndex={0}
          aria-label={row.title}
          className="mx-2 block cursor-pointer space-y-1.5 rounded-md border border-transparent px-3 py-3 transition-colors duration-150 outline-none hover:border-border hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=selected]:border-border data-[state=selected]:bg-trace-row-selected"
        />
      }
    >
      <div role="gridcell" className="line-clamp-2 text-[13px] leading-5 font-medium text-pretty text-foreground">
        {unread && <span className="mr-1.5 inline-block size-1.5 rounded-full bg-primary" aria-label="Unread" />}
        {row.title}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="tabular-nums" title={formatActivityTimestamp(row.lastSeen)}>
          {agoLabel(Date.parse(row.lastSeen), now)}
        </span>
        <span
          className="whitespace-nowrap text-foreground/75 tabular-nums"
          title={`${row.runs} affected ${row.runs === 1 ? "trace" : "traces"} across ${row.sources.map(({ lens }) => lens.settings.name).join(", ")}`}
        >
          {percent ? `${percent} affected` : `${row.runs} ${row.runs === 1 ? "trace" : "traces"}`}
        </span>
      </div>
    </Inspector.Row>
  );
}

function FindingList({
  rows,
  now,
  read,
}: {
  rows: readonly InboxRow[];
  now: number;
  read: Readonly<Record<string, string>>;
}) {
  const groups = PRIORITY_ORDER.map((priority) => ({
    priority,
    rows: rows.filter((row) => row.priority === priority),
  })).filter((group) => group.rows.length > 0);
  return (
    <div role="grid" aria-label="Findings" className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2">
      {groups.map((group) => (
        <div role="rowgroup" key={group.priority} aria-label={`${PRIORITY_LABEL[group.priority]} priority findings`}>
          <div
            role="row"
            className="sticky top-0 z-raised flex items-center gap-2 border-b bg-background px-4 py-2 text-xs font-medium text-muted-foreground"
          >
            <PriorityDot priority={group.priority} />
            <span role="columnheader">{PRIORITY_LABEL[group.priority]} priority</span>
            <span className="ml-auto rounded border bg-muted/30 px-1.5 tabular-nums">{group.rows.length}</span>
          </div>
          <div className="space-y-1 py-2">
            {group.rows.map((row) => (
              <FindingRow key={row.key} row={row} now={now} unread={isFindingUnread(row, read)} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function InboxDetail({
  row,
  readOnly,
  busy,
  onReview,
}: {
  row: InboxRow;
  readOnly: boolean;
  busy: boolean;
  onReview: (row: InboxRow, status: Finding["status"], reason: string) => void;
}) {
  const { close } = useInspector<InboxRow>();
  const frequency = useFindingFrequency(frequencySources(row));
  useMarkFindingsRead(row.sources);
  const { evidence, setEvidence } = useEvidenceRoute();
  const owner = row.sources.find(
    ({ finding }) =>
      finding.evidence.some((quote) => quote.execution_id === evidence?.id) ||
      finding.occurrences.includes(evidence?.id ?? ""),
  );
  const showingEvidence = evidence !== null && owner !== undefined;
  return (
    <>
      <div hidden={showingEvidence} className={showingEvidence ? undefined : "flex min-h-0 flex-1 flex-col"}>
        <FindingDetails
          key={row.key}
          finding={inboxFinding(row)}
          agents={row.agents}
          sampledRuns={inboxSampledRuns(row)}
          frequency={frequency}
          readOnly={readOnly}
          busy={busy}
          onOpenEvidence={setEvidence}
          onReview={(status, reason) => onReview(row, status, reason)}
          onClose={close}
        />
      </div>
      {evidence && owner && (
        <EvidenceView
          lensId={owner.lens.id}
          evidence={evidence}
          backLabel="Back to finding"
          onBack={() => setEvidence(null)}
        />
      )}
    </>
  );
}

export function FindingsView({
  agent = "",
  readOnly = false,
  pageAgentFilter = false,
}: {
  agent?: string;
  readOnly?: boolean;
  pageAgentFilter?: boolean;
}) {
  const api = useLensApi();
  const list = useQuery({ ...lensQueries.list(api), refetchInterval: 15_000 });
  const update = useLensUpdate();
  const { issueKey, setIssueKey } = useIssueRoute();
  const filters = useInboxFilters();
  const now = useNow(30000);
  const [read] = useFindingReadState();
  const all = filterInbox(inboxRows(list.data?.lenses ?? []), {
    agent: agent || ALL_AGENTS,
    priority: "all",
  });
  const scopedAgent = agent || (pageAgentFilter ? ALL_AGENTS : filters.agent);
  const rows = filterInbox(all, { ...filters, agent: scopedAgent });
  const selected =
    all.find((row) => row.sources.some(({ lens, finding }) => findingKey(lens, finding) === issueKey)) ?? null;
  const agents = [
    { value: ALL_AGENTS, label: "All agents" },
    ...inboxAgents(all).map((agent) => ({ value: agent, label: agent })),
  ];
  const review = (row: InboxRow, status: Finding["status"], reason: string) => {
    update.mutate(
      async (api) => {
        const results = await Promise.allSettled(
          row.sources.map(({ lens, finding }) => api.reviewFinding(lens.id, finding.id, status, reason)),
        );
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      },
      { onSuccess: () => setIssueKey(null) },
    );
  };
  const connected = useWorkerConnected(list.data?.workers);
  if (list.isPending)
    return <LoadingState title="Loading findings…" description="Fetching findings and analysis status." />;
  return (
    <Inspector.Root
      items={rows}
      itemKey={(row) => row.key}
      selected={selected}
      onSelectedChange={(row) => setIssueKey(row?.key ?? null)}
      noun="finding"
      storageKey={FINDING_PANEL_WIDTH_KEY}
    >
      <div className="@container/findings flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
        <LensPageHeader
          page="findings"
          title="Findings"
          description={
            agent
              ? "Issues and improvements from this agent’s traces. Open a finding to mark it read. New evidence makes it unread again. Read state is saved in this browser."
              : "Issues and improvements across your agents. Open a finding to mark it read. New evidence makes it unread again. Read state is saved in this browser."
          }
        />
        <AutomaticAnalysis
          agent={scopedAgent === ALL_AGENTS ? "" : scopedAgent}
          lenses={list.data?.lenses ?? []}
          investigator={list.data?.investigator}
          readOnly={readOnly}
          ready={connected}
        />
        {(list.error || update.error) && (
          <InvestigationError
            message={(list.error ?? update.error)!.message}
            refresh={() => {
              update.reset();
              void list.refetch();
            }}
          />
        )}
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <section
              aria-label="Findings list"
              className={`flex min-h-0 w-full flex-col border-r @3xl/findings:w-72 @3xl/findings:shrink-0 @5xl/findings:w-80 ${selected ? "hidden @3xl/findings:flex" : "flex"}`}
            >
              <div className="lens-toolbar flex shrink-0 items-center gap-2 border-b px-3 py-2">
                {!agent && !pageAgentFilter && (
                  <FilterSelect
                    label="Filter by agent"
                    value={filters.agent}
                    items={agents}
                    onChange={filters.setAgent}
                  />
                )}
                <FilterSelect
                  label="Filter by priority"
                  value={filters.priority}
                  items={PRIORITIES}
                  onChange={filters.setPriority}
                />
              </div>
              <FindingList rows={rows} now={now} read={read} />
              {!rows.length && !list.error && (
                <p className="lens-empty-state px-4 py-16 text-center text-xs leading-6 text-muted-foreground">
                  {all.length
                    ? "No findings match these filters."
                    : "No open findings. Lens reports problems here when an investigation finds supporting trace evidence."}
                </p>
              )}
              <footer className="flex h-9 shrink-0 items-center border-t px-3 text-xs text-muted-foreground">
                {rows.length} {rows.length === 1 ? "finding" : "findings"}
                {rows.length !== all.length && ` of ${all.length}`}
              </footer>
            </section>
            {selected ? (
              <aside
                aria-label="Finding details"
                data-testid="finding-panel"
                className="flex min-h-0 min-w-0 flex-1 flex-col"
              >
                <InboxDetail row={selected} readOnly={readOnly} busy={update.isPending} onReview={review} />
              </aside>
            ) : (
              <div className="lens-empty-state hidden min-w-0 flex-1 flex-col items-center justify-center gap-5 p-8 text-sm text-muted-foreground @3xl/findings:flex">
                <span className="flex size-14 items-center justify-center rounded-xl border bg-background text-muted-foreground">
                  <ScanLine aria-hidden="true" className="size-6" strokeWidth={1.5} />
                </span>
                {rows.length ? (
                  <p className="max-w-64 text-center text-xs leading-6">
                    Select a finding to see how often it happens and where.
                  </p>
                ) : (
                  <div className="max-w-sm space-y-2 text-center">
                    <p className="font-medium text-foreground">Find problems in your agent’s runs</p>
                    <p className="text-sm leading-6">
                      Lens creates an investigation for each new agent and runs it every 24 hours by default. Select an
                      agent to see its schedule and past runs in the bar above.
                    </p>
                    <p className="text-xs leading-5">
                      The first automatic investigation needs 10 traces and an analysis model. Each finding links to the
                      traces behind it.
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </Inspector.Root>
  );
}
