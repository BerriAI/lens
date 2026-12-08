"use client";

import { useState } from "react";

import { Button } from "../../../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "../../../ui/dialog";
import { useLensApi } from "../../data/LensServices";
import { useOptionalOnboarding } from "../../onboarding/OnboardingContext";
import { useCancelEvalRun } from "./api";
import type { EvalRunsApi } from "./client";
import { isActiveRun, type EvalRun } from "./types";

export function CancelRunButton({ run }: { readonly run: EvalRun }) {
  const { cancel } = useLensApi().evalRuns;
  const readOnly = useOptionalOnboarding()?.readOnly;
  if (!isActiveRun(run.status) || readOnly || !cancel) return null;
  return <CancelRunDialog runId={run.id} cancel={cancel} />;
}

function CancelRunDialog({ runId, cancel }: {
  readonly runId: string;
  readonly cancel: NonNullable<EvalRunsApi["cancel"]>;
}) {
  const [open, setOpen] = useState(false);
  const mutation = useCancelEvalRun(cancel);
  return (
    <div className="contents" onClick={(event) => event.stopPropagation()}>
      <Dialog open={open} onOpenChange={(next) => {
        if (mutation.isPending) return;
        setOpen(next);
        if (!next) mutation.reset();
      }}>
        <DialogTrigger render={<Button variant="outline" size="sm" />}>Cancel run</DialogTrigger>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Cancel this eval run?</DialogTitle>
            <DialogDescription>
              Lens will stop processing the run and keep any results already received.
              An agent or workflow outside Lens may need to be stopped separately.
            </DialogDescription>
          </DialogHeader>
          {mutation.error && <p role="alert" className="text-destructive">{mutation.error.message}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={mutation.isPending} onClick={() => {
              setOpen(false);
              mutation.reset();
            }}>Keep running</Button>
            <Button
              variant="destructive"
              disabled={mutation.isPending}
              onClick={() => mutation.mutate(runId, { onSuccess: () => setOpen(false) })}
            >
              {mutation.isPending ? "Cancelling…" : "Cancel run"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
