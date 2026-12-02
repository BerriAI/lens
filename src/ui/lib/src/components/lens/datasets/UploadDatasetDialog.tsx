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
  const [uploadId, setUploadId] = useState(() => crypto.randomUUID());
  const upload = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!file || !name.trim())
        throw new Error("Choose a file and name the dataset");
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
      return datasets.create({
        name: name.trim(),
        agent_name: "",
        cases,
        upload_id: uploadId,
      });
    },
    onSuccess: (saved) => onSaved(saved.id),
    onSettled: invalidate,
  });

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
              disabled={upload.isPending}
              onChange={(event) => {
                const selected = event.target.files?.[0];
                setFile(selected);
                setUploadId(crypto.randomUUID());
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
              disabled={upload.isPending}
              onChange={(event) => {
                setName(event.target.value);
                setUploadId(crypto.randomUUID());
                upload.reset();
              }}
            />
          </label>
          {upload.error && (
            <p role="alert" className="text-sm text-destructive">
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
              {upload.isPending ? "Uploading…" : "Upload"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
