"use client";

import { skipToken, useMutation, useQuery } from "@tanstack/react-query";

import { useLensHost } from "../../../../host/LensHost";
import type { SignalGuardrails } from "../../../../host/gatewayGuardrails";
import { ApiError, extractProxyErrorMessage } from "../../../../lib/http/client";
import { Button } from "../../../ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../ui/tooltip";
import type { Signal, SignalConfig } from "../../model/types";

type SavedSignal = Signal & {
  enabled?: boolean;
  model?: string | null;
  threshold?: number | null;
};

export function SignalGuardrailExports({ saved }: { saved: SignalConfig }) {
  const host = useLensHost();
  const signals: readonly SavedSignal[] = saved.signals ?? [];
  const gateway = host.surface === "embedded" ? host.signalGuardrails : undefined;
  const decisionModels = useQuery({
    queryKey: ["gateway-guardrail-models"],
    queryFn: gateway && signals.length > 0 ? ({ signal }) => gateway.listDecisionModels(signal) : skipToken,
    retry: false,
  });
  if (signals.length === 0) return null;

  const hostRestriction =
    host.surface !== "embedded"
      ? "Open Lens from the LiteLLM dashboard to create a guardrail."
      : !gateway
        ? "Only LiteLLM Gateway admins can create guardrails."
        : undefined;

  return (
    <section aria-label="Export signals to LiteLLM" className="space-y-2 border-t pt-4">
      <h3 className="text-sm font-medium">Export signals to LiteLLM</h3>
      <p className="text-xs text-muted-foreground">
        Export uses saved settings. Test the guardrail in LiteLLM before attaching it to traffic.
      </p>
      <TooltipProvider>
        <ul className="divide-y rounded-md border px-3">
          {signals.map((signal) => {
            const model = signal.model || saved.model;
            const reason =
              hostRestriction ??
              (signal.enabled === false
                ? "Turn on this signal and save your changes before exporting."
                : decisionModels.isError
                  ? "Could not check evaluation models in LiteLLM. Reload Lens to try again."
                  : !decisionModels.data
                    ? "Checking evaluation models in LiteLLM."
                    : !decisionModels.data.has(model)
                      ? "Save an evaluation model configured for the Decisions API in LiteLLM."
                      : undefined);
            return (
              <ExportRow
                key={signal.id}
                signal={signal}
                model={model}
                threshold={signal.threshold ?? saved.threshold}
                reason={reason}
                exportGuardrail={gateway?.create}
              />
            );
          })}
        </ul>
      </TooltipProvider>
    </section>
  );
}

function ExportRow({
  signal,
  model,
  threshold,
  reason,
  exportGuardrail,
}: {
  signal: Signal;
  model: string;
  threshold: number;
  reason: string | undefined;
  exportGuardrail: SignalGuardrails["create"] | undefined;
}) {
  const create = useMutation({
    mutationFn: () => {
      if (!exportGuardrail || reason) throw new Error("Guardrail export is unavailable");
      return exportGuardrail({ id: signal.id, question: signal.question, model, threshold });
    },
    retry: false,
  });
  const label = `Export ${signal.name} as guardrail`;

  return (
    <li className="space-y-1.5 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 text-sm wrap-anywhere">{signal.name}</span>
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
      </div>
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
    </li>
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
