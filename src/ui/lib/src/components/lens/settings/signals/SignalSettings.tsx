"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Flag, Plus, Settings2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { SetupAgentPrompt } from "../../onboarding/SetupAgentPrompt";
import { useLensHost } from "../../../../host/LensHost";

import { SearchSelect } from "../../../shared/SearchSelect";
import { Button } from "../../../ui/button";
import { Checkbox } from "../../../ui/checkbox";
import { Input } from "../../../ui/input";
import { Skeleton } from "../../../ui/skeleton";

import { useLensApi } from "../../data/LensServices";
import { lensKeys, lensQueries } from "../../data/queries";
import { chatJudgeModels, configuredSignals, SIGNAL_LIBRARY, systemOneModels } from "../../model/signals";
import type { SignalConfig } from "../../model/types";
import { configFrom, draftFrom, draftProblems, newRow, type SignalDraft, type SignalRow } from "./signalDraft";

import { SignalAlertSettings } from "./SignalAlertSettings";
import { TuneSignalDialog } from "./TuneSignalDialog";
import { SignalCard, SignalEditor } from "./SignalCard";
import { SignalGuardrailExport } from "./SignalGuardrailExports";

const LIBRARY_QUESTIONS: ReadonlySet<string> = new Set(SIGNAL_LIBRARY.map((signal) => signal.question));

export function SignalSettings({
  section,
  additionalSignals,
  onConfigureSignals,
}: {
  section: "signals" | "slack";
  additionalSignals?: ReactNode;
  onConfigureSignals?: () => void;
}) {
  const api = useLensApi();
  const config = useQuery(lensQueries.signalConfig(api));
  const loadingClass = section === "signals" ? "m-6" : undefined;
  if (config.error)
    return (
      <div role="alert" className={section === "signals" ? "m-6 space-y-3 text-sm" : "space-y-3 text-sm"}>
        <p>Could not load signals: {config.error.message}</p>
        <Button size="sm" variant="outline" onClick={() => void config.refetch()}>
          Try again
        </Button>
      </div>
    );
  if (!config.data)
    return (
      <div className={loadingClass}>
        <Skeleton aria-label="Loading signals" className="h-40 w-full" />
      </div>
    );
  return section === "signals" ? (
    <SignalForm saved={config.data} additionalSignals={additionalSignals} />
  ) : (
    <section aria-label="Slack delivery" className="space-y-4">
      <SignalAlertSettings signals={config.data} />
      {onConfigureSignals && <Button variant="link" size="sm" className="px-0" onClick={onConfigureSignals}>
        Configure signals
      </Button>}
    </section>
  );
}

const FieldError = ({ children }: { children?: string }) =>
  children ? <p className="mt-1 text-xs text-destructive">{children}</p> : null;

function SetupCallout({ hasModels, gatewayConnected }: { hasModels: boolean; gatewayConnected: boolean }) {
  return (
    <div className="flex items-start gap-2 rounded-md bg-muted/40 p-3 text-sm">
      <Flag aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="space-y-1">
        <p className="font-medium">Choose a model to start checking traces</p>
        {hasModels ? (
          <p className="text-xs text-muted-foreground">Pick one of the models configured for Lens below.</p>
        ) : (
          <p className="text-xs text-muted-foreground">
            {gatewayConnected
              ? "Your gateway has no evaluation or chat models. Add a model that supports the Decisions API or a chat model, then refresh models."
              : "Add an evaluation or analysis provider to your Lens deployment, then refresh models."}{" "}
            <a
              href="https://github.com/BerriAI/lens/blob/main/docs/signals.md"
              target="_blank"
              rel="noreferrer"
              className="font-medium text-foreground underline underline-offset-2"
            >
              Configure signals
            </a>
          </p>
        )}
      </div>
    </div>
  );
}

