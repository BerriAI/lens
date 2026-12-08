"use client";

import { getCoreRowModel, useReactTable, type ColumnDef, type TableOptions } from "@tanstack/react-table";
import { ArrowDown, ChevronRight, Copy, Plus, Star } from "lucide-react";
import { createContext, useContext, useEffect } from "react";
import { useInView } from "react-intersection-observer";

import { ProviderLogo } from "../../../molecules/models/ProviderLogo";
import { DataTableViewOptions } from "../../../shared/DataTable/DataTableViewOptions";
import { usePersistedColumnOrder } from "../../../shared/DataTable/usePersistedColumnOrder";
import { usePersistedColumnSizing } from "../../../shared/DataTable/usePersistedColumnSizing";
import { usePersistedColumnVisibility } from "../../../shared/DataTable/usePersistedColumnVisibility";
import { InspectorTable, columnWidth, useInspectorTable } from "../../../shared/InspectorTable";
import { Button } from "../../../ui/button";
import { Skeleton } from "../../../ui/skeleton";
import { cn } from "../../../../lib/cva.config";
import {
  formatActivityTimestamp,
  formatRunTimestamp,
  localTimeZoneAbbreviation,
} from "../../../../utils/activityTimestamp";
import { copyToClipboard } from "../../../../utils/dataUtils";

import { SpanIcon } from "../ui/SpanIcon";
import type { TraceFindingState } from "./useTraceFindings";
import { flaggedSignals, isFlagged, typedSignalAnswers, type TraceSignalState } from "./useTraceSignals";
import type { SignalConfig } from "../../model/types";
import { LOW_SCORE, isLowFeedback, type TraceFeedbackState } from "./useTraceFeedback";
import { SignalPills } from "../ui/SignalPills";
import { FrameworkLogo, traceFramework } from "../ui/TraceFramework";
import { useSpanProvider } from "../ui/spanProvider";
import type { SignalFlag, TraceSort, TraceSummary } from "../types";
import { traceRefOf } from "../routing";
import { fmtMs, previewText, traceAgentNames } from "../utils";
import { OutcomesCell, TaskTypesCell } from "./TraceOutcomeCells";

interface AgentTracesTableProps {
  traces: TraceSummary[];
  sort?: TraceSort;
  onSortChange?: (sort: TraceSort) => void;
  findings: ReadonlyMap<string, TraceFindingState>;
  feedback?: ReadonlyMap<string, TraceFeedbackState>;
  canViewFindings?: boolean;
  signals?: ReadonlyMap<string, TraceSignalState>;
  signalConfig?: SignalConfig;
  showSignals?: boolean;
  signalsColumn?: boolean;
  onSetUpSignals?: () => void;
  onOpenSignal?: (run: TraceSummary, flag: SignalFlag) => void;
  isLoading: boolean;
  error: Error | null;
  isFetchNextPageError?: boolean;
  hasMore: boolean;
  lastPageEmpty?: boolean;
  isFetching?: boolean;
  /** Rows from the previous range shown while the new one loads: blurred, and never paged further. */
  isPlaceholder?: boolean;
  onRetry?: () => void;
  onLoadMore: () => void;
  rangeEmpty?: boolean;
  onSetUpTracing: () => void;
}

