"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Check, ChevronRight, LoaderCircle, Undo2, X } from "lucide-react";
import { Button } from "../../../ui/button";
import { Input } from "../../../ui/input";
import { Checkbox } from "../../../ui/checkbox";
import { useLensAccessToken } from "../../data/LensServices";
import { useTracesApi } from "../../traces/api";
import { previewText } from "../../traces/utils";
import { ContentTab } from "../../traces/detail/content/ContentTab";
import { traceRefOf, traceShareUrl } from "../../traces/routing";
import type { TraceSummary } from "../../traces/types";
import { labelsFor, runTuning, tuningApi, type Candidate, type Definition, type Example } from "./tuning";

export type Mark = { run: TraceSummary; label: string | null };
export const traceTitle = (run: TraceSummary) =>
  previewText(run.input_preview).trim() || run.name || "Untitled trace";

function TuningHeader({
  title,
  description,
  backLabel,
  disabled,
  onBack,
}: {
  title: string;
  description?: string;
  backLabel: string;
  disabled: boolean;
  onBack: () => void;
}) {
  return (
    <div className="flex items-start gap-2 pr-8">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="-mt-0.5 -ml-1 text-muted-foreground"
        aria-label={backLabel}
        title={backLabel}
        onClick={onBack}
        disabled={disabled}
      >
        <ArrowLeft />
      </Button>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <h3 className="text-lg font-semibold tracking-tight">{title}</h3>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
      </div>
    </div>
  );
}

function OpenTrace({ run }: { run: TraceSummary }) {
  return (
    <a
      className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
      href={traceShareUrl(traceRefOf(run), window.location)}
      target="_blank"
      rel="noreferrer"
    >
      Open trace <ArrowUpRight className="size-3.5" />
    </a>
  );
}

function messageExcerpt(text: string) {
  const inline = text.replace(/\s+/gu, " ");
  const characters = Array.from(inline);
  if (characters.length <= 160) return text.split("\n").length <= 3 ? text : inline;
  const start = characters.slice(0, 88).join("");
  const end = characters.slice(-68).join("");
  return `${start.replace(/\s+\S*$/u, "") || start} … ${end.replace(/^\S*\s+/u, "") || end}`;
}

