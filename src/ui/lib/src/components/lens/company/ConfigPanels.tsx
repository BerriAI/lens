"use client";
import { useState } from "react";
import { ChevronRight, Plus, Settings2 } from "lucide-react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "../../ui/dialog";
import { GatewayConnection } from "../settings/GatewayConnection";
import { TuneSignalDialog } from "../settings/signals/TuneSignalDialog";
import { draftFrom, configFrom, newRow, type SignalRow } from "../settings/signals/signalDraft";
import { SignalGuardrailExport } from "../settings/signals/SignalGuardrailExports";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { useLensHost } from "../../../host/LensHost";
import { defaultConfig } from "./types";
import type { CompanySignal, Config, Field, Models } from "./types";
export type Save = (config: Config, analyzeRecent?: boolean) => Promise<void>;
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
  refresh: () => void;
  sampleLimit?: number;
  catalogState: "loading" | "failed" | "ready";
}) {
  const choices = models.chat.includes(config.model) ? [...models.decision, config.model] : models.decision;
  const recommended = choices[0];
  const { GatewaySetup } = useLensHost();
  const [selected, setModel] = useState(config.model);
  const model = choices.includes(selected) ? selected : (recommended ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={(v) => !v && close()}>
      <DialogContent className="max-h-[90vh] overflow-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Configure analysis models</DialogTitle>
          <DialogDescription>
            Choose a gateway decision model to classify work and answer questions about each trace.
          </DialogDescription>
        </DialogHeader>
        {canManage ? (
          <>
            {!demo && !choices.length && catalogState === "ready" && (
              <>
                <GatewayConnection />
                {GatewaySetup && (
                  <details className="text-sm">
                    <summary className="cursor-pointer font-medium">Set up your gateway</summary>
                    <GatewaySetup />
                  </details>
                )}
              </>
            )}
            <label className="space-y-2 text-sm font-medium">
              Decision model
              <Select value={model || null} onValueChange={(v) => setModel(v ?? "")}>
                <SelectTrigger aria-label="Decision model" className="w-full">
                  <SelectValue placeholder="Select a model" />
                </SelectTrigger>
                <SelectContent>
                  {choices.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <p className="text-xs text-muted-foreground">
              {sampleLimit
                ? `Lens will use this model for up to ${sampleLimit} recent completed sessions and for new work. These calls are billed through your gateway.`
                : "Lens uses this model to categorize completed sessions. Calls are billed through your gateway."}
            </p>
            {!choices.length && (
              <div className="space-y-2 text-sm">
                {catalogState === "loading" ? "Loading gateway models…" : catalogState === "failed" ? "Could not load gateway models." : "Add a decision model to your LiteLLM gateway, then refresh this list."}{" "}
                <Button variant="outline" size="sm" onClick={refresh}>
                  Refresh models
                </Button>
              </div>
            )}
            <div className="flex justify-end">
              <Button
                disabled={busy || !model}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await save({ ...config, model }, !!sampleLimit);
                    close();
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? "Saving…" : sampleLimit ? "Save and analyze recent work" : "Save model"}
              </Button>
            </div>
          </>
        ) : (
          <p className="text-sm">A workspace administrator can connect an analysis model in Settings.</p>
        )}
        {error && <p role="alert">{error}</p>}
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
  openTraces: (key: string) => void;
}) {
  const [tuning, setTuning] = useState<SignalRow | null>(null);
  const [editing, setEditing] = useState<CompanySignal | null>(null);
  const rows = draftFrom({
    model: config.model,
    threshold: 0.9,
    signals: config.signals.flatMap((s) =>
      s.kind === "decision"
        ? [{ id: s.id, name: s.name, question: s.question, answer: s.answer, threshold: s.threshold }]
        : [],
    ),
  }).rows;
  const defaults = { model: config.model, thresholdPercent: 90 };
  return (
    <div className="space-y-4">
      <div className="flex justify-between gap-4">
        <h2 className="text-lg font-semibold">Trace signals</h2>
        {manage && (
          <div className="flex flex-wrap gap-2">
            {!demo && (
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
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                setEditing({
                  id: crypto.randomUUID(),
                  name: "",
                  kind: "metadata",
                  field: "tool_errors",
                  minimum: 1,
                })
              }
            >
              <Plus />
              Add signal
            </Button>
          </div>
        )}
      </div>
      {config.signals.some((signal) => signal.kind === "decision") && !config.model && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <p>Connect a decision model to start evaluating these questions.</p>
          {manage && <Button variant="outline" size="sm" onClick={openSetup}>Configure analysis model</Button>}
        </div>
      )}
      {config.signals.length === 0 && <p className="text-sm text-muted-foreground">No trace signals configured.</p>}
      <div className={config.signals.length ? "divide-y rounded-lg border" : undefined}>
        {config.signals.map((s) => (
          <div className="flex items-center gap-3 px-4 py-3" key={s.id}>
            <button className="min-w-0 flex-1 text-left" onClick={() => setEditing(s)}>
              <span className="block text-sm font-medium">{s.name}</span>
              <span className="text-xs text-muted-foreground">
                {s.kind === "metadata"
                  ? fieldLabels[s.field] + " ≥ " + s.minimum.toLocaleString()
                  : s.question}
              </span>
            </button>
            <span className="text-xs text-muted-foreground">
              {s.kind === "decision" && !config.model
                ? "Model required"
                : !counts
                  ? "Count unavailable"
                  : s.kind === "decision" && analyzed !== undefined
                    ? analyzed === 0 ? "No analyzed traces" : `${(counts[s.id] ?? 0).toLocaleString()} of ${analyzed.toLocaleString()} analyzed traces`
                    : `${(counts[s.id] ?? 0).toLocaleString()} ${counts[s.id] === 1 ? "match" : "matches"}`}
            </span>
            <Button variant="ghost" size="sm" disabled={!counts?.[s.id]} onClick={() => openTraces(s.id)}>
              View traces <ChevronRight />
            </Button>
          </div>
        ))}
      </div>
      {tuning && (
        <TuneSignalDialog
          initial={tuning}
          defaults={defaults}
          rows={rows}
          surface="company"
          onClose={() => setTuning(null)}
          onSave={async (row) => {
            const saved = configFrom({ ...defaults, rows: [row, ...rows.filter((r) => r.key !== row.key)] })
              .signals![0];
            const tuned: CompanySignal = {
              kind: "decision",
              id: row.id || row.key,
              name: saved.name,
              question: saved.question,
              answer: saved.answer,
              threshold: saved.threshold ?? undefined,
            };
            if (
              config.signals.some(
                (s) => s.id !== tuned.id && s.name.trim().toLowerCase() === tuned.name.toLowerCase(),
              )
            )
              throw new Error("Another signal has this name.");
            await save({
              ...config,
              signals: config.signals.some((s) => s.id === tuned.id)
                ? config.signals.map((s) => (s.id === tuned.id ? tuned : s))
                : [...config.signals, tuned],
            });
            setEditing(null);
          }}
        />
      )}
      {editing && !tuning && (
        <SignalEditor
          onTune={(signal) => {
            setEditing(signal);
            setTuning({
              ...(rows.find((r) => r.id === signal.id) ?? newRow(signal.id)),
              id: signal.id,
              name: signal.name,
              question: signal.question,
            });
          }}
          initial={editing}
          config={config}
          save={save}
          manage={manage}
          demo={demo}
          close={() => setEditing(null)}
        />
      )}
    </div>
  );
}
function SignalEditor({
  onTune,
  initial,
  config,
  save,
  manage,
  demo,
  close,
}: {
  onTune: (signal: Extract<CompanySignal, { kind: "decision" }>) => void;
  initial: CompanySignal;
  config: Config;
  save: Save;
  manage: boolean;
  demo: boolean;
  close: () => void;
}) {
  const [draft, set] = useState(initial);
  const [error, setError] = useState("");
  const existing = config.signals.find((s) => s.id === initial.id);
  const changed = JSON.stringify(existing) !== JSON.stringify(draft);
  return (
    <Dialog open onOpenChange={(v) => !v && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{existing ? initial.name : "Add signal"}</DialogTitle>
          <DialogDescription>Find traces by a measured value or a question about the work.</DialogDescription>
        </DialogHeader>
        <label className="text-sm">
          Name
          <Input
            disabled={!manage}
            value={draft.name}
            onChange={(e) => set({ ...draft, name: e.target.value })}
          />
        </label>
        <label className="text-sm">
          Evaluate with
          <select
            className={control}
            disabled={!manage}
            value={draft.kind}
            onChange={(e) =>
              set(
                e.target.value === "metadata"
                  ? {
                      ...draft,
                      kind: "metadata",
                      field: "tool_errors",
                      minimum: 1,
                    }
                  : { ...draft, kind: "decision", question: "" },
              )
            }
          >
            <option value="metadata">Metadata rule</option>
            <option value="decision">Decision model</option>
          </select>
        </label>
        {draft.kind === "metadata" ? (
          <div className="grid grid-cols-2 gap-3">
            <label className="text-sm">
              Field
              <select
                className={control}
                disabled={!manage}
                value={draft.field}
                onChange={(e) => set({ ...draft, field: e.target.value as Field })}
              >
                {Object.entries(fieldLabels).map(([k, v]) => (
                  <option value={k} key={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              At least
              <Input
                disabled={!manage}
                type="number"
                min={1}
                value={draft.minimum}
                onChange={(e) => set({ ...draft, minimum: Number(e.target.value) })}
              />
            </label>
          </div>
        ) : (
          <label className="text-sm">
            {draft.answer && draft.answer.type !== "yes_no" ? "Question" : "Yes or no question"}
            <Input
              disabled={!manage}
              value={draft.question}
              onChange={(e) => set({ ...draft, question: e.target.value })}
            />
          </label>
        )}
        {manage && !demo && draft.kind === "decision" && (
          <Button variant="outline" size="sm" onClick={() => onTune(draft)}>
            Tune from traces
          </Button>
        )}
        {manage && (
          <Button
            disabled={
              !draft.name.trim() ||
              (draft.kind === "metadata" ? !(draft.minimum >= 1) : draft.question.trim().length < 3)
            }
            onClick={async () => {
              try {
                await save({
                  ...config,
                  signals: existing
                    ? config.signals.map((s) => (s.id === draft.id ? draft : s))
                    : [...config.signals, draft],
                });
                close();
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Save signal
          </Button>
        )}
        {manage && existing && (
          <Button
            variant="ghost"
            className="text-destructive"
            onClick={async () => {
              try {
                await save({ ...config, signals: config.signals.filter((s) => s.id !== initial.id) });
                close();
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Delete signal
          </Button>
        )}
        {manage && existing && demo && draft.kind === "decision" && (
          <section className="space-y-2 border-t pt-3">
            <Button size="sm" variant="outline" disabled>
              Export as guardrail
            </Button>
            <p className="text-xs text-muted-foreground">
              Open a saved signal in the gateway workspace to create a guardrail.
            </p>
          </section>
        )}
        {manage &&
          existing &&
          !demo &&
          draft.kind === "decision" &&
          (!draft.answer || draft.answer.type === "yes_no") && (
            <SignalGuardrailExport
              signal={{
                id: draft.id,
                name: draft.name,
                question: draft.question,
                model: config.model,
                threshold: draft.threshold,
              }}
              defaults={{ model: config.model, threshold: 0.9 }}
              unsaved={changed}
            />
          )}
        {error && <p role="alert">{error}</p>}
      </DialogContent>
    </Dialog>
  );
}
export function ModelBanner({ open, manage }: { open: () => void; manage: boolean }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
      <span>Set up a model for work breakdowns and more savings opportunities.</span>
      <Button variant="ghost" size="sm" onClick={open}>
        <Settings2 />
        {manage ? "Configure models" : "Model setup"}
      </Button>
    </div>
  );
}
