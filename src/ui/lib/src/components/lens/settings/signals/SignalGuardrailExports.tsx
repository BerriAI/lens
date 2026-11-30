"use client";

import { skipToken, useMutation, useQuery } from "@tanstack/react-query";

import { useLensHost } from "../../../../host/LensHost";
import { ApiError, extractProxyErrorMessage } from "../../../../lib/http/client";
import { Button } from "../../../ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../ui/tooltip";
import type { Signal, SignalConfig } from "../../model/types";

export function SignalGuardrailExport({
  signal,
  defaults,
  unsaved,
}: {
  signal: Signal;
  defaults: Pick<SignalConfig, "model" | "threshold">;
  unsaved: boolean;
}) {
  const host = useLensHost();
  const gateway = host.surface === "embedded" ? host.signalGuardrails : undefined;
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
      });
    },
    retry: false,
  });
  const label = `Export ${signal.name} as guardrail`;

  return (
    <section aria-label="Export as guardrail" className="space-y-2 border-t pt-4">
      <p className="text-xs text-muted-foreground">
        Create a guardrail in LiteLLM with this signal's saved question, model and threshold. Test it before attaching
        it to traffic.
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
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={label}
            disabled={create.isPending || create.isSuccess}
            onClick={() => create.mutate()}
          >
            {create.isPending ? "Exporting…" : "Export as guardrail"}
          </Button>
        )}
      </TooltipProvider>
      {create.isSuccess && (
        <p role="status" className="text-xs text-muted-foreground wrap-anywhere">
          Created {create.data} in LiteLLM. Attach it to traffic to start blocking.
        </p>
      )}
      {create.isError && (
        <p role="alert" className="text-xs text-destructive">
          {exportError(create.error)}
        </p>
      )}
    </section>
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