function TracePreview({ run }: { run: TraceSummary }) {
  const [expanded, setExpanded] = useState(false);
  const input = previewText(run.input_preview).trim();
  const output = previewText(run.output_preview ?? "").trim();
  if (!input && !output) return <p className="flex-1 text-sm text-muted-foreground">No preview recorded.</p>;
  const shortInput = messageExcerpt(input);
  const shortOutput = messageExcerpt(output);
  return (
    <div className="min-w-0 flex-1">
      <dl className="flex min-w-0 flex-1 flex-col items-start gap-3 text-base leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
        {input && (
          <>
            <dt className="sr-only">Input</dt>
            <dd className="max-w-[85%] self-end rounded-xl rounded-br-sm bg-muted px-4 py-2.5">
              {expanded ? input : shortInput}
            </dd>
          </>
        )}
        {output && (
          <>
            <dt className="sr-only">Output</dt>
            <dd className="max-w-[85%] rounded-xl rounded-bl-sm border px-4 py-2.5">
              {expanded ? output : shortOutput}
            </dd>
          </>
        )}
      </dl>
      {(shortInput !== input || shortOutput !== output) && (
        <button
          type="button"
          className="mt-3 text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

function TraceSteps({ run }: { run: TraceSummary }) {
  const token = useLensAccessToken();
  const traces = useTracesApi(token);
  const [expanded, setExpanded] = useState(false);
  const [span, setSpan] = useState("");
  const pages = useInfiniteQuery({
    queryKey: ["signalTuningSteps", token, run.trace_ref],
    enabled: expanded,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => traces.trace(run.trace_id, run.trace_ref, pageParam ?? undefined),
    getNextPageParam: (p) => p.next_cursor || undefined,
  });
  return (
    <div className="space-y-2">
      <button
        type="button"
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight className={"size-3.5 " + (expanded ? "rotate-90" : "")} />
        {run.span_count} {run.span_count === 1 ? "step" : "steps"}
      </button>
      {expanded && (
        <div className="max-h-80 overflow-auto border-l pl-3">
          {pages.isPending && <p className="text-xs">Loading steps…</p>}
          {pages.isError && (
            <Button variant="ghost" size="sm" onClick={() => void pages.refetch()}>
              Retry loading steps
            </Button>
          )}
          {pages.data?.pages
            .flatMap((p) => p.spans)
            .map((s) => (
              <div key={s.span_id} className="py-1">
                <button
                  type="button"
                  className="text-left text-sm hover:underline"
                  aria-expanded={span === s.span_id}
                  onClick={() => setSpan(span === s.span_id ? "" : s.span_id)}
                >
                  {s.name}
                </button>
                {span === s.span_id && (
                  <ContentTab accessToken={token} traceId={run.trace_id} traceRef={run.trace_ref} span={s} />
                )}
              </div>
            ))}
          {pages.hasNextPage && (
            <Button size="sm" variant="ghost" onClick={() => void pages.fetchNextPage()}>
              More steps
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function ScoreDistribution({ candidate }: { candidate: Candidate }) {
  if (candidate.threshold === undefined || !candidate.results.some((r) => r.score !== undefined)) return null;
  const threshold = candidate.threshold * 100;
  return (
    <figure className="space-y-2 rounded-md bg-muted/40 px-4 py-3" aria-label="Trace scores grouped by your labels">
      <div className="grid grid-cols-[2rem_1fr] gap-x-2 gap-y-1 text-xs">
        {["No", "Yes"].map((label) => (
          <div key={label} className="contents">
            <span>{label}</span>
            <div className="relative mx-1 h-4">
              <div className="absolute inset-x-0 top-1/2 border-t border-border" />
              <div
                className="absolute inset-y-0 border-l border-dashed border-foreground/60"
                style={{ left: threshold + "%" }}
              />
              {candidate.results
                .filter((r) => r.label === label && r.score !== undefined)
                .map((r) => (
                  <span
                    key={r.trace_ref}
                    title={r.prediction}
                    className={
                      "absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border " +
                      (r.correct ? "border-foreground bg-background" : "border-destructive bg-destructive")
                    }
                    style={{ left: r.score! * 100 + "%" }}
                  />
                ))}
            </div>
          </div>
        ))}
      </div>
      <figcaption className="text-xs text-muted-foreground">Match at {Number(threshold.toFixed(2))}%</figcaption>
    </figure>
  );
}

export function SignalTuner({
  definition,
  threshold,
  onApply,
  saving,
  onBack,
  initial = [],
}: {
  definition: Definition;
  threshold: number;
  initial?: Mark[];
  saving: boolean;
  onApply: (candidate: Candidate) => void;
  onBack: (marks: Mark[]) => void;
}) {
  const token = useLensAccessToken();
  const traces = useTracesApi(token);
  const [end] = useState(Date.now);
  const card = useRef<HTMLElement | null>(null);
  const [departing, setDeparting] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [search, setSearch] = useState("");
  const [marks, setMarks] = useState<Mark[]>(initial);
  const [history, setHistory] = useState<Mark[][]>([]);
  const [selection, setSelection] = useState<string[]>([]);
  const [result, setResult] = useState<Candidate>();
  const [frozen, setFrozen] = useState<Candidate>();
  const [training, setTraining] = useState<Mark[]>([]);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const page = useInfiniteQuery({
    queryKey: ["signalTuningTraces", token, definition.surface, end],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      traces.list(
        { startMs: 0, endMs: end, cursor: pageParam },
        { agent: "", includeInternal: false, sort: "last_activity" },
        signal,
      ),
    getNextPageParam: (last) => last.next_cursor || undefined,
    retry: false,
  });
  const rows = [
    ...new Map(
      page.data?.pages
        .flatMap((p) => p.data)
        .filter((r) => r.trace_ref)
        .map((r) => [r.trace_ref!, r]),
    ).values(),
  ];
  const visible = rows.filter(
    (r) =>
      (!frozen || !training.some((m) => m.run.trace_ref === r.trace_ref)) &&
      [r.input_preview, r.output_preview, r.name, ...(r.agent_names ?? [])]
        .join(" ")
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const current = visible.find((r) => !marks.some((m) => m.run.trace_ref === r.trace_ref));
  const labeled = marks.filter((m): m is Mark & { label: string } => m.label !== null);
  const choices = labelsFor(definition.answer);
  const eligible = frozen ? labeled.length > 0 : new Set(labeled.map((m) => m.label)).size >= 2;
  function mark(runs: TraceSummary[], label: string | null) {
    const refs = new Set(runs.map((r) => r.trace_ref));
    const next = [...marks.filter((m) => !refs.has(m.run.trace_ref)), ...runs.map((run) => ({ run, label }))];
    if (next.filter((m) => m.label !== null).length > 64) {
      setError("Use up to 64 labeled traces per tuning run.");
      return;
    }
    setHistory([...history, marks]);
    setMarks(next);
    setSelection([]);
    setError("");
  }
  async function choose(label: string) {
    if (progress || departing) return;
    if (bulk) {
      mark(
        visible.filter((r) => selection.includes(r.trace_ref!)),
        label,
      );
      return;
    }
    if (!current) return;
    const node = card.current;
    if (node?.animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setDeparting(true);
      const direction = label === "No" && definition.answer.type === "yes_no" ? -1 : 1;
      const exit = node.animate(
        [
          { transform: "none", opacity: 1 },
          { transform: `translateX(${direction * 52}%) rotate(${direction * 7}deg)`, opacity: 0 },
        ],
        { duration: 180, easing: "ease-in", fill: "forwards" },
      );
      try {
        await exit.finished;
      } catch {
        return;
      } finally {
        setDeparting(false);
        exit.cancel();
      }
      if (!node.isConnected) return;
    }
    mark([current], label);
  }
  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    if (
      bulk ||
      result ||
      progress ||
      !current ||
      definition.answer.type !== "yes_no" ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.repeat
    )
      return;
    if (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable=true]"))
      return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    void choose(event.key === "ArrowLeft" ? "No" : "Yes");
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcut(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);
  async function tune() {
    if (controller.current || !eligible || departing) return;
    const active = new AbortController();
    controller.current = active;
    setError("");
    const examples: Example[] = labeled.map(({ run, label }) => ({
      trace_ref: run.trace_ref!,
      trace_id: run.trace_id,
      label,
      ...(definition.surface === "company_demo" && { sample: [traceTitle(run), previewText(run.output_preview ?? "")].filter(Boolean).join("\n\n") }),
    }));
    try {
      const candidate = await runTuning(
        tuningApi(token, active.signal),
        { ...definition, question: frozen?.question ?? definition.question },
        examples,
        frozen?.threshold ?? threshold,
        active.signal,
        setProgress,
        !!frozen,
      );
      if (!active.signal.aborted) setResult(candidate);
    } catch (cause) {
      if (!active.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not tune the signal.");
    } finally {
      controller.current = null;
      if (!active.signal.aborted) setProgress("");
    }
  }
  const more = page.hasNextPage && (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={page.isFetchingNextPage}
      onClick={() => void page.fetchNextPage()}
    >
      {page.isFetchingNextPage ? "Loading…" : "Load more traces"}
    </Button>
  );
  if (result) {
    const judged = [...result.results].sort((a, b) => Number(a.correct) - Number(b.correct));
    const lookup = new Map(labeled.map((m) => [m.run.trace_ref, m.run]));
    const uncovered = choices.filter((l) => !labeled.some((m) => m.label === l));
    return (
      <section className="space-y-5" aria-label="Tuning results">
        <TuningHeader
          title={`${result.correct} of ${judged.length} ${frozen ? "fresh" : "labeled"} traces agree`}
          backLabel="Edit labels"
          disabled={saving}
          onBack={() => setResult(undefined)}
        />
        <ScoreDistribution candidate={result} />
        <blockquote className="border-l-2 border-foreground/35 pl-4 text-sm leading-relaxed">
          {result.question}
        </blockquote>
        <ul className="max-h-64 overflow-y-auto divide-y border-y">
          {judged.map((r) => {
            const run = lookup.get(r.trace_ref)!;
            return (
              <li key={r.trace_ref} className="flex items-start gap-3 py-3">
                {r.correct ? (
                  <Check aria-label="Agrees" className="mt-1 size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <span className="text-sm font-semibold text-destructive" aria-label="Needs review">
                    !
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-1 break-words text-sm">{traceTitle(run)}</p>
                  <p className="text-xs text-muted-foreground">
                    You chose {r.label} · Judge {r.prediction}
                  </p>
                </div>
                <OpenTrace run={run} />
              </li>
            );
          })}
        </ul>
        {uncovered.length > 0 && (
          <p className="text-xs text-muted-foreground">No examples for {uncovered.join(", ")}.</p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {!frozen && (
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => {
                setTraining(marks);
                setFrozen(result);
                setResult(undefined);
                setMarks([]);
                setHistory([]);
                setBulk(false);
                setSearch("");
              }}
            >
              Try fresh traces
            </Button>
          )}
          <Button
            type="button"
            disabled={saving || !result.results.some((r) => r.verified)}
            onClick={() => onApply(frozen ?? result)}
          >
            {saving ? "Saving…" : "Save signal"} <ChevronRight />
          </Button>
        </div>
      </section>
    );
  }
  return (
    <section aria-label="Tune from traces" className="space-y-4">
      <TuningHeader
        title={definition.name}
        description={frozen ? "Test the same question on fresh traces." : undefined}
        backLabel={frozen ? "Back to results" : "Signal details"}
        disabled={!!progress || departing}
        onBack={() => {
          if (frozen) {
            setMarks(training);
            setResult(frozen);
            setFrozen(undefined);
            setHistory([]);
          } else onBack(marks);
        }}
      />
      <fieldset disabled={!!progress || departing} className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-md bg-muted p-0.5" role="group" aria-label="Review mode">
            {["One at a time", "Select traces"].map((label, i) => (
              <button
                type="button"
                key={label}
                aria-pressed={bulk === !!i}
                onClick={() => {
                  setBulk(!!i);
                  setSelection([]);
                  if (!i) setSearch("");
                }}
                className={
                  "rounded px-2.5 py-1.5 text-xs font-medium " +
                  (bulk === !!i ? "bg-background text-foreground shadow-sm" : "text-muted-foreground")
                }
              >
                {label}
              </button>
            ))}
          </div>
          <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
            {labeled.length} labeled
          </span>
        </div>
        {bulk && (
          <Input
            aria-label="Find traces"
            placeholder="Find a trace in this list…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        )}
        {page.isPending ? (
          <p role="status">Loading traces…</p>
        ) : page.isError ? (
          <Button variant="outline" size="sm" onClick={() => void page.refetch()}>
            Retry loading traces
          </Button>
        ) : bulk ? (
          <div className="max-h-72 overflow-y-auto rounded-md border">
            {visible.map((run) => (
              <label
                className="flex cursor-pointer items-start gap-3 border-b px-3 py-2.5 last:border-0"
                key={run.trace_ref}
              >
                <Checkbox
                  checked={selection.includes(run.trace_ref!)}
                  onCheckedChange={(on) =>
                    setSelection(on ? [...selection, run.trace_ref!] : selection.filter((r) => r !== run.trace_ref))
                  }
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 break-words text-sm">{traceTitle(run)}</span>
                  <span className="text-xs text-muted-foreground">
                    {marks.find((m) => m.run.trace_ref === run.trace_ref)?.label ?? run.name}
                  </span>
                </span>
              </label>
            ))}
            {!visible.length && (
              <p className="p-3 text-sm text-muted-foreground">No matching traces in this list.</p>
            )}
            {more}
          </div>
        ) : current ? (
          <div aria-live="polite" className="relative isolate px-1 pb-2">
            {visible.some(
              (r) => r.trace_ref !== current.trace_ref && !marks.some((m) => m.run.trace_ref === r.trace_ref),
            ) && (
              <div
                aria-hidden="true"
                className="absolute inset-x-4 bottom-0 top-2 -z-10 rotate-[1.4deg] rounded-xl border bg-muted/70"
              />
            )}
            <article
              ref={card}
              className="flex min-h-48 flex-col gap-4 rounded-xl border bg-card p-5 shadow-sm sm:p-6"
              key={current.trace_ref}
            >
              <TracePreview run={current} />
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">
                  {current.agent_names?.[0] || current.name} ·{" "}
                  {new Date(current.start_time).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                  })}
                </span>
                <OpenTrace run={current} />
              </div>
              {current.span_count > 0 && <TraceSteps run={current} />}
            </article>
          </div>
        ) : (
          <div className="rounded-lg border px-4 py-6 text-sm text-muted-foreground">
            {rows.length ? "You’ve reviewed these traces." : "No recorded traces yet."} {more}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <div
            className={
              definition.answer.type === "yes_no"
                ? "grid w-full grid-cols-2 gap-3"
                : choices.length === 3
                  ? "grid w-full gap-2 sm:grid-cols-3"
                  : "grid w-full gap-2 sm:grid-cols-2"
            }
            role="group"
            aria-label="Answer choices"
          >
            {(definition.answer.type === "yes_no" ? ["No", "Yes"] : choices).map((label) => (
              <Button
                key={label}
                type="button"
                variant="outline"
                className={
                  definition.answer.type === "yes_no"
                    ? "h-11 justify-center gap-2 text-sm " +
                      (label === "Yes"
                        ? "border-emerald-600/30 text-emerald-800 hover:bg-emerald-500/10 dark:text-emerald-300"
                        : "border-rose-600/25 text-rose-800 hover:bg-rose-500/10 dark:text-rose-300")
                    : "h-auto min-h-10 min-w-0 justify-start whitespace-normal px-3 py-2 text-left [overflow-wrap:anywhere]"
                }
                disabled={bulk ? !selection.length : !current}
                onClick={() => void choose(label)}
              >
                {definition.answer.type === "yes_no" && (label === "Yes" ? <Check /> : <X />)}
                {label}
              </Button>
            ))}
          </div>
          {!bulk && current && (
            <Button size="sm" variant="ghost" onClick={() => mark([current], null)}>
              Skip
            </Button>
          )}
          {history.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              onClick={() => {
                setMarks(history[history.length - 1]);
                setHistory(history.slice(0, -1));
              }}
            >
              <Undo2 /> Undo
            </Button>
          )}
        </div>
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {definition.surface === "company_demo" && (
        <p className="text-xs text-muted-foreground">Tuning these sample traces uses your gateway’s models. The signal is saved in this browser.</p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <p role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
          {progress ||
            (!eligible &&
              (frozen
                ? "Label a fresh trace to test the question."
                : definition.answer.type === "yes_no"
                  ? "Label at least one Yes and one No."
                  : "Label at least two different answers."))}
        </p>
        {progress ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              controller.current?.abort();
              setProgress("");
            }}
          >
            <LoaderCircle className="animate-spin" /> Cancel
          </Button>
        ) : (
          <Button size="sm" disabled={!eligible || departing} onClick={() => void tune()}>
            {frozen ? "Test question" : "Tune signal"}
          </Button>
        )}
      </div>
    </section>
  );
}
