"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Loader2, Plus, X } from "lucide-react";
import { fetchClient } from "../../../lib/http/api";
import { authHeaders } from "../../../lib/http/authHeaders";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Input } from "../../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { useLensAccessToken, useLensApi } from "../data/LensServices";
import { lensQueries } from "../data/queries";
import { configuredSignals, isYesNoSignal } from "../model/signals";
import { money } from "./ReportDocument";
import type { ReportPreset } from "./templates";
import type { ReportRequest } from "./types";

const PERIODS = {
  "1": "Last 24 hours",
  "7": "Last 7 days",
  "30": "Last 30 days",
  custom: "Custom dates",
};
const localTime = (value: string) => {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
};

export function reportTimeRangeError(
  start: number,
  end: number,
  now = Date.now(),
): string | null {
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= end ||
    end - start > 30 * 86_400_000
  ) {
    return "Choose a time range of up to 30 days.";
  }
  if (end > now + 60_000) {
    return "Choose a To time no later than one minute from now.";
  }
  return null;
}

export function reportTraceLimitError(value: string): string | null {
  if (!value.trim()) return null;
  const limit = Number(value);
  return Number.isInteger(limit) && limit >= 1 && limit <= 1000
    ? null
    : "Choose a whole number from 1 to 1,000, or leave Maximum traces blank.";
}

