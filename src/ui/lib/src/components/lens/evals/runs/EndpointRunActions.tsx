"use client";

import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Play } from "lucide-react";
import { cn } from "../../../../lib/cva.config";
import { useLensHost } from "../../../../host/LensHost";
import { Button } from "../../../ui/button";
import { useOptionalOnboarding } from "../../onboarding/OnboardingContext";
import { useLensApi } from "../../data/LensServices";
import { SELECT_CLASS } from "../HttpAgentForm";
import { evalRunKeys } from "./api";
import type { EvalDefinition } from "./types";

export function EndpointRunActions({
  definition,
  onOpen,
  onCli,
  onStarting,
}: {
  readonly definition: EvalDefinition;
  readonly onOpen: (id: string) => void;
  readonly onCli: () => void;
  readonly onStarting: (starting: boolean) => void;
}) {
  const api = useLensApi();
  const cache = useQueryClient();
  const { endpointEvals } = useLensHost();
  const readOnly = useOptionalOnboarding()?.readOnly;
  const { endpoints: listEndpoints, invoke } = api.evalRuns;
  const canInvoke =
    endpointEvals === true &&
    !readOnly &&
    api.scope !== "demo" &&
    Boolean(listEndpoints && invoke);
  const targets = useQuery({
    queryKey: [
      "eval-endpoints",
      api.scope,
      definition.name,
      definition.updated_at,
    ],
    queryFn: () => listEndpoints?.(definition.name) ?? Promise.resolve([]),
    enabled: canInvoke,
    retry: false,
  });
  const endpoints = targets.data ?? [];
  const [selected, setSelected] = useState("");
  const endpoint =
    endpoints.find((item) => item.id === selected) ?? endpoints[0];
  const request = useRef<{ target: string; key: string } | null>(null);
  const run = useMutation({
    retry: false,
    onMutate: () => onStarting(true),
    onSettled: () => onStarting(false),
    mutationFn: async () => {
      if (!endpoint || !invoke || !canInvoke || !definition.spec.agent_io)
        throw new Error("This endpoint is unavailable");
      if (request.current?.target !== endpoint.id)
        request.current = { target: endpoint.id, key: crypto.randomUUID() };
      const { run_id: id } = await invoke(
        definition.name,
        endpoint.id,
        request.current.key,
      );
      if (!id) throw new Error("The endpoint runner did not return a Lens run");
      void cache.invalidateQueries({
        queryKey: evalRunKeys.list(api.scope, { eval: definition.name }),
      });
      return id;
    },
  });
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button size="sm" variant="outline" onClick={onCli}>
        Run from CLI
      </Button>
      {canInvoke && endpoint && (
        <>
          {endpoints.length > 1 ? (
            <select
              aria-label="Agent deployment"
              className={cn(SELECT_CLASS, "h-8 w-auto max-w-48")}
              disabled={run.isPending}
              value={endpoint.id}
              onChange={(event) => {
                setSelected(event.target.value);
                run.reset();
              }}
            >
              {endpoints.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-xs text-muted-foreground">
              {endpoint.label}
            </span>
          )}
          <Button
            size="sm"
            disabled={run.isPending}
            onClick={() =>
              run.mutate(undefined, {
                onSuccess: (id) => {
                  request.current = null;
                  onOpen(id);
                },
              })
            }
          >
            {run.isPending ? <Loader2 className="animate-spin" /> : <Play />}
            {run.isPending ? "Starting eval…" : "Invoke agent endpoint"}
          </Button>
        </>
      )}
      {canInvoke && targets.isSuccess && endpoints.length === 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          No deployment is connected to this eval.
        </p>
      )}
      {canInvoke && targets.isError && (
        <p role="alert" className="text-xs text-destructive">
          Could not load agent deployments.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => void targets.refetch()}
          >
            Retry
          </button>
        </p>
      )}
      {run.isError && (
        <p role="alert" className="w-full text-right text-xs text-destructive">
          {run.error.message}
        </p>
      )}
    </div>
  );
}