export const formatCost = (cost: number): string => {
  if (cost === 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
};

type RunCost = {
  label: string;
  partial: { short: string; long: string } | null;
};

export const runCost = ({
  spend,
  priced_calls,
  llm_calls,
}: Pick<TraceSummary, "spend" | "priced_calls" | "llm_calls">): RunCost | null => {
  if (spend == null || priced_calls === 0) return null;
  if (priced_calls >= llm_calls) return { label: formatCost(spend), partial: null };
  return {
    label: `≥ ${formatCost(spend)}`,
    partial: {
      short: `${priced_calls}/${llm_calls} priced`,
      long: `${priced_calls} of ${llm_calls} calls priced`,
    },
  };
};

function CostCell({ run }: { run: TraceSummary }) {
  const cost = runCost(run);
  if (!cost) return "—";
  if (!cost.partial) return cost.label;
  return (
    <span className="inline-flex items-baseline gap-1.5" title={cost.partial.long}>
      {cost.label}
      <span className="text-xs text-muted-foreground">{cost.partial.short}</span>
    </span>
  );
}

const singleLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const runKey = (run: TraceSummary): string => run.trace_ref || run.trace_id;

const PREFETCH_MARGIN = "0px 0px 480px 0px";
const PLACEHOLDER_ROWS = [0, 1, 2];
const SKELETON_ROWS = Array.from({ length: 12 }, (_, i) => i);
const ROW_HEIGHT = 36;
const MUTED_NUM = "font-mono text-muted-foreground";
const NUM = "font-mono text-foreground";
const FindingsContext = createContext<ReadonlyMap<string, TraceFindingState>>(new Map());
const SignalsContext = createContext<ReadonlyMap<string, TraceSignalState>>(new Map());
const NO_SIGNALS: ReadonlyMap<string, TraceSignalState> = new Map();
const SignalSetupContext = createContext<{
  configured: boolean;
  config?: SignalConfig;
  onSetUp?: () => void;
  onOpen?: (run: TraceSummary, flag: SignalFlag) => void;
}>({ configured: false });
const FLAGGED_ROW = "bg-destructive/[0.04] shadow-[inset_2px_0_0_var(--color-destructive)] hover:bg-destructive/[0.07]";
const SortContext = createContext<{
  sort: TraceSort;
  onChange?: (sort: TraceSort) => void;
}>({ sort: "start" });
const FeedbackContext = createContext<ReadonlyMap<string, TraceFeedbackState>>(new Map());
const NO_FEEDBACK: ReadonlyMap<string, TraceFeedbackState> = new Map();
const feedbackOrEmpty = (feedback?: ReadonlyMap<string, TraceFeedbackState>) => feedback ?? NO_FEEDBACK;

function AgentCell({ run }: { run: TraceSummary }) {
  const framework = traceFramework(run);
  const agents = traceAgentNames(run).join(", ");
  const models = run.models ?? [];
  const model = models[0];
  const provider = useSpanProvider(framework ? null : model ?? null);
  const title = [agents, framework?.label, models.join(", ")].filter(Boolean).join(", ");
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground" title={title}>
      {framework ? <FrameworkLogo framework={framework} /> : provider ? (
        <ProviderLogo provider={provider} className="size-3.5 shrink-0" />
      ) : <SpanIcon type="agent" size="sm" />}
      <span className="min-w-0 leading-tight">
        <span className="block truncate text-foreground">{model ?? (agents || framework?.label || "-")}{models.length > 1 && ` +${models.length - 1}`}</span>
        {model && (agents || framework) && <span className="block truncate text-[11px] font-normal tracking-normal [font-kerning:normal]">{agents || framework?.label}</span>}
      </span>
    </div>
  );
}

function PreviewText({ preview, empty }: { preview: string; empty: string }) {
  const text = singleLine(previewText(preview));
  return text ? (
    <span className="truncate text-foreground">{text}</span>
  ) : (
    <span className="truncate text-muted-foreground">{empty}</span>
  );
}

function OutputCell({ run }: { run: TraceSummary }) {
  return (
    <div className="flex min-w-0 items-center">
      <PreviewText preview={run.output_preview ?? ""} empty="—" />
    </div>
  );
}

function InputCell({ run }: { run: TraceSummary }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      {(run.error_count > 0 || run.status === "error") && (
        <span className="shrink-0 rounded bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">
          {run.error_count > 0
            ? `${run.error_count.toLocaleString()} step ${run.error_count === 1 ? "error" : "errors"}`
            : "Run error"}
        </span>
      )}
      <PreviewText preview={run.input_preview} empty="No input recorded" />
      {run.resolution_limited && (
        <span
          className="shrink-0 text-xs text-muted-foreground"
          title="This run is too large to calculate all totals in this view"
        >
          Partial totals
        </span>
      )}
    </div>
  );
}

function TraceIdCell({ run }: { run: TraceSummary }) {
  return (
    <button
      type="button"
      aria-label="Copy trace ID"
      title={run.trace_id}
      onClick={(event) => {
        event.stopPropagation();
        void copyToClipboard(run.trace_id, "Trace ID copied");
      }}
      className="-mx-1 flex h-6 w-[calc(100%+0.5rem)] min-w-0 items-center gap-1 rounded px-1 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
    >
      <span className="truncate">{run.trace_id}</span>
      <Copy className="size-3 shrink-0" />
    </button>
  );
}

function FindingCount({ run }: { run: TraceSummary }) {
  const state = useContext(FindingsContext).get(runKey(run));
  if (!state || state.status === "pending")
    return <Skeleton aria-label="Loading findings" className="ml-auto h-3 w-5" />;
  if (state.status === "error") return <span title="Could not load findings">Unavailable</span>;
  if (state.count === null) return <span title="No completed analysis for this trace">-</span>;
  return <span title={`${state.count} findings from completed analysis`}>{state.count.toLocaleString()}</span>;
}