export function SignalForm({ saved, additionalSignals }: { saved: SignalConfig; additionalSignals?: ReactNode }) {
  const api = useLensApi();
  const standalone = useLensHost().surface === "standalone";
  const queryClient = useQueryClient();
  const modelId = useId();
  const thresholdId = useId();
  const [draft, setDraft] = useState<SignalDraft>(() => draftFrom(saved));
  const [draftBase, setDraftBase] = useState<SignalConfig>(() => saved);
  const [previousSaved, setPreviousSaved] = useState(saved);
  const [savedElsewhere, setSavedElsewhere] = useState(false);
  const [editingDefaults, setEditingDefaults] = useState<boolean>();
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [tuning, setTuning] = useState<SignalRow | null>(null);
  const savedKey = JSON.stringify(saved);
  if (savedKey !== JSON.stringify(previousSaved)) {
    const draftIsDirty = JSON.stringify(configFrom(draft)) !== JSON.stringify(configFrom(draftFrom(draftBase)));
    setDraftBase(saved);
    setPreviousSaved(saved);
    if (draftIsDirty) {
      setSavedElsewhere(true);
    } else {
      setDraft(draftFrom(saved));
      setSavedElsewhere(false);
    }
  }
  const details = useQuery(lensQueries.modelDetails(api));
  const gateway = useQuery({
    ...lensQueries.gateway(api),
    enabled: standalone,
  });
  const discoveryError =
    details.error?.message ??
    (gateway.data?.configured && !gateway.data.connected
      ? (gateway.data.error ?? "The model gateway is not connected")
      : undefined);
  const systemOne = systemOneModels(details.data?.data ?? []);
  const judges = chatJudgeModels(details.data?.data ?? []);
  const models = [...systemOne, ...judges];
  const options = [
    ...systemOne.map((info) => ({
      value: info.model_group,
      label: info.model_group,
      sublabel: info.providers.join(", "),
    })),
    ...judges.map((info) => ({
      value: info.model_group,
      label: info.model_group,
      sublabel: ["Chat judge", ...info.providers].join(" · "),
    })),
  ];
  const problems = draftProblems(draft);
  const knownModels = new Set(models.map((info) => info.model_group));
  const unavailable = Boolean(draft.model) && details.isSuccess && !knownModels.has(draft.model);
  const modelUnverified =
    (Boolean(draft.model) && draft.model !== draftBase.model && !knownModels.has(draft.model)) ||
    draft.rows.some(
      (row) =>
        row.model &&
        !knownModels.has(row.model) &&
        !draftBase.signals?.some((signal) => signal.id === row.id && signal.model === row.model),
    );
  const next = configFrom(draft);
  const dirty = JSON.stringify(next) !== JSON.stringify(configFrom(draftFrom(draftBase)));
  const save = useMutation({
    mutationFn: (config: SignalConfig) => api.saveSignalConfig(config),
    onSuccess: (config) => {
      setOpenRow(null);
      setEditingDefaults(false);
      queryClient.setQueryData(lensKeys.signalConfig(api.scope), config);
      setDraft(draftFrom(config));
      setDraftBase(config);
      setSavedElsewhere(false);
      void queryClient.invalidateQueries({ queryKey: ["traceSignals"] });
      void queryClient.invalidateQueries({
        queryKey: lensKeys.signalOverview(api.scope),
      });
    },
  });
  const setRows = (rows: readonly SignalRow[]) => setDraft((current) => ({ ...current, rows }));
  const changeRow = (changed: SignalRow) => setRows(draft.rows.map((row) => (row.key === changed.key ? changed : row)));
  const addRow = () => {
    save.reset();
    const row = newRow(crypto.randomUUID());
    setRows([row, ...draft.rows]);
    setOpenRow(row.key);
  };
  const activeCount = configuredSignals(saved).length;
  const modelConfigured = Boolean(draftBase.model || draftBase.signals?.some((signal) => signal.model));
  const showDefaults = editingDefaults ?? (!modelConfigured && !additionalSignals);
  const choosingModel = showDefaults && !modelConfigured;
  const selectedRow = draft.rows.find((row) => row.key === openRow);
  const selectedSignal = draftBase.signals?.find((signal) => signal.id === selectedRow?.id);
  const editingSignal = Boolean(selectedRow);
  const addingSignal = Boolean(selectedRow && !selectedRow.id);
  const saveRows = (rows: readonly SignalRow[]) => save.mutate(configFrom({ ...draft, rows }));
  const pick = (signal: (typeof SIGNAL_LIBRARY)[number], selected: boolean) => {
    const existing = draft.rows.find((row) => !row.answer && row.question === signal.question);
    if (!selected) {
      saveRows(draft.rows.filter((row) => row.answer || row.question !== signal.question));
      return;
    }
    if (existing) return;
    const row: SignalRow = {
      key: crypto.randomUUID(),
      id: draft.rows.some((row) => row.id === signal.id) ? "" : signal.id,
      name: draft.rows.some((row) => row.name === signal.name) ? `${signal.name} (preset)` : signal.name,
      question: signal.question,
      enabled: true,
    };
    saveRows([...draft.rows, row]);
  };
  const loadLatest = () => {
    setDraft(draftFrom(draftBase));
    setSavedElsewhere(false);
    setOpenRow(null);
    setEditingDefaults(false);
    save.reset();
  };

  const content = (
    <div className="mx-auto w-full max-w-4xl space-y-6 p-6">
      {savedElsewhere && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-md border p-3 text-sm">
          <span>Signals were changed elsewhere</span>
          <Button type="button" variant="outline" size="sm" onClick={loadLatest}>
            Load latest
          </Button>
        </div>
      )}
      {discoveryError && (
        <div role="alert" className="space-y-2 rounded-md border p-3 text-sm">
          <p className="text-destructive">Could not load evaluation models: {discoveryError}</p>
          {details.isError ? (
            <Button
              variant="outline"
              size="sm"
              disabled={details.isFetching || gateway.isFetching}
              onClick={() => void details.refetch()}
            >
              Retry model check
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">
              Your selection is kept. Refresh gateway models in Settings to try again.
            </p>
          )}
        </div>
      )}
      {save.error && (
        <p role="alert" className="text-sm text-destructive">
          Could not save signals: {save.error.message}
        </p>
      )}
      {showDefaults ? (
        <section aria-label="Evaluation" className="space-y-5">
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2 text-muted-foreground"
            disabled={save.isPending}
            onClick={loadLatest}
          >
            <ArrowLeft aria-hidden="true" /> Back to signals
          </Button>
          <div className="space-y-1">
            <h3 className="text-base font-semibold">
              {modelConfigured ? "Model settings" : "Choose an evaluation model"}
            </h3>
            <p className="text-sm text-muted-foreground">
              {modelConfigured
                ? "Signals use these defaults unless you set their own."
                : "This model answers your signal questions about each trace."}
            </p>
          </div>
          {!modelConfigured && !details.isPending && !discoveryError && !models.length && (
            <SetupCallout hasModels={false} gatewayConnected={Boolean(gateway.data?.connected)} />
          )}
          <div className="space-y-1.5">
            <label htmlFor={modelId} className="text-xs font-medium">
              Evaluation model
            </label>
            <SearchSelect
              inputId={modelId}
              aria-label="Evaluation model"
              options={options}
              value={draft.model}
              onValueChange={(value) => setDraft((current) => ({ ...current, model: value ?? "" }))}
              placeholder={details.isPending ? "Loading models…" : "Choose a model"}
              disabled={details.isPending}
              emptyText={discoveryError ? "Model list unavailable" : "No evaluation or chat models configured for Lens"}
              allowClear
            />
            <p className="text-xs text-muted-foreground">
              Chat models can read longer traces and may cost more per trace.
            </p>
            {unavailable && !discoveryError && (
              <p className="text-xs text-muted-foreground">
                {draft.model} is not in the current model list. Your selection is kept.
              </p>
            )}
          </div>
          {modelConfigured && (
            <div className="space-y-1.5">
              <label htmlFor={thresholdId} className="text-xs font-medium">
                Default match threshold
              </label>
              <div className="flex max-w-40 items-center gap-2">
                <Input
                  id={thresholdId}
                  aria-label="Match threshold"
                  type="number"
                  inputMode="numeric"
                  min={5}
                  max={95}
                  step={5}
                  value={Number.isNaN(draft.thresholdPercent) ? "" : draft.thresholdPercent}
                  aria-invalid={Boolean(problems.threshold)}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      thresholdPercent: event.target.valueAsNumber,
                    }))
                  }
                />
                <span className="text-sm text-muted-foreground">%</span>
              </div>
              <FieldError>{problems.threshold}</FieldError>
              <p className="text-xs text-muted-foreground">Flag a trace when its score reaches this threshold.</p>
            </div>
          )}
          <details className="text-xs text-muted-foreground">
            <summary className="w-fit cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
              Set up with a coding agent
            </summary>
            <SetupAgentPrompt goal="signals" featureConfigured={activeCount > 0} />
          </details>
        </section>
      ) : selectedRow ? (
        <section aria-label={addingSignal ? "Add signal" : "Edit signal"} className="space-y-5">
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2 text-muted-foreground"
            disabled={save.isPending}
            onClick={loadLatest}
          >
            <ArrowLeft aria-hidden="true" /> Back to signals
          </Button>
          <h3 className="text-base font-semibold">{addingSignal ? "Add signal" : selectedRow.name}</h3>
          <SignalEditor
            row={selectedRow}
            defaults={draft}
            custom={!!selectedRow.answer || !LIBRARY_QUESTIONS.has(selectedRow.question)}
            options={options}
            loading={details.isPending || save.isPending}
            unavailable={Boolean(selectedRow.model) && details.isSuccess && !knownModels.has(selectedRow.model ?? "")}
            problems={problems.rows.get(selectedRow.key)}
            onChange={changeRow}
          />
          {api.scope !== "demo" && (
            <Button
              variant="outline"
              size="sm"
              disabled={save.isPending || savedElsewhere}
              onClick={() => setTuning(selectedRow)}
            >
              Tune from traces
            </Button>
          )}
          {selectedSignal && !selectedRow.answer && (
            <SignalGuardrailExport
              key={selectedSignal.id}
              signal={selectedSignal}
              defaults={draftBase}
              unsaved={dirty || savedElsewhere || save.isPending}
            />
          )}
        </section>
      ) : (
        <>
          <section aria-label="Flag traces" className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold">Flag traces</h3>
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                disabled={save.isPending}
                onClick={() => {
                  save.reset();
                  setEditingDefaults(true);
                }}
              >
                <Settings2 aria-hidden="true" /> Model settings
              </Button>
            </div>
            <fieldset className="grid grid-cols-2 gap-x-4 gap-y-3">
              <legend className="sr-only">Preset signals</legend>
              {SIGNAL_LIBRARY.map((signal) => (
                <label
                  key={signal.id}
                  className="flex cursor-pointer items-center gap-2.5 text-sm"
                  title={signal.summary}
                >
                  <Checkbox
                    disabled={save.isPending}
                    checked={draft.rows.some((row) => !row.answer && row.question === signal.question)}
                    onCheckedChange={(selected) => pick(signal, selected)}
                  />
                  {signal.name}
                </label>
              ))}
            </fieldset>
          </section>
          <section aria-label="Your signals" className="border-t pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">
                Your signals{" "}
                {!additionalSignals && <span className="ml-1 font-normal text-muted-foreground">
                  {draft.rows.filter((row) => row.enabled).length} on
                </span>}
              </h3>
              <div className="flex flex-wrap gap-2">
                {api.scope !== "demo" && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={save.isPending || savedElsewhere}
                    onClick={() => setTuning(newRow(crypto.randomUUID()))}
                  >
                    Tune from traces
                  </Button>
                )}
                <Button variant="outline" size="sm" disabled={save.isPending} onClick={addRow}>
                  <Plus aria-hidden="true" /> Add signal
                </Button>
              </div>
            </div>
            {!draft.rows.length && !additionalSignals && (
              <p className="py-8 text-sm text-muted-foreground">
                Choose a preset above or add a question of your own.
              </p>
            )}
            <ul aria-label="Signal settings" className="mt-1">
              {[...draft.rows.filter((row) => row.enabled), ...draft.rows.filter((row) => !row.enabled)].map((row) => (
                <SignalCard
                  key={row.key}
                  row={row}
                  defaults={draft}
                  disabled={save.isPending}
                  onOpen={() => {
                    save.reset();
                    setOpenRow(row.key);
                  }}
                  onToggle={(enabled) =>
                    saveRows(draft.rows.map((other) => (other.key === row.key ? { ...other, enabled } : other)))
                  }
                />
              ))}
            </ul>
            {additionalSignals}
          </section>
        </>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">{content}</div>
      {tuning && (
        <TuneSignalDialog
          initial={tuning}
          defaults={draft}
          rows={draft.rows}
          options={options}
          surface="alerts"
          canWrite={!savedElsewhere}
          onClose={() => setTuning(null)}
          onSave={async (row) => {
            const rows = draft.rows.some((r) => r.key === row.key)
              ? draft.rows.map((r) => (r.key === row.key ? row : r))
              : [row, ...draft.rows];
            const changed = { ...draft, rows };
            if (draftProblems(changed).any)
              throw new Error("Check the signal name and answer settings before saving.");
            await save.mutateAsync(configFrom(changed));
          }}
        />
      )}
      {showDefaults || editingSignal ? (
        <div className="mx-auto w-full max-w-4xl shrink-0 space-y-3 border-t bg-background px-6 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {selectedRow?.id ? (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-destructive"
                disabled={save.isPending}
                onClick={() => saveRows(draft.rows.filter((row) => row.key !== selectedRow.key))}
              >
                Delete signal
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" disabled={save.isPending} onClick={loadLatest}>
                Cancel
              </Button>
              <Button
                disabled={
                  !dirty || problems.any || modelUnverified || save.isPending || (choosingModel && !draft.model)
                }
                onClick={() => save.mutate(next)}
              >
                {save.isPending ? "Saving…" : choosingModel ? "Continue" : addingSignal ? "Add signal" : "Save changes"}
              </Button>
            </div>
          </div>
          {showDefaults && (
            <p className="text-xs leading-5 text-muted-foreground">
              Enabled signals send trace content to the selected models. Your providers may charge for these requests.
            </p>
          )}
        </div>
      ) : (
        <p role="status" className="mx-auto w-full max-w-4xl px-6 text-xs text-muted-foreground">
          {save.isPending ? "Saving…" : save.isSuccess ? "Saved" : ""}
        </p>
      )}
    </div>
  );
}
