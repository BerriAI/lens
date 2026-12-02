"use client";

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { useLensApi } from "../data/LensServices";
import { useInvalidateDatasets } from "./api";
import { SKIP_REASON_TEXT } from "./draft";
import type { DatasetCase } from "./types";
import { datasetFileSource } from "./upload";

export function UploadDatasetDialog({
  onClose,
  onSaved,
}: {
  readonly onClose: () => void;
  readonly onSaved: (id: string) => void;
}) {
  const { datasets } = useLensApi();
  const invalidate = useInvalidateDatasets();
  const [file, setFile] = useState<File>();
  const [editedName, setName] = useState<string>();
  const name =
    editedName ??
    file?.name.replace(/\.(jsonl|ndjson)$/i, "").slice(0, 120) ??
    "";
  const [created, setCreated] = useState<{
    id: string;
    cases: DatasetCase[];
  }>();
  const upload = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!file || !name.trim())
        throw new Error("Choose a file and name the dataset");
      if (created) {
        const latest = await datasets.get(created.id);
        const existing = new Set(latest.cases.map((item) => item.id));
        const missing = created.cases.filter((item) => !existing.has(item.id));
        if (!missing.length) return latest;
        return datasets.saveRevision(latest.id, {
          base_revision: latest.revision,
          cases: [...latest.cases, ...missing],
        });
      }
      const source = datasetFileSource(await file.text());
      const { cases, skipped } = await datasets.build({
        sources: [source],
        dataset_id: "",
      });
      if (skipped.length) {
        throw new Error(
          `Check the file and try again. ${SKIP_REASON_TEXT[skipped[0].reason]} (${skipped.length} skipped)`,
        );
      }
      if (!cases.length) throw new Error("The file contains no test cases");
      const base = await datasets.create({ name: name.trim(), agent_name: "" });
      setCreated({ id: base.id, cases });
      return datasets.saveRevision(base.id, {
        base_revision: base.revision,
        cases,
      });
    },
    onSuccess: (saved) => onSaved(saved.id),
    onSettled: invalidate,
  });
  const locked = upload.isPending || !!created;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !upload.isPending) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Upload dataset</DialogTitle>
          <DialogDescription>
            Choose a JSONL file with one test case per line. Lens dataset
            exports work here too.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!upload.isPending) upload.mutate();
          }}
        >
          <label className="grid gap-1.5 text-sm font-medium">
            Dataset file
            <Input
              type="file"
              accept=".jsonl,.ndjson,application/x-ndjson"
              aria-required="true"
              disabled={locked}
              onChange={(event) => {
                const selected = event.target.files?.[0];
                setFile(selected);
                upload.reset();
              }}
            />
          </label>
          <pre
            className="whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs"
            aria-label="Example case"
          >
            {'{"input":"Where is my refund?","expected":"Issued"}'}
          </pre>
          <label className="grid gap-1.5 text-sm font-medium">
            Dataset name
            <Input
              required
              maxLength={120}
              value={name}
              disabled={locked}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {upload.error && (
            <p role="alert" className="text-sm text-destructive">
              {created && "Dataset created. Retry to finish adding its cases. "}
              {upload.error.message}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={upload.isPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={upload.isPending || !file || !name.trim()}
            >
              {upload.isPending
                ? "Uploading…"
                : created
                  ? "Retry upload"
                  : "Upload"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