function SignalsHeader() {
  const { configured, onSetUp } = useContext(SignalSetupContext);
  if (configured || !onSetUp) return <>Signals</>;
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      Signals
      <Button
        type="button"
        variant="outline"
        size="xs"
        aria-label="Set up signals"
        onClick={(event) => {
          event.stopPropagation();
          onSetUp();
        }}
        className="h-5 rounded-full px-2 font-medium tracking-normal normal-case"
      >
        <Plus />
        Set up
      </Button>
    </span>
  );
}

const LENS_AGENT = "lens-signals";

const mutedCell = (label: string, title: string) => (
  <span className="text-muted-foreground" title={title}>
    {label}
  </span>
);

function SignalsCell({ run }: { run: TraceSummary }) {
  const { configured, config, onOpen } = useContext(SignalSetupContext);
  const state = useContext(SignalsContext).get(runKey(run));
  const muted = mutedCell;
  if (!configured) return muted("-", "Signals are not set up");
  if (!state || state.status === "pending") return <Skeleton aria-label="Loading signals" className="h-3 w-16" />;
  if (state.status === "error") return muted("Unavailable", "Could not load signals");
  const { status } = state.signals;
  if (status === "unclassified" && run.agent_names?.includes(LENS_AGENT))
    return <span title="Lens does not check its own model calls" />;
  if (status === "unclassified" || status === "pending")
    return muted("Checking", "The System 1 model is checking this run");
  const flags = flaggedSignals(state.signals);
  const answers = typedSignalAnswers(state.signals);
  if (!flags.length && !answers.length && status === "failed")
    return muted("Not checked", "The System 1 model could not check this run");
  if (!flags.length && !answers.length)
    return state.signals.partial ? (
      muted("Partial check", "Some signal checks could not be completed")
    ) : (
      <span title="No signals detected" />
    );
  return (
    <div title={state.signals.partial ? "Some signal checks could not be completed" : undefined}>
      <SignalPills
        flags={flags}
        answers={answers}
        config={config}
        className="overflow-hidden"
        onSelect={onOpen ? (flag) => onOpen(run, flag) : undefined}
      />
      {state.signals.partial && <span className="text-xs text-muted-foreground">Partial check</span>}
    </div>
  );
}

export const formatScore = (score: number): string => (Number.isInteger(score) ? String(score) : score.toFixed(1));

export function FeedbackScore({ run }: { run: TraceSummary }) {
  const state = useContext(FeedbackContext).get(runKey(run));
  if (!state || state.status === "pending")
    return <Skeleton aria-label="Loading feedback" className="ml-auto h-3 w-8" />;
  if (state.status === "error") return <span title="Could not load feedback">Unavailable</span>;
  const { count, average, lowest } = state.summary;
  if (count === 0 || average == null) return <span title="No feedback yet">-</span>;
  const low = lowest != null && lowest <= LOW_SCORE;
  return (
    <span
      data-testid="feedback-score"
      data-low={low || undefined}
      title={`User feedback: ${count} ${count === 1 ? "rating" : "ratings"}, lowest ${lowest}/10`}
      className={cn(
        "inline-flex w-16 items-center justify-between rounded px-1.5 py-0.5 tabular-nums",
        low ? "bg-destructive/10 text-destructive" : "bg-muted text-foreground",
      )}
    >
      <Star className={cn("size-3 shrink-0", low ? "fill-destructive" : "fill-amber-400 text-amber-400")} />
      {formatScore(average)}/10
    </span>
  );
}

function SortHeader({ sort, label }: { sort: TraceSort; label: string }) {
  const { sort: current, onChange } = useContext(SortContext);
  const active = current === sort;
  const content = (
    <>
      {label} {active && <ArrowDown className="size-2.5" />}
      <span className="font-normal text-muted-foreground">
        {localTimeZoneAbbreviation()}
      </span>
    </>
  );
  if (!onChange) return <span className="inline-flex items-center gap-1 whitespace-nowrap">{content}</span>;
  return (
    <button
      type="button"
      aria-pressed={active}
      title={`Sort by ${label}, newest first`}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1 py-0.5 normal-case tracking-normal hover:text-foreground active:bg-muted disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
      onClick={() => onChange(sort)}
    >
      {content}
    </button>
  );
}

