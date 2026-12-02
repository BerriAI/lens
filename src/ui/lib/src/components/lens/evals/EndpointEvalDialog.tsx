"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../ui/dialog";
import { Input } from "../../ui/input";
import { useLensAccessToken, useLensApi } from "../data/LensServices";
import { datasetKeys } from "../datasets/api";
import { useEvalRunRoute } from "../route";
import { SELECT_CLASS } from "./HttpAgentForm";
import { EMPTY_AGENT_IO, jsonPointer } from "./agentIo";
import { evalKeys, evalRunKeys } from "./runs/api";
import { agentEndpoints, type EndpointCatalog, type EndpointMapping, type RegisteredEndpoint } from "./agentEndpoints";
import { EndpointSpecImport } from "./EndpointSpecImport";
import type { EndpointOperation } from "./importEndpointSpec";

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
  const key = [...datasetKeys.lists(), "agent-endpoints", scope];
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
                catalog={catalog.data}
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
  catalog,
  saved,
  setBusy,
}: {
  readonly token: string;
  readonly catalog: EndpointCatalog;
  readonly saved: (result: RegisteredEndpoint) => void;
  readonly setBusy: (busy: boolean) => void;
}) {
  const [url, setUrl] = useState(catalog.suggested_url ?? "");
  const [name, setName] = useState<string>();
  const [sample, setSample] = useState("");
  const [edits, setEdits] = useState<Partial<EndpointMapping>>({});
  const [imported, setImported] = useState<EndpointOperation>();
  const [choosingOperation, setChoosingOperation] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const savedEndpoint = catalog.endpoints.find((entry) => entry.url === url.trim());
  const mapping = {
    input_pointer: EMPTY_AGENT_IO.inputPointer, output_pointer: EMPTY_AGENT_IO.outputPointer,
    ...savedEndpoint?.mapping, ...edits,
  };
  const [key, setKey] = useState(() => crypto.randomUUID());
  const missingField = imported && (!mapping.input_pointer || (!mapping.output_pointer && !imported.outputs.includes("")));
  const register = useMutation({
    mutationFn: () => {
      if (!mapping.input_pointer || !jsonPointer.safeParse(mapping.input_pointer).success || !jsonPointer.safeParse(mapping.output_pointer).success)
        throw new Error("Use JSON Pointers such as /input and /output");
      return agentEndpoints.register(token, {
        url: url.trim(),
        ...(sample.trim() && { sample_input: sample.trim() }),
        ...(name !== undefined && { name: name.trim() }),
        ...(Object.keys(edits).length > 0 && { mapping }),
      }, key);
    },
    retry: false,
    onMutate: () => setBusy(true),
    onSettled: () => setBusy(false),
    onSuccess: saved,
  });
  const changed = () => { setKey(crypto.randomUUID()); register.reset(); };
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!register.isPending && !choosingOperation && !missingField) register.mutate();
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
            if (!imported) setEdits({});
            changed();
          }}
        />
      </label>
      <label className="grid gap-1.5 text-sm font-medium">Endpoint name (optional)
        <Input value={name ?? savedEndpoint?.name ?? ""} maxLength={80} placeholder="e.g. Support staging"
          disabled={register.isPending} onChange={(e) => { setName(e.target.value); changed(); }} />
      </label>
      {catalog.supports_sample_config && <EndpointSpecImport disabled={register.isPending} pending={setChoosingOperation} apply={(operation) => {
        setImported(operation);
        setUrl(operation.url);
        setName(operation.name);
        setEdits(operation.mapping);
        setAdvanced(true);
        changed();
      }} />}
      {imported && (
        <p role="status" className="text-xs text-muted-foreground">
          {imported.url ? `Imported POST ${imported.path}.` : `Enter the full deployment URL for POST ${imported.path}.`}
          {" "}{missingField
            ? "Choose the question and reply fields under Advanced configuration."
            : "Check the request and response fields, then test the endpoint."}
        </p>
      )}
      <details className="space-y-3 text-sm" open={advanced} onToggle={(event) => setAdvanced(event.currentTarget.open)}>
        <summary className="w-fit cursor-pointer font-medium">Advanced configuration</summary>
        <p className="text-xs text-muted-foreground">Use JSON Pointers to choose where Lens sends each question and reads the reply</p>
        {(["input_pointer", "output_pointer"] as const).map((field) => (
          <label key={field} className="grid gap-1.5 text-sm">
            {field === "input_pointer" ? "Input field in request" : "Output field in response"}
            <Input className="font-mono text-xs" value={mapping[field]} disabled={register.isPending}
              list={imported ? `spec-${field}` : undefined}
              placeholder={field === "output_pointer" && imported?.outputs.includes("") ? "Entire JSON response" : undefined}
              onChange={(e) => { setEdits({ ...edits, [field]: e.target.value }); changed(); }} />
            {imported && <datalist id={`spec-${field}`}>
              {(field === "input_pointer" ? imported.inputs : imported.outputs).map((p) => <option key={p} value={p} />)}
            </datalist>}
          </label>
        ))}
        {catalog.supports_sample_config && (
          <>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={mapping.include_request_id ?? true}
                disabled={register.isPending}
                onChange={(event) => {
                  setEdits({ ...edits, include_request_id: event.target.checked });
                  changed();
                }}
              />
              Include request_id in the JSON body
            </label>
            <label className="grid gap-1.5">
              Sample input (optional)
              <Input
                value={sample}
                placeholder="A question your agent can answer"
                disabled={register.isPending}
                onChange={(event) => {
                  setSample(event.target.value);
                  changed();
                }}
              />
            </label>
          </>
        )}
      </details>
      {register.error && (
        <p role="alert" className="text-sm text-destructive">
          {register.error.message}
        </p>
      )}
      <Button type="submit" disabled={!url.trim() || register.isPending || choosingOperation || missingField}>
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
