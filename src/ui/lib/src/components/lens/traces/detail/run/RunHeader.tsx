"use client";

import {
  ArrowLeft,
  Check,
  ChevronDown,
  Copy,
  DatabaseZap,
  Link,
  ListTree,
  MessagesSquare,
  RefreshCw,
} from "lucide-react";
import { useState } from "react";
import { useTimeout } from "usehooks-ts";

import { useLensHost } from "../../../../../host/LensHost";
import { gatewayFrameShareLocation } from "../../../../../host/gatewayFrame";
import { Button } from "../../../../ui/button";
import { ButtonGroup } from "../../../../ui/button-group";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../../ui/dropdown-menu";
import { TabsList, TabsTrigger } from "../../../../ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../../ui/tooltip";
import { cn } from "../../../../../lib/cva.config";
import { copyToClipboard } from "../../../../../utils/dataUtils";

import { AddToDatasetDialog, useCanAddToDataset } from "../../../datasets/AddToDatasetDialog";
import type { TraceHandoff } from "../../api";
import { runCost } from "../../list/AgentTracesTable";
import { traceRefOf, traceShareUrl } from "../../routing";
import { IdChip } from "../../ui/IdChip";
import { DownloadButton } from "../../ui/DownloadButton";
import { RunKey, RunSourceLink, RunUser } from "../../ui/RunSource";
import { SpanIcon } from "../../ui/SpanIcon";
import { FrameworkLogo, traceFramework } from "../../ui/TraceFramework";
import type { SignalAnswerView, SignalFlag, Trace } from "../../types";
import type { SignalConfig } from "../../../model/types";
import { SignalPills } from "../../ui/SignalPills";
import { fmtMs, fmtTok, traceAgentNames, traceDisplayName } from "../../utils";
import styles from "../../TraceAppearance.module.css";

type Summary = Trace["summary"];
type PromptCache = NonNullable<Trace["prompt_cache"]>;

function statusLabel(failed: boolean, errors: number): string {
  if (errors === 0) return failed ? "Errors recorded" : "Recorded";
  const stepErrors = `${errors.toLocaleString()} step ${errors === 1 ? "error" : "errors"}`;
  return failed ? stepErrors : `Recorded · ${stepErrors}`;
}

/** One pill for how the run went, so a failure is stated once instead of as a pill, a stat and a red icon. */
function StatusPill({ summary }: { summary: Summary }) {
  const failed = summary.status === "error";
  const label = statusLabel(failed, summary.error_count);
  return (
    <span
      title="Status of received spans. More spans may still arrive."
      className={cn(
        "inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-mono text-[11px] font-medium",
        failed ? "bg-destructive/10 text-destructive" : "bg-trace-ok text-trace-ok-glyph",
      )}
    >
      <span className={cn("size-1.5 rounded-full", failed ? "bg-destructive" : "bg-trace-ok-glyph")} />
      {label}
    </span>
  );
}

/** Duration, steps, tokens and cost as one quiet line; cost is left out when nothing was priced. */
function Totals({ summary }: { summary: Summary }) {
  const cost = runCost(summary);
  const parts = [
    fmtMs(summary.duration_ms),
    `${summary.span_count.toLocaleString()} steps`,
    `${fmtTok(summary.input_tokens + summary.output_tokens)} tokens`,
    cost && [cost.label, cost.partial?.long].filter(Boolean).join(" · "),
  ].filter(Boolean);
  return <span className="font-mono text-[11px] text-foreground tabular-nums">{parts.join(" · ")}</span>;
}

function CacheStat({ label, usage }: { label: string; usage?: PromptCache["trace"] }) {
  const rate = usage ? usage.read_tokens / usage.input_tokens : 0;
  const percentage =
    rate > 0 && rate < 0.001
      ? `<${(0.001).toLocaleString(undefined, { style: "percent", maximumFractionDigits: 1 })}`
      : rate.toLocaleString(undefined, {
          style: "percent",
          maximumFractionDigits: 1,
        });
  return (
    <Tooltip>
      <TooltipTrigger className="cursor-help rounded-sm font-mono text-[11px] tabular-nums text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
        {label}: {usage ? `${percentage} read` : "Unavailable"}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {usage
          ? `${usage.read_tokens.toLocaleString()} read · ${usage.write_tokens.toLocaleString()} written · ${usage.input_tokens.toLocaleString()} input tokens with cache data`
          : "Connect Lens to a LiteLLM Gateway to see prompt cache usage for requests routed through it."}
      </TooltipContent>
    </Tooltip>
  );
}

function CacheTotals({ cache }: { cache?: Trace["prompt_cache"] }) {
  return (
    <TooltipProvider>
      {!cache?.grouped_session && <CacheStat label="Trace cache" usage={cache?.trace} />}
      {cache?.has_session && (
        <CacheStat label="Session cache" usage={cache.session ?? (cache.grouped_session ? cache.trace : null)} />
      )}
    </TooltipProvider>
  );
}

function RunIcon({ summary }: { summary: Summary }) {
  const framework = traceFramework(summary);
  if (!framework) return <SpanIcon type="agent" size="lg" />;
  return (
    <span
      className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-border px-1.5 text-xs text-muted-foreground"
      data-testid="run-framework"
      title={framework.label}
    >
      <FrameworkLogo framework={framework} />
      {traceAgentNames(summary).join(", ") || framework.label}
    </span>
  );
}

