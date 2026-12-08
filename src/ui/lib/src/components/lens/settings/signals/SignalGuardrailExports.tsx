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
  traceExample,
}: {
  signal: Signal;
  defaults: Pick<SignalConfig, "model" | "threshold">;
  unsaved?: boolean;
  traceExample?: { quote?: string };
}) {
  const optionsId = useId();
  const [open, setOpen] = useState(false);
  const [skipSystemMessages, setSkipSystemMessages] = useState(true);
  const [failOpen, setFailOpen] = useState(false);
  const [selectedModel, setSelectedModel] = useState<string>();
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

  const savedModel = signal.model || defaults.model;
  const compatibleModels = decisionModels.data;
  const model = selectedModel ?? (compatibleModels?.has(savedModel) ? savedModel : "");
  const threshold = signal.threshold ?? defaults.threshold;
  const reason =
    hostRestriction ??
    (unsaved
      ? "Save your changes before exporting."
      : signal.enabled === false
        ? "Turn on this signal before exporting."
        : decisionModels.isError
          ? "Could not check evaluation models in LiteLLM. Reload Lens to try again."
          : !compatibleModels
            ? "Checking evaluation models in LiteLLM."
            : traceExample
              ? compatibleModels.size === 0
                ? "Configure a Decision Model in LiteLLM before creating a guardrail."
                : undefined
              : !compatibleModels.has(savedModel)
                ? "Save an evaluation model configured for the Decisions API in LiteLLM."
                : undefined);
  const canCreate = !reason && Boolean(compatibleModels?.has(model));
  const create = useMutation({
    mutationFn: () => {
      if (!gateway || !canCreate) throw new Error("Guardrail export is unavailable");
      return gateway.create({
        id: signal.id,
        question: signal.question,
        model,
        threshold,
        skipSystemMessages,
        failOpen,
      });
    },
    onSuccess: () => setOpen(false),
    retry: false,
  });
  const action = traceExample ? "Create guardrail" : "Export as guardrail";
  const label = traceExample ? action : `Export ${signal.name} as guardrail`;

  if (!binary) return null;
  return (
    <Dialog open={open} onOpenChange={(next) => !create.isPending && setOpen(next)}>
      <section aria-label={action} className={traceExample ? "space-y-1" : "space-y-2 border-t pt-4"}>
        {!traceExample && (
          <p className="text-xs text-muted-foreground">
            Create a guardrail in LiteLLM with this signal's saved question, model and threshold. Test it before
            attaching it to traffic.
          </p>
        )}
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
                  {action}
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
              {action}
            </DialogTrigger>
          )}
        </TooltipProvider>
        <DialogContent showCloseButton={!create.isPending}>
          <DialogHeader>
            <DialogTitle>Create guardrail</DialogTitle>
            <DialogDescription>
              {traceExample
                ? `Create a LiteLLM pre-call guardrail from ${signal.name}. It won't be attached to traffic automatically.`
                : `Use the saved question, model and threshold from ${signal.name}.`}
            </DialogDescription>
          </DialogHeader>
          {traceExample && (
            <div className="space-y-3 text-sm">
              <div className="space-y-1">
                <label htmlFor={`${optionsId}-model`} className="font-medium">Decision model</label>
                <select
                  id={`${optionsId}-model`}
                  value={model}
                  onChange={(event) => setSelectedModel(event.target.value)}
                  disabled={create.isPending}
                  className="block h-8 w-full rounded-md border bg-background px-2 text-sm"
                >
                  <option value="" disabled>Select a decision model</option>
                  {Array.from(compatibleModels ?? []).sort().map((name) => <option key={name}>{name}</option>)}
                </select>
              </div>
              <div>
                <h3 className="font-medium">Signal question</h3>
                <p className="max-h-24 overflow-auto break-words whitespace-pre-wrap text-muted-foreground">{signal.question}</p>
              </div>
              <p><span className="font-medium">Block threshold:</span> {threshold}</p>
              {traceExample.quote && (
                <div>
                  <h3 className="font-medium">Flagged example</h3>
                  <p className="text-xs text-muted-foreground">Reference for testing. This text is not saved to the guardrail.</p>
                  <pre className="max-h-28 overflow-auto rounded-md bg-muted p-2 text-xs break-words whitespace-pre-wrap">{traceExample.quote}</pre>
                </div>
              )}
            </div>
          )}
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
            <Button type="button" disabled={create.isPending || !canCreate} onClick={() => create.mutate()}>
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
