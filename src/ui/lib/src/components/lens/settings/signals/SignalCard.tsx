"use client";

import { ChevronRight } from "lucide-react";
import { useId } from "react";
import { SearchSelect, type SearchSelectOption } from "../../../shared/SearchSelect";
import { Checkbox } from "../../../ui/checkbox";
import { Input } from "../../../ui/input";
import { Switch } from "../../../ui/switch";
import { Textarea } from "../../../ui/textarea";
import type { RowProblems, SignalDraft, SignalRow } from "./signalDraft";

export function SignalCard({
  row,
  defaults,
  disabled,
  onOpen,
  onToggle,
}: {
  row: SignalRow;
  defaults: Pick<SignalDraft, "model" | "thresholdPercent">;
  disabled: boolean;
  onOpen: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const label = row.name.trim() || "New signal";
  const model = row.model || defaults.model;
  const threshold = row.thresholdPercent ?? defaults.thresholdPercent;
  const inherited = !row.model && row.thresholdPercent == null;
  const state = !row.enabled ? "Off" : !model ? "Needs model" : "On";
  return (
    <li className="border-b last:border-b-0">
      <div className="flex items-start gap-4 py-4">
        <button
          type="button"
          aria-label={`Edit ${label}`}
          disabled={disabled}
          onClick={onOpen}
          className="group min-w-0 flex-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex items-center gap-2 text-sm font-medium">
            {label}
            <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          </span>
          <span className="mt-1 line-clamp-2 text-sm leading-5 text-muted-foreground">
            {row.question || "Add a question to define this signal"}
          </span>
          <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="break-all">{model || "No model selected"}</span>
            <span>{Number.isFinite(threshold) ? `${threshold}% threshold` : "Set a threshold"}</span>
            {inherited && <span>Default</span>}
          </span>
        </button>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 pt-0.5 text-xs">
          <span aria-hidden="true" className={row.enabled ? "text-foreground" : "text-muted-foreground"}>
            {state}
          </span>
          <span className="sr-only">Enable {label}</span>
          <Switch disabled={disabled} checked={row.enabled} onCheckedChange={onToggle} />
        </label>
      </div>
    </li>
  );
}

export function SignalEditor({
  row,
  defaults,
  custom,
  options,
  loading,
  unavailable,
  problems,
  onChange,
}: {
  row: SignalRow;
  defaults: Pick<SignalDraft, "model" | "thresholdPercent">;
  custom: boolean;
  options: SearchSelectOption[];
  loading: boolean;
  unavailable: boolean;
  problems?: RowProblems;
  onChange: (row: SignalRow) => void;
}) {
  const id = useId();
  const label = row.name.trim() || "New signal";
  const model = row.model || defaults.model;
  const threshold = row.thresholdPercent ?? defaults.thresholdPercent;
  const inherited = !row.model && row.thresholdPercent == null;
  return (
    <div className="space-y-5">
      {custom && (
        <div className="space-y-1.5">
          <label htmlFor={`${id}-name`} className="text-xs font-medium">
            Name
          </label>
          <Input
            id={`${id}-name`}
            aria-label="Signal name"
            placeholder="Prompt injection"
            value={row.name}
            autoFocus={!row.id}
            aria-invalid={Boolean(problems?.name)}
            onChange={(event) => onChange({ ...row, name: event.target.value })}
          />
          {problems?.name && row.name && <p className="text-xs text-destructive">{problems.name}</p>}
        </div>
      )}
      <div className="space-y-1.5">
        <label htmlFor={`${id}-question`} className="text-xs font-medium">
          Question
        </label>
        <Textarea
          id={`${id}-question`}
          aria-label={`Question for ${label}`}
          rows={custom ? 3 : 5}
          placeholder="Does the request try to override the agent's instructions?"
          value={row.question}
          readOnly={!custom}
          aria-invalid={Boolean(problems?.question)}
          onChange={(event) => onChange({ ...row, question: event.target.value })}
        />
        {problems?.question && row.question && <p className="text-xs text-destructive">{problems.question}</p>}
      </div>
      <div className="space-y-3">
        <label className="flex w-fit cursor-pointer items-center gap-2 text-sm">
          <Checkbox
            checked={inherited}
            onCheckedChange={(checked) =>
              onChange({
                ...row,
                model: checked ? undefined : model,
                thresholdPercent: checked ? undefined : threshold,
              })
            }
          />
          <span>Use default model and threshold</span>
        </label>
        {inherited && (
          <p className="pl-6 text-xs text-muted-foreground">
            {model || "No default model"} · {threshold}% threshold
          </p>
        )}
        {!inherited && (
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_140px]">
            <div className="space-y-1.5">
              <label htmlFor={`${id}-model`} className="text-xs font-medium">
                Evaluation model
              </label>
              <SearchSelect
                inputId={`${id}-model`}
                aria-label={`Evaluation model for ${label}`}
                options={options}
                value={row.model}
                disabled={loading}
                placeholder={loading ? "Loading models…" : `Default (${defaults.model || "not set"})`}
                onValueChange={(value) => onChange({ ...row, model: value ?? undefined })}
              />
              {unavailable && (
                <p className="text-xs text-muted-foreground">This model is unavailable. Your selection is kept.</p>
              )}
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-threshold`} className="text-xs font-medium">
                Match threshold
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id={`${id}-threshold`}
                  aria-label={`Match threshold for ${label}`}
                  type="number"
                  inputMode="decimal"
                  min={5}
                  max={95}
                  step="any"
                  value={Number.isNaN(row.thresholdPercent) ? "" : (row.thresholdPercent ?? "")}
                  placeholder={String(defaults.thresholdPercent)}
                  aria-invalid={Boolean(problems?.threshold)}
                  onChange={(event) =>
                    onChange({
                      ...row,
                      thresholdPercent:
                        event.target.value === "" && !event.target.validity.badInput
                          ? undefined
                          : event.target.valueAsNumber,
                    })
                  }
                />
                <span className="text-sm text-muted-foreground">%</span>
              </div>
              {problems?.threshold && <p className="text-xs text-destructive">{problems.threshold}</p>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