/** "Copy for agent" up front; the link and dataset actions sit behind its chevron. */
function RunActions({ summary, handoff }: { summary: Summary; handoff: TraceHandoff }) {
  const host = useLensHost();
  const canAddToDataset = useCanAddToDataset();
  const [copied, setCopied] = useState(false);
  const [addingToDataset, setAddingToDataset] = useState(false);
  useTimeout(() => setCopied(false), copied ? 1600 : null);
  return (
    <>
      <ButtonGroup>
        <Button
          variant="outline"
          size="xs"
          className="h-7 gap-1.5 border-primary/20 bg-primary/5 font-mono text-[11px] text-primary shadow-none hover:bg-primary/10"
          onClick={async () => setCopied(await copyToClipboard(handoff.text, handoff.copied))}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? "Copied" : "Copy for agent"}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="outline" size="icon-xs" className="h-7 w-7 shadow-none" aria-label="More run actions" />
            }
          >
            <ChevronDown className="size-3" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem
              onClick={() =>
                void copyToClipboard(
                  traceShareUrl(
                    traceRefOf(summary),
                    host.gatewayFrameNavigation ? gatewayFrameShareLocation() : window.location,
                  ),
                  "Trace link copied",
                )
              }
            >
              <Link />
              Copy link
            </DropdownMenuItem>
            {canAddToDataset && (
              <DropdownMenuItem onClick={() => setAddingToDataset(true)}>
                <DatabaseZap />
                Add run to dataset
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </ButtonGroup>
      {addingToDataset && (
        <AddToDatasetDialog
          sources={[
            {
              kind: "trace",
              trace_id: summary.trace_id,
              trace_ref: summary.trace_ref ?? "",
              span_id: "",
            },
          ]}
          agentName={traceAgentNames(summary)[0]}
          onClose={() => setAddingToDataset(false)}
        />
      )}
    </>
  );
}

interface RunHeaderProps {
  trace: Trace;
  handoff: TraceHandoff;
  onBack: () => void;
  embedded: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onDownload?: () => Promise<string>;
  live: boolean;
  canLive: boolean;
  onLiveChange: () => void;
  signals?: readonly SignalFlag[];
  answers?: readonly SignalAnswerView[];
  signalConfig?: SignalConfig;
  onSelectSignal?: (signal: SignalFlag) => void;
}

/** Row one says which agent ran, for whom and from where; row two says how it went. */
export function RunHeader({
  trace,
  handoff,
  onBack,
  embedded,
  refreshing,
  onRefresh,
  onDownload,
  live,
  canLive,
  onLiveChange,
  signals = [],
  answers = [],
  signalConfig,
  onSelectSignal,
}: RunHeaderProps) {
  const { summary } = trace;
  const ownerUser = summary.owner?.user_email || summary.owner?.user_id;
  return (
    <header className={cn(styles.detailHeader, "flex shrink-0 flex-col gap-2 border-b px-4 pt-3 pb-2.5")}>
      <div className="flex min-w-0 items-center gap-2">
        {!embedded && (
          <Button variant="ghost" size="icon-xs" onClick={onBack} aria-label="Back to runs">
            <ArrowLeft className="size-4" />
          </Button>
        )}
        <RunIcon summary={summary} />
        <h1 className="min-w-0 shrink truncate font-mono text-sm font-semibold">{traceDisplayName(summary)}</h1>
        {summary.source?.user ? <RunUser user={summary.source.user} /> : ownerUser && <RunUser user={ownerUser} />}
        {summary.owner && <RunKey alias={summary.owner.key_alias} hash={summary.owner.api_key_hash} />}
        {summary.source && <RunSourceLink source={summary.source} />}
        <IdChip value={summary.trace_id} label="Copy trace ID" />
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="xs"
            aria-pressed={live}
            disabled={!canLive}
            onClick={onLiveChange}
            aria-label="Live updates"
            title={live ? "Live: refreshes every 30s. Click to pause." : "Paused. Click to follow live."}
            className="font-mono text-[11px] text-muted-foreground"
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                live ? "bg-trace-ok-glyph motion-safe:animate-pulse" : "bg-muted-foreground/50",
              )}
            />
            Live
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={refreshing}
            onClick={onRefresh}
            aria-label="Refresh run"
            title="Refresh"
            className="text-muted-foreground"
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
          </Button>
          {onDownload && (
            <DownloadButton
              label="Download trace JSON"
              onDownload={onDownload}
              testId="download-trace-button"
              className="mr-1"
            />
          )}
          <RunActions summary={summary} handoff={handoff} />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
        <StatusPill summary={summary} />
        {(signals.length > 0 || answers.length > 0) && (
          <SignalPills
            flags={signals}
            answers={answers}
            config={signalConfig}
            showScore
            className="flex-wrap"
            onSelect={onSelectSignal}
          />
        )}
        <Totals summary={summary} />
        {summary.prompt_configs?.map(({ id, version }) => (
          <span key={JSON.stringify([id, version])} className="break-all rounded border px-1 font-mono" title="Prompt configuration">
            {id} · v{version}
          </span>
        ))}
        <CacheTotals cache={trace.prompt_cache} />
        <TabsList aria-label="Trace view" className={cn(styles.viewTabs, "ml-auto")}>
          <TabsTrigger value="thread">
            <MessagesSquare aria-hidden className="size-3.5" />
            Thread
          </TabsTrigger>
          <TabsTrigger value="steps">
            <ListTree aria-hidden className="size-3.5" />
            Steps
          </TabsTrigger>
        </TabsList>
      </div>
    </header>
  );
}
