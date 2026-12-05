"use client";

import { ArrowDown, ArrowUp, ChevronRight, Plus, X } from "lucide-react";
import { useId, useLayoutEffect, useRef } from "react";
import { SearchSelect, type SearchSelectOption } from "../../../shared/SearchSelect";
import { Button } from "../../../ui/button";
import { Checkbox } from "../../../ui/checkbox";
import { Input } from "../../../ui/input";
import { Switch } from "../../../ui/switch";
import { Textarea } from "../../../ui/textarea";
import { SegmentedControl } from "../../profiles/SegmentedControl";
import { ANSWER_LIMITS, type DraftAnswer, type RowProblems, type SignalDraft, type SignalRow } from "./signalDraft";

const ANSWER_TYPES = [
  { value: "yes_no", label: "Yes/No" },
  { value: "choice", label: "Choice" },
  { value: "score", label: "Score" },
] as const;

function TypedAnswerFields({
  answer,
  problem,
  onChange,
}: {
  answer: DraftAnswer;
  problem?: string;
  onChange: (answer: DraftAnswer) => void;
}) {
  const labels = answer.type === "choice" ? answer.options.map(({ label }) => label) : answer.levels;
  const noun = answer.type === "choice" ? "option" : "level";
  const lastRow = useRef<HTMLDivElement>(null);
  const addedRowCount = useRef<number>(null);
  useLayoutEffect(() => {
    if (addedRowCount.current !== labels.length) return;
    addedRowCount.current = null;
    lastRow.current?.scrollIntoView?.({ block: "center" });
  }, [labels.length]);
  const updateLabel = (index: number, label: string) =>
    onChange(
      answer.type === "choice"
        ? {
            ...answer,
            options: answer.options.map((option, i) => (i === index ? { ...option, label } : option)),
          }
        : {
            ...answer,
            levels: answer.levels.map((level, i) => (i === index ? label : level)),
          },
    );
  const remove = (index: number) =>
    onChange(
      answer.type === "choice"
        ? { ...answer, options: answer.options.filter((_, i) => i !== index) }
        : { ...answer, levels: answer.levels.filter((_, i) => i !== index) },
    );
  const move = (index: number, offset: number) => {
    if (answer.type !== "score") return;
    const target = index + offset;
    onChange({
      ...answer,
      levels: answer.levels.map((level, i) =>
        i === index ? answer.levels[target] : i === target ? answer.levels[index] : level,
      ),
    });
  };
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {answer.type === "choice" ? "Choose one option for each run." : "Order levels from lowest to highest."}
      </p>
      <div className="space-y-2">
        {labels.map((label, index) => {
          const name = `${noun === "option" ? "Option" : "Level"} ${noun === "option" ? index + 1 : index}`;
          return (
            <div
              key={index}
              ref={index === labels.length - 1 ? lastRow : undefined}
              className="flex flex-wrap items-center gap-2"
            >
              {answer.type === "score" && (
                <span className="w-4 text-center text-xs tabular-nums text-muted-foreground">{index}</span>
              )}
              <Input
                className="min-w-24 flex-1"
                aria-label={name}
                placeholder={name}
                value={label}
                onChange={(event) => updateLabel(index, event.target.value)}
              />
              {answer.type === "choice" ? (
                <label className="flex items-center gap-2 text-xs">
                  <Checkbox
                    aria-label={`Alert when answer is ${label || name.toLowerCase()}`}
                    checked={answer.options[index].alert}
                    onCheckedChange={(alert) =>
                      onChange({
                        ...answer,
                        options: answer.options.map((option, i) => (i === index ? { ...option, alert } : option)),
                      })
                    }
                  />
                  <span aria-hidden="true">Alert when answer is</span>
                </label>
              ) : (
                <>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Move ${name.toLowerCase()} up`}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Move ${name.toLowerCase()} down`}
                    disabled={index === labels.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDown />
                  </Button>
                </>
              )}
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${name.toLowerCase()}`}
                disabled={labels.length <= 2}
                onClick={() => remove(index)}
              >
                <X />
              </Button>
            </div>
          );
        })}
      </div>
      <Button
        variant="ghost"
        size="sm"
        disabled={labels.length >= ANSWER_LIMITS[answer.type]}
        onClick={() => {
          addedRowCount.current = labels.length + 1;
          onChange(
            answer.type === "choice"
              ? {
                  ...answer,
                  options: [...answer.options, { label: "", alert: false }],
                }
              : { ...answer, levels: [...answer.levels, ""] },
          );
        }}
      >
        <Plus /> Add {noun}
      </Button>
      {answer.type === "score" && (
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium">Alert when score is between min and max</legend>
          <div className="grid grid-cols-2 gap-2">
            {(["min", "max"] as const).map((bound) => (
              <Input
                key={bound}
                aria-label={bound === "min" ? "Minimum alert score" : "Maximum alert score"}
                placeholder={bound === "min" ? "No minimum" : "No maximum"}
                type="number"
                min={0}
                max={labels.length - 1}
                step="any"
                value={Number.isNaN(answer[bound]) ? "" : (answer[bound] ?? "")}
                onChange={(event) =>
                  onChange({
                    ...answer,
                    [bound]:
                      event.target.value === "" && !event.target.validity.badInput
                        ? undefined
                        : event.target.valueAsNumber,
                  })
                }
              />
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Leave both blank to turn off alerts for this signal.</p>
        </fieldset>
      )}
      {problem && <p className="text-xs text-destructive">{problem}</p>}
    </div>
  );
}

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
            <span>
              {row.answer
                ? row.answer.type === "choice"
                  ? "Choice"
                  : "Score"
                : Number.isFinite(threshold)
                  ? `${threshold}% threshold`
                  : "Set a threshold"}
            </span>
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
  hideQuestion = false,
  workspaceModel = false,
  row,
  defaults,
  custom,
  options,
  loading,
  unavailable,
  problems,
  onChange,
}: {
  hideQuestion?: boolean;
  workspaceModel?: boolean;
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
      {!hideQuestion && (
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
      )}
      {custom && (
        <div className="space-y-2">
          <p className="text-xs font-medium">Answer type</p>
          <SegmentedControl
            label="Answer type"
            options={ANSWER_TYPES}
            value={row.answer?.type ?? "yes_no"}
            onChange={(type) => {
              if (type === (row.answer?.type ?? "yes_no")) return;
              onChange({
                ...row,
                answer:
                  type === "choice"
                    ? {
                        type,
                        options: [
                          { label: "", alert: false },
                          { label: "", alert: false },
                        ],
                      }
                    : type === "score"
                      ? { type, levels: ["", ""] }
                      : undefined,
                thresholdPercent: undefined,
              });
            }}
          />
          {row.answer && (
            <TypedAnswerFields
              answer={row.answer}
              problem={problems?.answer}
              onChange={(answer) => onChange({ ...row, answer })}
            />
          )}
        </div>
      )}
      {hideQuestion && !defaults.model && options.length > 0 && (
        <div className="space-y-1.5">
          <label htmlFor={id + "-tuning-model"} className="text-xs font-medium">
            Evaluation model
          </label>
          <SearchSelect
            inputId={id + "-tuning-model"}
            options={options}
            value={row.model}
            placeholder="Choose a model"
            onValueChange={(value) => onChange({ ...row, model: value || undefined })}
          />
        </div>
      )}
      {!hideQuestion && (
        <div className="space-y-3">
          {!workspaceModel && (
            <label className="flex w-fit cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={inherited}
                onCheckedChange={(checked) =>
                  onChange({
                    ...row,
                    model: checked ? undefined : model,
                    thresholdPercent: checked || row.answer ? undefined : threshold,
                  })
                }
              />
              <span>{row.answer ? "Use default model" : "Use default model and threshold"}</span>
            </label>
          )}
          {workspaceModel && <p className="text-xs text-muted-foreground">Decision model · {defaults.model}</p>}
          {inherited && !workspaceModel && (
            <p className="pl-6 text-xs text-muted-foreground">
              {model || "No default model"}
              {!row.answer && ` · ${threshold}% threshold`}
            </p>
          )}
          {(!inherited || workspaceModel) && (
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_140px]">
              {!workspaceModel && (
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
              )}
              {!row.answer && (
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
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
