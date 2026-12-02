"use client";

import { useState } from "react";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { Textarea } from "../../ui/textarea";
import { useLensApi } from "../data/LensServices";
import { isRevisionConflict, useSaveRevision } from "./api";
import { SKIP_REASON_TEXT } from "./draft";
import type { Dataset } from "./types";

export function AddCaseDialog({
  datasetId,
  onClose,
  onSaved,
}: {
  readonly datasetId: string;
  readonly onClose: () => void;
  readonly onSaved: (id: string) => void;
}) {
  const { datasets } = useLensApi();
  const save = useSaveRevision();
  const [input, setInput] = useState("");
  const [expected, setExpected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    if (!input.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const base: Dataset = await datasets.get(datasetId);
      const text = JSON.stringify({
        messages: [{ role: "user", content: input.trim() }],
        expected: expected.trim(),
      });
      const parsed = await datasets.build({
        dataset_id: datasetId,
        sources: [{ kind: "text", text }],
      });
      const item = parsed.cases[0];
      if (!item) {
        const skipped = parsed.skipped[0];
        setError(
          skipped
            ? SKIP_REASON_TEXT[skipped.reason]
            : "Could not build this case",
        );
        return;
      }
      await save.mutateAsync({
        datasetId,
        body: { base_revision: base.revision, cases: [...base.cases, item] },
      });
      onSaved(item.id);
    } catch (failure) {
      setError(
        isRevisionConflict(failure)
          ? "The dataset changed. Save again to add your case to the latest revision."
          : failure instanceof Error
            ? failure.message
            : "Could not save this case",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add case</DialogTitle>
          <DialogDescription>
            Write an input for the agent to run.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className="grid gap-1.5 text-sm">
            Input
            <Textarea
              autoFocus
              required
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          </label>
          <label className="grid gap-1.5 text-sm">
            Expected answer (optional)
            <Textarea
              value={expected}
              onChange={(event) => setExpected(event.target.value)}
            />
          </label>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !input.trim()}>
              {busy ? "Saving…" : "Save case"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
