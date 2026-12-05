"use client";

import { useState } from "react";
import { Button } from "../../../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../../ui/dialog";
import type { SearchSelectOption } from "../../../shared/SearchSelect";
import { SignalEditor } from "./SignalCard";
import { SignalTuner, type Mark } from "./SignalTuner";
import { configFrom, draftProblems, type SignalDraft, type SignalRow } from "./signalDraft";
import type { Definition } from "./tuning";

export function TuneSignalDialog({
  initial,
  defaults,
  rows,
  options = [],
  surface,
  onClose,
  onSave,
  canWrite = true,
}: {
  initial: SignalRow;
  defaults: Pick<SignalDraft, "model" | "thresholdPercent">;
  rows: readonly SignalRow[];
  options?: SearchSelectOption[];
  surface: Definition["surface"];
  onClose: () => void;
  onSave: (row: SignalRow) => Promise<void>;
  canWrite?: boolean;
}) {
  const [row, setRow] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [reviewed, setReviewed] = useState<Mark[]>();
  const [error, setError] = useState("");
  const [startingDefaults] = useState(defaults);
  const currentRow = rows.find((existing) => existing.key === initial.key);
  const [startingRow] = useState(currentRow);
  const draft = { ...startingDefaults, rows: [...rows.filter((r) => r.key !== row.key), row] };
  const signal = configFrom(draft).signals!.at(-1)!;
  const problems = draftProblems(draft).rows.get(row.key);
  const model = row.model || startingDefaults.model;
  const stale =
    !canWrite ||
    JSON.stringify(currentRow) !== JSON.stringify(startingRow) ||
    (surface === "company" && model !== defaults.model);
  const [review, setReview] = useState(!!model && !problems?.name && !problems?.answer);
  const definition: Definition = {
    id: signal.id,
    name: signal.name,
    model,
    question: row.question,
    answer: signal.answer ?? { type: "yes_no" },
    surface,
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent className="sm:max-w-xl" showCloseButton={!saving}>
        <DialogHeader className={review ? "sr-only" : undefined}>
          <DialogTitle>Tune from traces</DialogTitle>
          <DialogDescription>
            {review
              ? "Label traces and review the resulting signal."
              : "Name the behavior you want Lens to recognize."}
          </DialogDescription>
        </DialogHeader>
        {review ? (
          <SignalTuner
            definition={definition}
            initial={reviewed}
            threshold={(row.thresholdPercent ?? startingDefaults.thresholdPercent) / 100}
            onBack={(marks) => {
              setReviewed(marks);
              setReview(false);
              setError("");
            }}
            saving={saving}
            onApply={async (result) => {
              if (saving) return;
              setSaving(true);
              setError("");
              try {
                if (stale)
                  throw new Error("Signal settings changed. Close tuning and load the latest settings.");
                await onSave({
                  ...row,
                  id: signal.id,
                  question: result.question,
                  model,
                  thresholdPercent: result.threshold === undefined ? undefined : result.threshold * 100,
                });
                onClose();
              } catch (e) {
                setError(e instanceof Error ? e.message : "Could not save the signal.");
                setSaving(false);
              }
            }}
          />
        ) : (
          <>
            <SignalEditor
              row={row}
              defaults={startingDefaults}
              custom
              options={options}
              hideQuestion
              loading={false}
              unavailable={false}
              problems={problems}
              onChange={(next) => {
                if (JSON.stringify(next.answer) !== JSON.stringify(row.answer)) setReviewed([]);
                setRow(next);
              }}
            />
            {!model && options.length === 0 && (
              <p className="text-sm text-muted-foreground">
                Choose a model in workspace settings to tune a signal.
              </p>
            )}
            <div className="flex justify-end">
              <Button
                disabled={!model || !!problems?.name || !!problems?.answer}
                onClick={() => setReview(true)}
              >
                Choose traces
              </Button>
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
