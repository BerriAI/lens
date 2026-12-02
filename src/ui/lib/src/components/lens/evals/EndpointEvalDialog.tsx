"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../ui/dialog";
import { Input } from "../../ui/input";
import { useLensAccessToken, useLensApi } from "../data/LensServices";
import { useEvalRunRoute } from "../route";
import { SELECT_CLASS } from "./HttpAgentForm";
import { evalKeys, evalRunKeys } from "./runs/api";
import { agentEndpoints, type EndpointCatalog, type RegisteredEndpoint } from "./agentEndpoints";

export type EndpointStep = "register" | "eval";

export function EndpointEvalDialog({
  initial,
  close,
  manual,
}: {
  readonly initial: EndpointStep;
  readonly close: () => void;
  readonly manual: () => void;
}) {
  const token = useLensAccessToken();
  const { scope } = useLensApi();
  const cache = useQueryClient();
  const key = ["lens-agent-endpoints", scope];
  const catalog = useQuery({
    queryKey: key,
    queryFn: () => agentEndpoints.list(token),
    retry: false,
  });
  const [step, setStep] = useState(initial);
  const [verified, setVerified] = useState<RegisteredEndpoint>();
  const [busy, setBusy] = useState(false);
  const registering = step === "register";
  const saved = (agent: RegisteredEndpoint) => {
    cache.setQueryData<EndpointCatalog>(
      key,
      (old) =>
        old && {
          ...old,
          endpoints: [...old.endpoints.filter((entry) => entry.id !== agent.id), agent],
        },
    );
    setVerified(agent);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {registering ? (verified ? "Endpoint registered" : "Register agent endpoint") : "New eval"}
          </DialogTitle>
          <DialogDescription>
            {registering
              ? verified
                ? verified.url
                : "Send a sample request and save the endpoint for future evals"
              : "Run the saved cases against a registered agent"}
          </DialogDescription>
        </DialogHeader>
        {catalog.isPending && (
          <p role="status" className="text-sm">
            Loading workspace…
          </p>
        )}
        {catalog.isError && (
          <p role="alert" className="text-sm">
            Could not load the workspace.{" "}
            <button className="underline" onClick={() => void catalog.refetch()}>
              Retry
            </button>
          </p>
        )}
        {catalog.data &&
          (registering ? (
            verified ? (
              <div className="space-y-4 text-sm">
                <div className="space-y-2 rounded-md border bg-muted/20 p-3">
                  <p className="font-medium">Sample question</p>
                  <p>{verified.sample_input}</p>
                  <p className="font-medium">Agent reply</p>
                  <p>{verified.sample_output}</p>
                </div>
                <Button onClick={() => setStep("eval")}>New eval</Button>
              </div>
            ) : (
              <RegisterEndpoint
                token={token}
                initialUrl={catalog.data.suggested_url ?? ""}
                saved={saved}
                setBusy={setBusy}
              />
            )
          ) : (
            <RunEndpointEval
              catalog={catalog.data}
              token={token}
              preferred={verified?.id}
              close={close}
              manual={manual}
              register={() => {
                setVerified(undefined);
                setStep("register");
              }}
              setBusy={setBusy}
            />
          ))}
      </DialogContent>
    </Dialog>
  );
}

function RegisterEndpoint({
  token,
  initialUrl,
  saved,
  setBusy,
}: {
  readonly token: string;
  readonly initialUrl: string;
  readonly saved: (result: RegisteredEndpoint) => void;
  readonly setBusy: (busy: boolean) => void;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const register = useMutation({
    mutationFn: () => agentEndpoints.register(token, url.trim(), key),
    retry: false,
    onMutate: () => setBusy(true),
    onSettled: () => setBusy(false),
    onSuccess: saved,
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!register.isPending) register.mutate();
      }}
    >
      <label className="grid gap-1.5 text-sm font-medium">
        Agent endpoint URL
        <Input
          type="url"
          required
          value={url}
          disabled={register.isPending}
          placeholder="https://agent.example.com/invoke"
          onChange={(event) => {
            setUrl(event.target.value);
            setKey(crypto.randomUUID());
            register.reset();
          }}
        />
      </label>
      {register.error && (
        <p role="alert" className="text-sm text-destructive">
          {register.error.message}
        </p>
      )}
      <Button type="submit" disabled={!url.trim() || register.isPending}>
        {register.isPending ? "Waiting for agent…" : "Test and register"}
      </Button>
    </form>
  );
}

function RunEndpointEval({
  catalog,
  token,
  preferred,
  close,
  manual,
  register,
  setBusy,
}: {
  readonly catalog: EndpointCatalog;
  readonly token: string;
  readonly preferred?: string;
  readonly close: () => void;
  readonly manual: () => void;
  readonly register: () => void;
  readonly setBusy: (busy: boolean) => void;
}) {
  const [datasetId, setDatasetId] = useState(catalog.datasets[0]?.id ?? "");
  const [agentId, setAgentId] = useState(preferred ?? catalog.endpoints[0]?.id ?? "");
  const [key, setKey] = useState(() => crypto.randomUUID());
  const dataset = catalog.datasets.find((item) => item.id === datasetId);
  const { openAgentRun } = useEvalRunRoute();
  const cache = useQueryClient();
  const { scope } = useLensApi();
  const run = useMutation({
    mutationFn: () => {
      if (!agentId || !dataset) throw new Error("Select a dataset and agent");
      return agentEndpoints.run(token, agentId, dataset, key);
    },
    retry: false,
    onMutate: () => setBusy(true),
    onSettled: () => setBusy(false),
    onSuccess: (result) => {
      void cache.invalidateQueries({ queryKey: evalKeys.list(scope) });
      void cache.invalidateQueries({ queryKey: evalRunKeys.all() });
      close();
      openAgentRun(result.agent, result.eval, result.run_id);
    },
  });
  const reset = () => {
    setKey(crypto.randomUUID());
    run.reset();
  };
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!run.isPending) run.mutate();
      }}
    >
      <label className="grid gap-1.5 text-sm font-medium">
        Dataset
        <select
          className={SELECT_CLASS}
          value={datasetId}
          disabled={run.isPending}
          onChange={(e) => {
            setDatasetId(e.target.value);
            reset();
          }}
        >
          {!catalog.datasets.length && <option value="">No saved datasets</option>}
          {catalog.datasets.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1.5 text-sm font-medium">
        Agent
        <select
          className={SELECT_CLASS}
          value={agentId}
          disabled={run.isPending}
          onChange={(e) => {
            setAgentId(e.target.value);
            reset();
          }}
        >
          {!catalog.endpoints.length && <option value="">No registered endpoints</option>}
          {catalog.endpoints.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}
            </option>
          ))}
        </select>
      </label>
      {!catalog.endpoints.length && (
        <Button variant="outline" type="button" onClick={register}>
          Register agent endpoint
        </Button>
      )}
      {dataset && (
        <p className="text-sm text-muted-foreground">
          Revision {dataset.revision} · {dataset.cases} cases · 1 trial per case
        </p>
      )}
      {run.error && (
        <p role="alert" className="text-sm text-destructive">
          {run.error.message}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button disabled={!dataset?.cases || !agentId || run.isPending} type="submit">
          {run.isPending ? "Starting eval…" : "Run eval"}
        </Button>
        <Button disabled={run.isPending} variant="ghost" size="sm" type="button" onClick={manual}>
          Advanced setup
        </Button>
      </div>
    </form>
  );
}