function LastActivityCell({ run }: { run: TraceSummary }) {
  if (!run.last_activity_time) return null;
  return (
    <span title={formatActivityTimestamp(run.last_activity_time)}>{formatRunTimestamp(run.last_activity_time)}</span>
  );
}

function OwnerCell({ owner }: { owner: TraceSummary["owner"] }) {
  if (!owner) return null;
  const key = owner.key_alias || owner.api_key_hash.slice(0, 12);
  const user = owner.user_email || owner.user_id;
  return (
    <div className="min-w-0">
      {key && (
        <div className="truncate" title={owner.key_alias || owner.api_key_hash}>
          {key}
        </div>
      )}
      {user && (
        <div className="truncate text-muted-foreground" title={user}>
          {user}
        </div>
      )}
    </div>
  );
}

const DEFAULT_VISIBILITY = {
  lastActivity: false,
  owner: false,
  output: false,
  traceId: false,
  agents: false,
  steps: false,
  findings: false,
  feedback: false,
};

const RUN_COLUMNS: ColumnDef<TraceSummary>[] = [
  {
    id: "input",
    header: "Trace",
    cell: ({ row }) => <InputCell run={row.original} />,
  },
  {
    id: "cost",
    size: 108,
    header: "Cost",
    cell: ({ row }) => <CostCell run={row.original} />,
    meta: { numeric: true, className: NUM },
  },
  {
    id: "outcomes",
    size: 108,
    header: "Outcomes",
    cell: ({ row }) => <OutcomesCell outcomes={row.original.outcomes} />,
  },
  {
    id: "duration",
    size: 88,
    header: "Duration",
    cell: ({ row }) => fmtMs(row.original.duration_ms),
    meta: { numeric: true, className: NUM },
  },
  {
    id: "taskType",
    size: 132,
    header: "Task type",
    cell: ({ row }) => <TaskTypesCell tasks={row.original.task_types} />,
  },
  {
    id: "agent",
    size: 190,
    enableHiding: false,
    header: "Agent / model",
    cell: ({ row }) => <AgentCell run={row.original} />,
    meta: {
      renderSkeleton: () => (
        <div className="flex items-center gap-1.5">
          <Skeleton className="size-3.5 rounded-full" />
          <Skeleton className="h-3 w-20" />
        </div>
      ),
    },
  },
  {
    id: "signals",
    size: 180,
    header: () => <SignalsHeader />,
    cell: ({ row }) => <SignalsCell run={row.original} />,
    meta: {
      title: "Signals",
      renderSkeleton: () => <Skeleton className="h-3 w-16" />,
    },
  },
  {
    id: "time",
    size: 170,
    enableHiding: false,
    header: () => <SortHeader sort="start" label="Started" />,
    cell: ({ row }) => (
      <span title={formatActivityTimestamp(row.original.start_time)}>
        {formatRunTimestamp(row.original.start_time)}
      </span>
    ),
    meta: {
      title: "Started",
      className: "font-mono tabular-nums text-muted-foreground",
      renderSkeleton: () => <Skeleton className="h-3 w-24" />,
    },
  },
  {
    id: "lastActivity",
    size: 170,
    header: () => <SortHeader sort="last_activity" label="Last Activity" />,
    cell: ({ row }) => <LastActivityCell run={row.original} />,
    meta: {
      title: "Last Activity",
      className: "font-mono tabular-nums text-muted-foreground",
      renderSkeleton: () => <Skeleton className="h-3 w-24" />,
    },
  },
  {
    id: "owner",
    size: 180,
    header: "Owner",
    cell: ({ row }) => <OwnerCell owner={row.original.owner} />,
  },
  {
    id: "output",
    header: "Last Output",
    cell: ({ row }) => <OutputCell run={row.original} />,
  },
  {
    id: "traceId",
    size: 140,
    header: "Trace ID",
    cell: ({ row }) => <TraceIdCell run={row.original} />,
    meta: { className: MUTED_NUM },
  },
  {
    id: "agents",
    size: 72,
    header: "Agents",
    cell: ({ row }) => row.original.agent_count.toLocaleString(),
    meta: { numeric: true, className: MUTED_NUM },
  },
  {
    id: "steps",
    size: 74,
    header: "Steps",
    cell: ({ row }) => row.original.span_count.toLocaleString(),
    meta: { numeric: true, className: MUTED_NUM },
  },
  {
    id: "findings",
    size: 96,
    header: "Findings",
    cell: ({ row }) => <FindingCount run={row.original} />,
    meta: { numeric: true, className: NUM },
  },
  {
    id: "feedback",
    size: 96,
    header: "Feedback",
    cell: ({ row }) => <FeedbackScore run={row.original} />,
    meta: { numeric: true, className: NUM },
  },
  {
    id: "open",
    size: 32,
    enableHiding: false,
    enableResizing: false,
    header: ({ table }) => <DataTableViewOptions table={table} label="Columns" iconOnly reorderable />,
    cell: () => <ChevronRight className="size-3 text-muted-foreground/60" />,
    meta: {
      className: "px-0",
      headerClassName: "px-1",
      renderSkeleton: () => null,
    },
  },
];

