"use client";

import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { useLensHost } from "../../../../host/LensHost";
import { ApiError, extractProxyErrorMessage } from "../../../../lib/http/client";
import { Button } from "../../../ui/button";
import { Checkbox } from "../../../ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../../../ui/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../ui/tooltip";
import type { Signal, SignalConfig } from "../../model/types";
import { isYesNoSignal } from "../../model/signals";

export function SignalGuardrailExport({
  signal,
  defaults,
  unsaved,
}: {
  signal: Signal;
  defaults: Pick<SignalConfig, "model" | "threshold">;
  unsaved: boolean;
}) {
  const optionsId = useId();
  const [open, setOpen] = useState(false);
  const [skipSystemMessages, setSkipSystemMessages] = useState(true);
  const [failOpen, setFailOpen] = useState(false);
  const host = useLensHost();
  const binary = isYesNoSignal(signal);
  const gateway = binary && host.surface === "embedded" ? host.signalGuardrails : undefined;
  const decisionModels = useQuery({
    queryKey: ["gateway-guardrail-models"],
    queryFn: gateway ? ({ signal }) => gateway.listDecisionModels(signal) : skipToken,
    retry: false,
  });
  const hostRestriction =
    host.surface !== "embedded"
      ? "Open Lens from the LiteLLM dashboard to create a guardrail."
      : !gateway
        ? "Only LiteLLM Gateway admins can create guardrails."
        : undefined;

  const model = signal.model || defaults.model;
  const reason =
    hostRestriction ??
    (unsaved
      ? "Save your changes before exporting."
      : signal.enabled === false
        ? "Turn on this signal before exporting."
        : decisionModels.isError
          ? "Could not check evaluation models in LiteLLM. Reload Lens to try again."
          : !decisionModels.data
            ? "Checking evaluation models in LiteLLM."
            : !decisionModels.data.has(model)
              ? "Save an evaluation model configured for the Decisions API in LiteLLM."
              : undefined);
  const create = useMutation({
    mutationFn: () => {
      if (!gateway || reason) throw new Error("Guardrail export is unavailable");
      return gateway.create({
        id: signal.id,
        question: signal.question,
        model,
        threshold: signal.threshold ?? defaults.threshold,
        skipSystemMessages,
        failOpen,
      });
    },
    onSuccess: () => setOpen(false),
    retry: false,
  });
  const label = `Export ${signal.name} as guardrail`;

  if (!binary) return null;
  return (
    <Dialog open={open} onOpenChange={(next) => !create.isPending && setOpen(next)}>
      <section aria-label="Export as guardrail" className="space-y-2 border-t pt-4">
        <p className="text-xs text-muted-foreground">
          Create a guardrail in LiteLLM with this signal's saved question, model and threshold. Test it before
          attaching it to traffic.
        </p>
        <TooltipProvider>
          {reason ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    role="group"
                    aria-label={label}
                    tabIndex={0}
                    className="inline-flex cursor-not-allowed rounded-md focus-visible:ring-2"
                  />
                }
              >
                <Button type="button" size="sm" variant="outline" aria-label={label} disabled>
                  Export as guardrail
                </Button>
              </TooltipTrigger>
              <TooltipContent>{reason}</TooltipContent>
            </Tooltip>
          ) : (
            <DialogTrigger
              render={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={label}
                  disabled={create.isPending || create.isSuccess}
                />
              }
              onClick={() => create.reset()}
            >
              Export as guardrail
            </DialogTrigger>
          )}
        </TooltipProvider>
        <DialogContent showCloseButton={!create.isPending}>
          <DialogHeader>
            <DialogTitle>Create guardrail</DialogTitle>
            <DialogDescription>
              Use the saved question, model and threshold from {signal.name}.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-5 py-2">
            <div className="flex items-start gap-3">
              <Checkbox
                id={`${optionsId}-system`}
                aria-describedby={`${optionsId}-system-help`}
                checked={skipSystemMessages}
                onCheckedChange={setSkipSystemMessages}
                disabled={create.isPending}
                className="mt-0.5"
              />
              <div className="space-y-1">
                <label htmlFor={`${optionsId}-system`} className="font-medium">
                  Skip system messages
                </label>
                <p id={`${optionsId}-system-help`} className="text-xs text-muted-foreground">
                  Exclude your agent's instructions from the check. The model still receives them.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <Checkbox
                id={`${optionsId}-failure`}
                aria-describedby={`${optionsId}-failure-help`}
                checked={failOpen}
                onCheckedChange={setFailOpen}
                disabled={create.isPending}
                className="mt-0.5"
              />
              <div className="space-y-1">
                <label htmlFor={`${optionsId}-failure`} className="font-medium">
                  Allow requests if the check fails
                </label>
                <p id={`${optionsId}-failure-help`} className="text-xs text-muted-foreground">
                  Continue if the evaluation model times out or errors. Detected violations still block.
                </p>
              </div>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">Test the guardrail before attaching it to traffic.</p>
          {create.isError && (
            <p role="alert" className="text-xs text-destructive">
              {exportError(create.error)}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={create.isPending}
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button type="button" disabled={create.isPending || !!reason} onClick={() => create.mutate()}>
              {create.isPending ? "Creating…" : "Approve and create"}
            </Button>
          </DialogFooter>
        </DialogContent>
        {create.isSuccess && (
          <p role="status" className="text-xs text-muted-foreground wrap-anywhere">
            Created {create.data} in LiteLLM. Attach it to traffic to start blocking.
          </p>
        )}
      </section>
    </Dialog>
  );
}

function exportError(error: Error): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Sign in to LiteLLM again, then reload Lens.";
    if (error.status === 403) return "Only LiteLLM Gateway admins can create guardrails.";
    if (error.status >= 400 && error.status < 500) return `Could not export: ${extractProxyErrorMessage(error)}`;
  }
  return "Could not confirm export. Check Guardrails in LiteLLM before trying again.";
}
