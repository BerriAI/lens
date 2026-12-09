"use client";
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ChevronRight, Plus } from "lucide-react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "../../ui/dialog";
import { GatewayConnection } from "../settings/GatewayConnection";
import { TuneSignalDialog } from "../settings/signals/TuneSignalDialog";
import { SignalEditor as DecisionFields } from "../settings/signals/SignalCard";
import { draftFrom, draftProblems, configFrom, newRow, type SignalRow } from "../settings/signals/signalDraft";
import { SignalGuardrailExport } from "../settings/signals/SignalGuardrailExports";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { useLensHost } from "../../../host/LensHost";
import { defaultConfig } from "./types";
import { DEFAULT_SIGNAL_THRESHOLD, SIGNAL_LIBRARY } from "../model/signals";
import { modelRoles, recommendedModel, type ModelRole, type ModelSelection } from "./modelSetup";
import type { CompanySignal, Config, Field, Models } from "./types";
export type Save = (config: Config, analyzeRecent?: boolean) => Promise<void>;
const signalPresets: readonly CompanySignal[] = [
  ...SIGNAL_LIBRARY.filter(({ id }) => ["user_frustration", "missing_capability", "repeated_request"].includes(id))
    .map(({ id, name, question }) => ({ id, name, question, kind: "decision" as const, threshold: DEFAULT_SIGNAL_THRESHOLD })),
  { id: "step-errors", name: "Multiple step errors", kind: "metadata", field: "tool_errors", minimum: 2 },
  { id: "tool-heavy", name: "Tool-heavy run", kind: "metadata", field: "tool_calls", minimum: 100 },
];
const fieldLabels: Record<Field, string> = {
  tool_errors: "Step errors",
  tool_calls: "Tool calls",
  input_tokens: "Input tokens",
  output_tokens: "Output tokens",
};
const control = "w-full rounded-md border bg-background px-3 py-2 text-sm";
export function ModelSetup({
  config,
  models,
  save,
  close,
  demo,
  canManage,
  refresh,
  sampleLimit,
  catalogState,
}: {
  config: Config;
  models: Models;
  save: Save;
  close: () => void;
  demo: boolean;
  canManage: boolean;
  refresh: () => Promise<void>;
  sampleLimit?: number;
  catalogState: "loading" | "failed" | "ready";
}) {
  const { GatewaySetup } = useLensHost();
  const [overrides, setOverrides] = useState<Partial<ModelSelection>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const reload = useMutation({ mutationFn: refresh });
  const selection = (key: ModelRole, choices: string[]) => overrides[key] ?? (config[key] || recommendedModel(key, choices));
  const fields = modelRoles.map((role) => {
    const choices = models[role.catalog] ?? [];
    return { ...role, choices, value: selection(role.key, choices) };
  });
  const complete = fields.every((field) => field.choices.includes(field.value));
  const changed = fields.some(({ key, value }) => value !== (config[key] ?? ""));
  const missing = fields.filter((field) => !field.choices.length);
  const canSave = catalogState === "ready" && (complete || (changed && fields.some((field) => field.value)));
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const next = { ...config };
      for (const { key, value } of fields) next[key] = value;
      await save(next, complete && !!sampleLimit);
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && close()}>
      <DialogContent className="max-h-[90vh] overflow-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Set up your models</DialogTitle>
          <DialogDescription>Choose four model roles from your gateway to unlock analysis. You can browse traces anytime.</DialogDescription>
        </DialogHeader>
        {canManage ? (
          <>
            <div className="grid gap-3">
              {fields.map(({ key, label, purpose, choices, value }) => (
                <div key={key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-3">
                  <div>
                    <span id={key + "-label"} className="text-sm font-medium">{label}</span>
                    <p id={key + "-purpose"} className="text-xs text-muted-foreground">{purpose}</p>
                  </div>
                  <Select value={value || null} disabled={busy || !choices.length} onValueChange={(v) => setOverrides((prev) => ({ ...prev, [key]: v ?? "" }))}>
                    <SelectTrigger aria-labelledby={key + "-label"} aria-describedby={key + "-purpose"} className="w-full min-w-0">
                      <SelectValue placeholder={catalogState === "loading" ? "Loading…" : choices.length ? "Select a model" : "Unavailable"} />
                    </SelectTrigger>
                    <SelectContent>
                      {value && !choices.includes(value) && <SelectItem value={value} disabled>{value} (unavailable)</SelectItem>}
                      {choices.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </div>
            {(catalogState !== "ready" || missing.length > 0) && (
              <div className="space-y-2 text-sm">
                <p role="status">{catalogState === "loading" ? "Checking gateway models…" : catalogState === "failed" ? "Could not load gateway models." :
                  "Add " + [...new Set(missing.map((field) => field.catalog === "chat" ? "a chat model" : "a" + (field.catalog === "embedding" ? "n embedding" : " decision") + " model"))].join(" and ") + " to your gateway, then refresh."}</p>
                {!demo && catalogState === "ready" && !fields.some((field) => field.choices.length) && (
                  <><GatewayConnection />{GatewaySetup && <details><summary>Set up your gateway</summary><GatewaySetup /></details>}</>
                )}
                {!demo && catalogState !== "loading" && (catalogState === "failed" || fields.some(field => field.choices.length > 0)) && (
                  <Button variant="outline" size="sm" disabled={reload.isPending} onClick={() => reload.mutate()}>
                    {reload.isPending ? "Refreshing…" : "Refresh models"}
                  </Button>
                )}
                {reload.isError && <p role="alert">Could not refresh the gateway models. Try again.</p>}
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              {complete ? (sampleLimit ? `Lens will analyze up to ${sampleLimit} recent sessions and new work. Model calls are billed through your gateway.` : "Model calls for analysis and daily skills are billed through your gateway.") : "You can save your progress. Analysis starts when all four roles are set."}
            </p>
            {error && <p role="alert">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
              <Button disabled={busy || !canSave} onClick={submit}>{busy ? "Saving…" : !complete ? "Save progress" : sampleLimit ? "Save and analyze recent work" : "Save models"}</Button>
            </div>
          </>
        ) : <p className="text-sm">Ask your workspace administrator to set up the four model roles.</p>}
      </DialogContent>
    </Dialog>
  );
}

export function Categories({ config, save, close }: { config: Config; save: Save; close: () => void }) {
  const [names, setNames] = useState(config.categories);
  const [catalog, setCatalog] = useState(() => [
    ...new Set([...defaultConfig.categories, ...(config.disabled_categories ?? []), ...config.categories]),
  ]);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  return (
    <Dialog open onOpenChange={(v) => !v && close()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Work categories</DialogTitle>
          <DialogDescription>
            Choose the categories Lens can assign. Other catches work outside this list.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-72 overflow-auto">
          {catalog.map((c) => (
            <label key={c} className="flex items-center gap-2 py-1.5 text-sm">
              <input
                type="checkbox"
                checked={names.includes(c)}
                onChange={(e) => setNames(e.target.checked ? [...names, c] : names.filter((n) => n !== c))}
              />
              {c}
            </label>
          ))}
        </div>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const val = name.trim();
            if (val && ![...names, "Other"].some((n) => n.toLowerCase() === val.toLowerCase())) {
              if (!catalog.includes(val)) setCatalog([...catalog, val]);
              setNames([...names, val]);
              setName("");
            }
          }}
        >
          <Input
            aria-label="New category"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            placeholder="New category"
          />
          <Button type="submit" variant="outline">
            Add
          </Button>
        </form>
        <Button
          onClick={async () => {
            try {
              await save({
                ...config,
                categories: names,
                disabled_categories: catalog.filter((c) => !names.includes(c)),
              });
              close();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          Save categories
        </Button>
        {error && <p role="alert">{error}</p>}
      </DialogContent>
    </Dialog>
  );
}
export function Signals({
  config,
  counts,
  analyzed,
  openSetup,
  save,
  manage,
  demo,
  openTraces,
}: {
  config: Config;
  counts?: Record<string, number>;
  analyzed?: number;
  openSetup: () => void;
  save: Save;
  manage: boolean;
  demo: boolean;
  openTraces?: (key: string) => void;
}) {
  const [tuning, setTuning] = useState<SignalRow | null>(null);
  const [editing, setEditing] = useState<CompanySignal | null>(null);
  const defaults = { model: config.model, thresholdPercent: 90 };
  const rows = draftFrom({
    model: config.model,
    threshold: 0.9,
    signals: config.signals.flatMap((s) => (s.kind === "decision" ? [s] : [])),
  }).rows;
  const saveRule = async (rule: CompanySignal) => {
    if (config.signals.some((s) => s.id !== rule.id && s.name.trim().toLowerCase() === rule.name.toLowerCase()))
      throw new Error("Another signal has this name.");
    await save({
      ...config,
      signals: config.signals.some((s) => s.id === rule.id)
        ? config.signals.map((s) => (s.id === rule.id ? rule : s))
        : [...config.signals, rule],
    });
    setEditing(null);
  };
  return (
    <div className="space-y-4">
      <div className="flex justify-between gap-4">
        <h2 className="text-lg font-semibold">Trace signals</h2>
        {manage && (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const row = newRow(crypto.randomUUID());
                setTuning({ ...row, id: row.key });
              }}
            >
              Tune from traces
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
                <Plus /> Add signal
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {(["decision", "metadata"] as const).map((kind) => (
                  <DropdownMenuGroup key={kind}>
                    <DropdownMenuLabel>{kind === "decision" ? "Model questions" : "Metadata rules"}</DropdownMenuLabel>
                    {signalPresets.filter((preset) => preset.kind === kind).map((preset) => (
                      <DropdownMenuItem
                        key={preset.id}
                        disabled={config.signals.some((signal) => signal.id === preset.id)}
                        onClick={() => setEditing(preset)}
                      >
                        {preset.name}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => setEditing({
                  id: crypto.randomUUID(), name: "", kind: "decision", question: "",
                })}>
                  Custom signal
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      {config.signals.some((signal) => signal.kind === "decision") && !config.model && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <p>Connect a decision model to start evaluating these questions.</p>
          {manage && (
            <Button variant="outline" size="sm" onClick={openSetup}>
              Configure analysis model
            </Button>
          )}
        </div>
      )}
      {config.signals.length === 0 && <p className="text-sm text-muted-foreground">No trace signals configured.</p>}
      <div className={config.signals.length ? "divide-y rounded-lg border" : undefined}>
        {config.signals.map((s) => (
          <div className="flex items-center gap-3 px-4 py-3" key={s.id}>
            <button
              className="min-w-0 flex-1 text-left"
              aria-label={`${manage ? "Edit" : "View"} ${s.name}`}
              onClick={() => setEditing(s)}
            >
              <span className="block text-sm font-medium">{s.name}</span>
              <span className="text-xs text-muted-foreground">
                {s.kind === "metadata"
                  ? fieldLabels[s.field] + " ≥ " + s.minimum.toLocaleString()
                  : SIGNAL_LIBRARY.find(({ question }) => question === s.question)?.summary ?? s.question}
              </span>
            </button>
            {manage && s.kind === "decision" && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Tune ${s.name} from traces`}
                onClick={() => setTuning(rows.find((r) => r.id === s.id)!)}
              >
                Tune
              </Button>
            )}
            {(openTraces || (s.kind === "decision" && !config.model)) && <span className="text-xs text-muted-foreground">
              {s.kind === "decision" && !config.model
                ? "Model required"
                : demo && s.kind === "decision"
                  ? "Saved in demo"
                  : !counts
                    ? "Count unavailable"
                    : s.kind === "decision" && analyzed !== undefined
                      ? analyzed === 0
                        ? "No analyzed traces"
                        : `${(counts[s.id] ?? 0).toLocaleString()} of ${analyzed.toLocaleString()} analyzed traces`
                      : `${(counts[s.id] ?? 0).toLocaleString()} ${counts[s.id] === 1 ? "match" : "matches"}`}
            </span>}
            {openTraces && <Button variant="ghost" size="sm" disabled={!counts?.[s.id]} onClick={() => openTraces(s.id)}>
              View traces <ChevronRight />
            </Button>}
          </div>
        ))}
      </div>
      {tuning && (
        <TuneSignalDialog
          initial={tuning}
          defaults={defaults}
          rows={rows}
          surface={demo ? "company_demo" : "company"}
          canWrite={manage}
          onClose={() => setTuning(null)}
          onSave={(row) => saveRule(decisionRule(row))}
        />
      )}
      {editing && !tuning && (
        <SignalEditor
          onTune={(signal, row) => {
            setEditing(signal);
            setTuning(row);
          }}
          initial={editing}
          config={config}
          save={saveRule}
          remove={async () => {
            await save({ ...config, signals: config.signals.filter((s) => s.id !== editing.id) });
            setEditing(null);
          }}
          manage={manage}
          demo={demo}
          close={() => setEditing(null)}
        />
      )}
    </div>
  );
}
function decisionRule(row: SignalRow): Extract<CompanySignal, { kind: "decision" }> {
  const [signal] = configFrom({ model: "", thresholdPercent: 90, rows: [row] }).signals!;
  return {
    id: row.id || row.key,
    name: signal.name,
    kind: "decision",
    question: signal.question,
    ...(signal.answer && { answer: signal.answer }),
    ...(signal.threshold != null && { threshold: signal.threshold }),
  };
}

function SignalEditor({
  onTune,
  initial,
  config,
  save,
  remove,
  manage,
  demo,
  close,
}: {
  onTune: (signal: CompanySignal, row: SignalRow) => void;
  initial: CompanySignal;
  config: Config;
  save: (signal: CompanySignal) => Promise<void>;
  remove: () => Promise<void>;
  manage: boolean;
  demo: boolean;
  close: () => void;
}) {
  const [kind, setKind] = useState(initial.kind);
  const [row, setRow] = useState(() =>
    initial.kind === "decision"
      ? draftFrom({ model: config.model, threshold: 0.9, signals: [initial] }).rows[0]
      : { ...newRow(initial.id), id: initial.id, name: initial.name },
  );
  const [field, setField] = useState<Field>(initial.kind === "metadata" ? initial.field : "tool_errors");
  const [minimum, setMinimum] = useState(initial.kind === "metadata" ? String(initial.minimum) : "1");
  const existing = config.signals.find((s) => s.id === initial.id);
  const [starting] = useState(existing);
  const defaults = { model: config.model, thresholdPercent: 90 };
  const problems = draftProblems({ ...defaults, rows: [row] }).rows.get(row.key);
  const draft: CompanySignal =
    kind === "metadata"
      ? { id: initial.id, name: row.name.trim(), kind, field, minimum: Number(minimum) }
      : decisionRule(row);
  const invalid =
    !draft.name || (kind === "metadata" ? !Number.isSafeInteger(Number(minimum)) || Number(minimum) < 1 : !!problems);
  const mutation = useMutation({
    mutationFn: async (action: "save" | "remove") => {
      if (JSON.stringify(starting) !== JSON.stringify(existing))
        throw new Error("This signal changed. Reopen it to see the latest settings.");
      if (action === "remove") await remove();
      else await save(draft);
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !mutation.isPending && close()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{existing ? existing.name : "Add signal"}</DialogTitle>
          <DialogDescription>
            {existing ? "Review how this signal evaluates a trace." : "Choose what Lens should look for in a trace."}
          </DialogDescription>
        </DialogHeader>
        <fieldset disabled={!manage || mutation.isPending} className="min-w-0 space-y-4">
          <label className="block space-y-1 text-sm">
            <span>Evaluate with</span>
            <select
              className={control}
              value={kind}
              onChange={(e) => setKind(e.target.value === "metadata" ? "metadata" : "decision")}
            >
              <option value="decision">Decision model</option>
              <option value="metadata">Metadata rule</option>
            </select>
          </label>
          {kind === "decision" ? (
            <DecisionFields
              row={row}
              defaults={defaults}
              custom
              options={[]}
              workspaceModel
              loading={false}
              unavailable={false}
              problems={problems}
              onChange={setRow}
            />
          ) : (
            <>
              <label className="block text-sm">
                Name
                <Input value={row.name} onChange={(e) => setRow({ ...row, name: e.target.value })} />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="text-sm">
                  Field
                  <select className={control} value={field} onChange={(e) => setField(e.target.value as Field)}>
                    {Object.entries(fieldLabels).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm">
                  At least
                  <Input type="number" min={1} step={1} value={minimum} onChange={(e) => setMinimum(e.target.value)} />
                </label>
              </div>
            </>
          )}
        </fieldset>
        {mutation.error && (
          <p role="alert" className="text-sm text-destructive">
            {mutation.error.message}
          </p>
        )}
        {manage && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {existing && (
              <Button
                variant="ghost"
                className="mr-auto text-destructive"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("remove")}
              >
                Delete signal
              </Button>
            )}
            {kind === "decision" && (
              <Button variant="outline" disabled={mutation.isPending} onClick={() => onTune(draft, row)}>
                Tune from traces
              </Button>
            )}
            <Button disabled={invalid || mutation.isPending} onClick={() => mutation.mutate("save")}>
              {mutation.isPending ? "Saving…" : "Save signal"}
            </Button>
          </div>
        )}
        {manage &&
          existing?.kind === "decision" &&
          (!existing.answer || existing.answer.type === "yes_no") &&
          draft.kind === "decision" &&
          (!draft.answer || draft.answer.type === "yes_no") &&
          (demo ? (
            <p className="text-xs text-muted-foreground">Guardrail export is available on your gateway.</p>
          ) : (
            <SignalGuardrailExport
              signal={{ ...existing, model: config.model }}
              defaults={{ model: config.model, threshold: 0.9 }}
              unsaved={
                row.name !== existing.name ||
                row.question !== existing.question ||
                (draft.threshold ?? 0.9) !== (existing.threshold ?? 0.9) ||
                mutation.isPending
              }
            />
          ))}
      </DialogContent>
    </Dialog>
  );
}