function PlaceholderRow({ index, rowRef }: { index: number; rowRef?: (node: Element | null) => void }) {
  return <InspectorTable.SkeletonRow ref={rowRef} index={index} data-testid="runs-placeholder" className="h-9" />;
}

function LoadMoreRows({ isFetching, onLoadMore }: { isFetching: boolean; onLoadMore: () => void }) {
  const { scroller } = useInspectorTable();
  const { ref: tailRef, inView: nearTail } = useInView({
    root: scroller,
    rootMargin: PREFETCH_MARGIN,
  });
  useEffect(() => {
    if (nearTail && !isFetching) onLoadMore();
  }, [nearTail, isFetching, onLoadMore]);
  return PLACEHOLDER_ROWS.map((row) => (
    <PlaceholderRow key={row} index={row} rowRef={row === 0 ? tailRef : undefined} />
  ));
}

function EmptyRuns({ rangeEmpty, onSetUpTracing }: { rangeEmpty: boolean; onSetUpTracing: () => void }) {
  if (!rangeEmpty)
    return (
      <div className="lens-empty-state flex flex-col items-center justify-center gap-2 px-4 py-12 text-sm text-muted-foreground">
        <p className="font-medium text-foreground">No runs match these filters</p>
        <p>Clear the search or change the status filter to see more runs</p>
      </div>
    );
  return (
    <div className="lens-empty-state flex flex-col items-center gap-1 py-16 text-center">
      <p className="text-sm font-medium">No runs in this time range</p>
      <p className="max-w-sm px-4 text-sm text-muted-foreground">
        Choose a wider time range or run another task with your agent. If you have not connected it yet, start below.
      </p>
      <Button size="sm" variant="outline" className="mt-3" onClick={onSetUpTracing}>
        Connect agent
      </Button>
    </div>
  );
}

function rowFlags(
  run: TraceSummary,
  feedback: ReadonlyMap<string, TraceFeedbackState> | undefined,
  signals: ReadonlyMap<string, TraceSignalState>,
  showSignals: boolean,
) {
  const lowFeedback = isLowFeedback(feedback?.get(runKey(run)));
  const signalled = showSignals && isFlagged(signals.get(runKey(run)));
  return { lowFeedback, flagged: lowFeedback || signalled };
}

const FLUID_COLUMN_MIN_WIDTH = 240;

/** With a fluid column the grid fills the pane; once every column has a width the grid is exactly their sum. */
export function gridWidth(widths: readonly (number | undefined)[]): {
  minWidth: number;
  width?: number;
} {
  const minWidth = widths.reduce<number>((total, width) => total + (width ?? FLUID_COLUMN_MIN_WIDTH), 0);
  return widths.includes(undefined) ? { minWidth } : { minWidth, width: minWidth };
}

const bodyClassName = (blurred?: boolean) => cn("transition-[filter]", blurred && "blur-[1.5px]");