function Choice({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: Record<string, string>;
  onChange: (value: string) => void;
}) {
  return (
    <Select
      value={value}
      items={options}
      onValueChange={(next: string | null) => next !== null && onChange(next)}
    >
      <SelectTrigger aria-label={label} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(options).map(([key, name]) => (
          <SelectItem key={key} value={key}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ReportForm({
  preset,
  initial,
  initialAgent,
  agents,
  configured,
  demo,
  readOnly,
  active,
  pending,
  error,
  onRun,
}: {
  preset: ReportPreset;
  initial?: ReportRequest;
  initialAgent?: string;
  agents: string[];
  configured: boolean;
  demo: boolean;
  readOnly: boolean;
  active: boolean;
  pending: boolean;
  error: Error | null;
  onRun: (request: ReportRequest) => void;
}) {
  const api = useLensApi();
  const accessToken = useLensAccessToken();
  const signals = useQuery(lensQueries.signalConfig(api));
  const [question, setQuestion] = useState(
    initial?.question || preset.question,
  );
  const [instructions, setInstructions] = useState(
    initial?.instructions ?? preset.instructions,
  );
  const [period, setPeriod] = useState(initial ? "custom" : "7");
  const [end, setEnd] = useState(() =>
    localTime(initial?.end ?? new Date().toISOString()),
  );
  const [start, setStart] = useState(() =>
    localTime(
      initial?.start ?? new Date(Date.now() - 7 * 86_400_000).toISOString(),
    ),
  );
  const [selected, setSelected] = useState(
    initial?.agents ?? (initialAgent ? [initialAgent] : []),
  );
  const [allAgents, setAllAgents] = useState(
    initial
      ? initial.agents.length === 0
      : !initialAgent && preset.audience === "Any agent",
  );
  const [signal, setSignal] = useState(initial?.signal_id ?? "");
  const [filters, setFilters] = useState(initial?.filters ?? []);
  const [budget, setBudget] = useState(String(initial?.budget_usd ?? 10));
  const [maxTraces, setMaxTraces] = useState(
    initial?.max_traces === undefined ? "" : String(initial.max_traces),
  );
  const endMs = new Date(end).getTime();
  const startMs =
    period === "custom"
      ? new Date(start).getTime()
      : endMs - Number(period) * 86_400_000;
  const dateError = reportTimeRangeError(startMs, endMs);
  const traceLimitError = reportTraceLimitError(maxTraces);
  const validBudget = Number(budget) >= 0.000001 && Number(budget) <= 10;
  const completeFilters = filters.every(
    ({ key, value }) => Boolean(key.trim()) === Boolean(value.trim()),
  );
  const validText =
    Boolean(question.trim()) &&
    new TextEncoder().encode(question.trim()).length <= 2000 &&
    new TextEncoder().encode(instructions).length <= 8000;
  const validScope =
    allAgents || (selected.length > 0 && selected.length <= 25);
  const valid =
    !dateError &&
    !traceLimitError &&
    validBudget &&
    completeFilters &&
    validText &&
    validScope;
  const request = useMemo<ReportRequest | null>(
    () =>
      valid
        ? {
            template: preset.template,
            question: question.trim(),
            instructions: instructions.trim(),
            start: new Date(startMs).toISOString(),
            end: new Date(endMs).toISOString(),
            agents: allAgents ? [] : selected,
            filters: filters
              .filter(({ key }) => key.trim())
              .map(({ key, value }) => ({
                key: key.trim(),
                value: value.trim(),
              })),
            ...(signal ? { signal_id: signal } : {}),
            ...(maxTraces.trim() ? { max_traces: Number(maxTraces) } : {}),
            budget_usd: Number(budget),
          }
        : null,
    [
      valid,
      preset.template,
      question,
      instructions,
      startMs,
      endMs,
      allAgents,
      selected,
      filters,
      signal,
      budget,
      maxTraces,
    ],
  );
  const [settled, setSettled] = useState<ReportRequest | null>(null);
  useEffect(() => {
    const timeout = setTimeout(() => setSettled(request), 400);
    return () => clearTimeout(timeout);
  }, [request]);
  const current = settled === request;
  const plan = useQuery({
    queryKey: ["report-plan", accessToken, settled],
    queryFn: async ({ signal: abort }) => {
      if (!settled) throw new Error("Choose a valid report scope");
      const result = await fetchClient.POST("/lens/admin/reports/plan", {
        headers: authHeaders(accessToken),
        body: settled,
        signal: abort,
      });
      if (!result.data)
        throw new Error("The report scope could not be checked. Try again.");
      return result.data;
    },
    enabled:
      Boolean(settled) && current && configured && !demo && !readOnly && active,
    retry: false,
    staleTime: 30_000,
  });
  const ready =
    configured &&
    !demo &&
    !readOnly &&
    active &&
    current &&
    Boolean(request && plan.data) &&
    !plan.data?.issue &&
    !plan.isFetching &&
    !plan.isError;
  const availableAgents = [...new Set([...agents, ...selected])];
  const signalOptions = {
    "": "All traces",
    ...Object.fromEntries(
      configuredSignals(signals.data)
        .filter(isYesNoSignal)
        .map(({ id, name }) => [id, name]),
    ),
  };
  return (
    <form
      className="max-w-3xl space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && request && !pending) onRun(request);
      }}
    >
      <fieldset disabled={pending} className="space-y-6">
        <label className="grid gap-2 text-sm font-medium">
          Question
          <Textarea
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            maxLength={2000}
            placeholder="What would you like to understand about your agents?"
            className="min-h-20 text-base font-normal"
          />
        </label>
        <label className="grid gap-2 text-sm font-medium">
          What to look for
          <Textarea
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            maxLength={8000}
            placeholder="Add context, areas to examine, or what a useful answer should include."
            className="min-h-32 font-normal leading-6"
          />
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <p className="text-sm font-medium">Agents</p>
            <Popover>
              <PopoverTrigger
                aria-label="Agents"
                render={
                  <Button
                    variant="outline"
                    className="w-full justify-between font-normal"
                  />
                }
              >
                <span className="truncate">
                  {allAgents
                    ? "All agents"
                    : selected.length === 0
                      ? "Select agents"
                      : selected.length === 1
                        ? selected[0]
                        : `${selected.length} agents`}
                </span>
                <ChevronDown aria-hidden className="size-4" />
              </PopoverTrigger>
              <PopoverContent align="start" className="gap-3">
                <label className="flex items-center gap-2">
                  <Checkbox
                    checked={allAgents}
                    onCheckedChange={(checked) => {
                      setAllAgents(checked === true);
                      setSelected([]);
                    }}
                  />
                  All agents
                </label>
                <div className="grid max-h-60 gap-3 overflow-y-auto border-t pt-3">
                  {availableAgents.map((agent) => (
                    <label key={agent} className="flex items-center gap-2">
                      <Checkbox
                        checked={!allAgents && selected.includes(agent)}
                        onCheckedChange={(checked) => {
                          setAllAgents(false);
                          setSelected((prior) =>
                            checked
                              ? [...prior, agent]
                              : prior.filter((entry) => entry !== agent),
                          );
                        }}
                      />
                      <span className="break-words">{agent}</span>
                    </label>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">Time range</p>
            <Choice
              label="Time range"
              value={period}
              options={PERIODS}
              onChange={setPeriod}
            />
          </div>
        </div>
        {period === "custom" && (
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-2 text-sm">
              From
              <Input
                type="datetime-local"
                value={start}
                onChange={(event) => setStart(event.target.value)}
              />
            </label>
            <label className="grid gap-2 text-sm">
              To
              <Input
                type="datetime-local"
                value={end}
                onChange={(event) => setEnd(event.target.value)}
              />
            </label>
          </div>
        )}
        <details className="border-y py-3">
          <summary className="cursor-pointer text-sm font-medium">
            More options{filters.length || signal ? " · filters applied" : ""}
          </summary>
          <div className="space-y-4 pt-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <p className="text-sm font-medium">
                  Only traces matching a signal
                </p>
                <Choice
                  label="Saved signal"
                  value={signal}
                  options={signalOptions}
                  onChange={setSignal}
                />
              </div>
            </div>
            {signals.isError && (
              <p role="alert" className="text-sm">
                Saved signals could not be loaded.{" "}
                <Button
                  type="button"
                  variant="link"
                  onClick={() => void signals.refetch()}
                >
                  Retry
                </Button>
              </p>
            )}
            {filters.map((filter, index) => (
              <div key={index} className="flex items-center gap-2">
                <Input
                  aria-label={`Metadata key ${index + 1}`}
                  placeholder="Metadata key"
                  maxLength={256}
                  value={filter.key}
                  onChange={(event) =>
                    setFilters((prior) =>
                      prior.map((entry, i) =>
                        i === index
                          ? { ...entry, key: event.target.value }
                          : entry,
                      ),
                    )
                  }
                />
                <Input
                  aria-label={`Metadata value ${index + 1}`}
                  placeholder="Value"
                  maxLength={1024}
                  value={filter.value}
                  onChange={(event) =>
                    setFilters((prior) =>
                      prior.map((entry, i) =>
                        i === index
                          ? { ...entry, value: event.target.value }
                          : entry,
                      ),
                    )
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove filter ${index + 1}`}
                  onClick={() =>
                    setFilters((prior) => prior.filter((_, i) => i !== index))
                  }
                >
                  <X aria-hidden />
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={filters.length >= 10}
              onClick={() =>
                setFilters((prior) => [...prior, { key: "", value: "" }])
              }
            >
              <Plus aria-hidden />
              Add metadata filter
            </Button>
          </div>
        </details>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="grid content-start gap-2 text-sm font-medium">
            Analysis spending limit (USD)
            <Input
              type="number"
              min="0.000001"
              max="10"
              step="any"
              value={budget}
              onChange={(event) => setBudget(event.target.value)}
            />
          </label>
          <div className="space-y-2">
            <label className="grid gap-2 text-sm font-medium">
              Maximum traces (optional)
              <Input
                type="number"
                min="1"
                max="1000"
                step="1"
                placeholder="100"
                value={maxTraces}
                aria-describedby="report-max-traces-help"
                onChange={(event) => setMaxTraces(event.target.value)}
              />
            </label>
            <p
              id="report-max-traces-help"
              className="text-xs text-muted-foreground"
            >
              Leave blank to select up to 100 traces. Maximum 1,000.
            </p>
          </div>
        </div>
      </fieldset>
      <div className="space-y-3">
        <div
          aria-live="polite"
          className="space-y-1 text-sm text-muted-foreground"
        >
          {readOnly ? (
            <p>An administrator can generate this report.</p>
          ) : !validScope ? (
            <p>
              {selected.length > 25
                ? "Select up to 25 agents, or choose All agents."
                : `Select the ${preset.audience.toLowerCase()} you want to review, or choose All agents.`}
            </p>
          ) : dateError ? (
            <p role="alert">{dateError}</p>
          ) : traceLimitError ? (
            <p role="alert">{traceLimitError}</p>
          ) : !validBudget ? (
            <p role="alert">
              Choose a spending limit between $0.000001 and $10.
            </p>
          ) : !completeFilters ? (
            <p role="alert">
              Enter both a key and a value for each metadata filter.
            </p>
          ) : !validText ? (
            <p>
              {question.trim()
                ? "Shorten the question or instructions to continue."
                : "Enter the question you want this report to answer."}
            </p>
          ) : demo ? (
            <p>Switch off Demo data to generate a report on your traces.</p>
          ) : !configured ? (
            <p>Connect an analysis model to generate this report.</p>
          ) : !current || plan.isFetching ? (
            <p className="flex items-center gap-2">
              <Loader2 aria-hidden className="size-4 animate-spin" />
              Checking matching traces…
            </p>
          ) : plan.isError ? (
            <p role="alert">
              {plan.error.message}{" "}
              <Button
                type="button"
                variant="link"
                onClick={() => void plan.refetch()}
              >
                Retry
              </Button>
            </p>
          ) : plan.data?.issue ? (
            <p role="alert">{plan.data.issue}</p>
          ) : plan.data ? (
            <>
              <p>
                {plan.data.metrics.traces.toLocaleString()} matching traces ·{" "}
                {plan.data.sampled_traces.toLocaleString()} selected for
                analysis
              </p>
              <p>
                {plan.data.estimated_cost_usd === null
                  ? `Stops at your spending limit of ${money(Number(budget))}.`
                  : `Estimated analysis cost ${money(plan.data.estimated_cost_usd)} · Limit ${money(Number(budget))}`}
              </p>
            </>
          ) : null}
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error.message}
          </p>
        )}
        <Button type="submit" disabled={!ready || pending}>
          {pending && <Loader2 aria-hidden className="animate-spin" />}
          {pending ? "Starting report…" : "Generate report"}
        </Button>
        {ready && (
          <p className="text-xs text-muted-foreground">
            The analysis agent can read full selected traces and delegate parts
            of the review.
          </p>
        )}
      </div>
    </form>
  );
}