/** Devtool-dense runs list: one row per agent run, newest first. */
export function AgentTracesTable({
  traces,
  sort = "start",
  onSortChange,
  findings,
  feedback,
  canViewFindings = true,
  signals = NO_SIGNALS,
  signalConfig,
  showSignals = false,
  signalsColumn = showSignals,
  onSetUpSignals,
  onOpenSignal,
  isLoading,
  error,
  isFetchNextPageError,
  hasMore,
  lastPageEmpty = false,
  isFetching = false,
  isPlaceholder,
  onRetry,
  onLoadMore,
  rangeEmpty = false,
  onSetUpTracing,
}: AgentTracesTableProps) {
  const settled = !isLoading && !error;
  const isEmpty = settled && !hasMore && traces.length === 0;
  const canContinue = settled && hasMore && !isPlaceholder;
  const autoContinue = canContinue && traces.length > 0 && !lastPageEmpty;
  const { columnVisibility, onColumnVisibilityChange } = usePersistedColumnVisibility(
    "lens-traces",
    DEFAULT_VISIBILITY,
  );
  const { columnOrder, onColumnOrderChange } = usePersistedColumnOrder("lens-traces");
  const { columnSizing, onColumnSizingChange } = usePersistedColumnSizing("lens-traces");
  const tableOptions: TableOptions<TraceSummary> = {
    data: traces,
    columns: RUN_COLUMNS.filter(
      (column) => (canViewFindings || column.id !== "findings") && (signalsColumn || column.id !== "signals"),
    ),
    defaultColumn: { size: undefined },
    getRowId: runKey,
    autoResetAll: false,
    enableColumnResizing: true,
    state: { columnVisibility, columnSizing, columnOrder },
    onColumnVisibilityChange,
    onColumnOrderChange,
    onColumnSizingChange,
    getCoreRowModel: getCoreRowModel(),
  };
  const table = useReactTable(tableOptions);
  return (
    <SortContext.Provider value={{ sort, onChange: onSortChange }}>
      <FindingsContext.Provider value={findings}>
        <FeedbackContext.Provider value={feedbackOrEmpty(feedback)}>
          <SignalsContext.Provider value={signals}>
            <SignalSetupContext.Provider
              value={{
                configured: showSignals,
                config: signalConfig,
                onSetUp: onSetUpSignals,
                onOpen: onOpenSignal,
              }}
            >
              <InspectorTable.Root
                table={table}
                data-testid="runs-table"
                role="region"
                aria-label="Trace table scroll area"
                tabIndex={0}
                className="lens-table min-w-0 max-w-full overscroll-x-contain border-t focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
              >
                <InspectorTable.Grid
                  aria-label="Agent runs"
                  aria-busy={isFetching}
                  className="text-xs"
                  style={gridWidth(table.getVisibleLeafColumns().map((column) => columnWidth(table, column)))}
                >
                  <InspectorTable.Header />
                  <InspectorTable.Body<TraceSummary>
                    className={bodyClassName(isPlaceholder)}
                    rowHeight={() => ROW_HEIGHT}
                    after={
                      <>
                        {isLoading && SKELETON_ROWS.map((row) => <PlaceholderRow key={row} index={row} />)}
                        {autoContinue && <LoadMoreRows isFetching={isFetching} onLoadMore={onLoadMore} />}
                      </>
                    }
                  >
                    {(row) => {
                      const { lowFeedback, flagged } = rowFlags(row.original, feedback, signals, showSignals);
                      return (
                        <InspectorTable.Row
                          row={row}
                          item={traceRefOf(row.original)}
                          data-testid="agent-trace-row"
                          data-flagged={flagged || undefined}
                          data-low-feedback={lowFeedback || undefined}
                          className={cn("h-9", flagged && FLAGGED_ROW)}
                        />
                      );
                    }}
                  </InspectorTable.Body>
                </InspectorTable.Grid>
                {isLoading && (
                  <p role="status" className="sr-only">
                    Loading runs…
                  </p>
                )}
                {error && (
                  <div
                    role="alert"
                    className="flex items-center justify-center gap-3 py-6 text-xs text-muted-foreground"
                  >
                    <span>
                      {isFetchNextPageError ? "Could not load more runs" : traces.length ? "Could not refresh runs" : "Could not load runs"}: {error.message}
                    </span>
                    {onRetry && (
                      <Button size="xs" variant="outline" disabled={isFetching} onClick={onRetry}>
                        Retry
                      </Button>
                    )}
                  </div>
                )}
                {canContinue && !autoContinue && (
                  <div className="flex items-center justify-center gap-3 py-16 text-xs text-muted-foreground">
                    {traces.length === 0 && <span>No loaded runs match these filters.</span>}
                    <Button size="xs" variant="outline" disabled={isFetching} onClick={onLoadMore}>
                      Load older runs
                    </Button>
                  </div>
                )}
                {isEmpty && <EmptyRuns rangeEmpty={rangeEmpty} onSetUpTracing={onSetUpTracing} />}
              </InspectorTable.Root>
            </SignalSetupContext.Provider>
          </SignalsContext.Provider>
        </FeedbackContext.Provider>
      </FindingsContext.Provider>
    </SortContext.Provider>
  );
}
