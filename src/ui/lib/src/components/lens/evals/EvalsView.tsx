"use client";

import { useState } from "react";
import {
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type TableOptions,
} from "@tanstack/react-table";
import {
  ChevronLeft,
  ChevronRight,
  Code2,
  FlaskConical,
  Loader2,
  Plus,
  TriangleAlert,
} from "lucide-react";

import { Inspector } from "../../shared/Inspector";
import { InspectorTable } from "../../shared/InspectorTable";
import { StateMessage } from "../../shared/StateMessage";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { EndpointRunActions } from "./runs/EndpointRunActions";
import { HttpAgentSetup } from "./runs/HttpAgentSetup";
import { useDatasets } from "../datasets/api";
import type { DatasetSummary } from "../datasets/types";
import { useEvalRunRoute, useLensRoute } from "../route";
import { FINDING_PANEL_WIDTH_KEY } from "../storage";
import { NewEval } from "./NewEval";
import { LensPageHeader } from "../ui/LensPageHeader";
import { useEvalDefinition, useEvals } from "./runs/api";
import { RunDetail } from "./runs/RunDetail";
import { RunsTab } from "./runs/RunsTab";
import type { EvalDefinition } from "./runs/types";
import { gateLabel, scorerLabel } from "./labels";
import { useLensHost } from "../../../host/LensHost";
import { useLensApi } from "../data/LensServices";
import { useOptionalOnboarding } from "../onboarding/OnboardingContext";
import { EndpointEvalDialog, type EndpointStep } from "./EndpointEvalDialog";

export function EvalsView() {
  const { evalName, runId, caseId, openEval, openRun, openCase } =
    useEvalRunRoute();
  const [creating, setCreating] = useState(false);
  const [step, setStep] = useState<EndpointStep | null>(null);
  const { agentRegistration } = useLensHost();
  const { scope } = useLensApi();
  const onboarding = useOptionalOnboarding();
  const hasRegistration = agentRegistration === true && scope !== "demo" && !onboarding?.readOnly;
  const create = () => hasRegistration ? setStep("eval") : setCreating(true);
  if (runId)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-card">
        <RunDetail
          key={runId}
          runId={runId}
          caseId={caseId}
          onBack={() => openRun(null)}
          onOpenCase={openCase}
        />
      </div>
    );
  if (creating)
    return (
      <NewEval
        onCancel={() => setCreating(false)}
        onSaved={(name) => {
          setCreating(false);
          openEval(name);
        }}
      />
    );
  if (evalName)
    return (
      <EvalPage
        key={evalName}
        name={evalName}
        onBack={() => openEval(null)}
        onOpenRun={openRun}
      />
    );
  return (
    <>
      <LensPageHeader
        page="evals"
        title="Evals"
        description="Run your agent against saved test cases. Inspect every result and trace"
        actions={
          <>
            {hasRegistration && <Button size="sm" variant="outline" onClick={() => setStep("register")}>Register agent endpoint</Button>}
            <Button size="sm" onClick={create}><Plus /> New eval</Button>
          </>
        }
      />
      <div className="lens-page-body flex min-h-0 flex-1 flex-col">
        <EvalList onOpen={openEval} onCreate={create} />
      </div>
      {hasRegistration && step && <EndpointEvalDialog initial={step} close={() => setStep(null)} manual={() => {
        setStep(null); setCreating(true);
      }} />}
    </>
  );
}

const loading = (title: string) => (
  <StateMessage
    role="status"
    icon={
      <Loader2 className="size-5 animate-spin motion-reduce:animate-none" />
    }
    title={title}
    description="This takes a moment."
  />
);

const failed = (title: string, error: Error, retry?: () => void) => (
  <StateMessage
    role="alert"
    tone="destructive"
    icon={<TriangleAlert className="size-5" />}
    title={title}
    description={error.message}
  >
    {retry && (
      <Button size="sm" variant="outline" onClick={retry}>
        Try again
      </Button>
    )}
  </StateMessage>
);

const datasetLabel = (
  definition: EvalDefinition,
  datasets: readonly DatasetSummary[],
) => {
  const dataset = datasets.find(
    (item) => item.id === definition.spec.dataset_id,
  );
  const name = dataset?.name ?? definition.spec.dataset_id;
  return `${name}@${definition.spec.revision ?? dataset?.revision ?? "latest"}`;
};

function EvalList({
  onOpen,
  onCreate,
}: {
  onOpen: (name: string) => void;
  onCreate: () => void;
}) {
  const evals = useEvals();
  const datasets = useDatasets();
  const route = useLensRoute();
  if (evals.isPending) return loading("Loading evals…");
  if (evals.error)
    return failed(
      "Couldn't load evals",
      evals.error,
      () => void evals.refetch(),
    );
  if (evals.data.length === 0)
    return (
      <div className="lens-empty-state flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
        <StateMessage
          role="status"
          icon={<FlaskConical className="size-5" />}
          title="Test a change before you ship it"
          description="An eval runs your agent on saved examples and checks the results. Choose a dataset and set what counts as a pass. Open a result to see the answer and its trace."
        >
          {datasets.isSuccess && datasets.data.length === 0 ? (
            <Button size="sm" onClick={() => route.setTab("datasets")}>
              Create a dataset first
            </Button>
          ) : (
            <Button size="sm" onClick={onCreate}>
              Create your first eval
            </Button>
          )}
        </StateMessage>
      </div>
    );
  return (
    <EvalTable
      evals={evals.data}
      datasets={datasets.data ?? []}
      onOpen={onOpen}
    />
  );
}

function EvalTable({
  evals,
  datasets,
  onOpen,
}: {
  evals: readonly EvalDefinition[];
  datasets: readonly DatasetSummary[];
  onOpen: (name: string) => void;
}) {
  const columns: ColumnDef<EvalDefinition>[] = [
    {
      id: "name",
      header: "Eval",
      cell: ({ row }) => (
        <span className="flex min-w-0 items-center gap-2.5">
          <FlaskConical
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className="truncate font-medium" title={row.original.name}>
            {row.original.name}
          </span>
        </span>
      ),
    },
    {
      id: "execution",
      size: 150,
      header: "Execution",
      cell: ({ row }) => (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
          <Code2 aria-hidden="true" className="size-3.5" />
          {row.original.spec.agent_io ? "HTTP contract" : "Code / SDK"}
        </span>
      ),
    },
    {
      id: "agent",
      size: 160,
      header: "Agent",
      cell: ({ row }) => (
        <span className="block truncate" title={row.original.spec.agent}>
          {row.original.spec.agent}
        </span>
      ),
    },
    {
      id: "dataset",
      size: 240,
      header: "Dataset",
      cell: ({ row }) => (
        <span
          className="block truncate text-muted-foreground"
          title={datasetLabel(row.original, datasets)}
        >
          {datasetLabel(row.original, datasets)}
        </span>
      ),
    },
    {
      id: "open",
      size: 40,
      header: "Open",
      cell: () => (
        <ChevronRight
          aria-hidden="true"
          className="mr-2 ml-auto size-3.5 text-muted-foreground/60"
        />
      ),
      meta: { headerClassName: "sr-only", className: "pl-0" },
    },
  ];
  const tableOptions: TableOptions<EvalDefinition> = {
    data: [...evals],
    columns,
    defaultColumn: { size: undefined },
    getRowId: (definition) => definition.name,
    autoResetAll: false,
    getCoreRowModel: getCoreRowModel(),
  };
  const table = useReactTable(tableOptions);
  return (
    <Inspector.Root
      items={evals}
      itemKey={(definition) => definition.name}
      selected={null}
      onSelectedChange={(definition) => definition && onOpen(definition.name)}
      noun="eval"
      storageKey={FINDING_PANEL_WIDTH_KEY}
    >
      <div className="lens-panel flex min-h-0 flex-1 flex-col overflow-hidden">
        <InspectorTable.Root table={table}>
          <InspectorTable.Grid
            aria-label="Evals"
            className="lens-table text-[13px]"
            style={{ minWidth: 720 }}
          >
            <InspectorTable.Header />
            <InspectorTable.Body<EvalDefinition> rowHeight={() => 44}>
              {(row) => (
                <InspectorTable.Row
                  row={row}
                  item={row.original}
                  tabIndex={0}
                  aria-label={row.original.name}
                  className="h-11"
                />
              )}
            </InspectorTable.Body>
          </InspectorTable.Grid>
        </InspectorTable.Root>
        <footer className="lens-toolbar flex h-8 shrink-0 items-center border-t px-3 text-xs text-muted-foreground">
          {evals.length} {evals.length === 1 ? "eval" : "evals"}
        </footer>
      </div>
    </Inspector.Root>
  );
}

function EvalPage({
  name,
  onBack,
  onOpenRun,
}: {
  name: string;
  onBack: () => void;
  onOpenRun: (runId: string) => void;
}) {
  const definition = useEvalDefinition(name);
  const datasets = useDatasets();
  const [apiSetup, setApiSetup] = useState(false);
  const [startingEndpoint, setStartingEndpoint] = useState(false);
  if (definition.isPending) return loading("Loading eval…");
  if (definition.error) return failed("Couldn't load eval", definition.error);
  const spec = definition.data.spec;
  const dataset = datasets.data?.find((item) => item.id === spec.dataset_id);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-card">
      <LensPageHeader
        title={name}
        actions={
          spec.agent_io ? (
            <EndpointRunActions
              key={definition.data.name}
              definition={definition.data}
              onCli={() => setApiSetup(true)}
              onStarting={setStartingEndpoint}
              onOpen={onOpenRun}
            />
          ) : undefined
        }
        navigation={
          <Button
            variant="ghost"
            size="xs"
            className="-ml-2 text-muted-foreground"
            onClick={onBack}
          >
            <ChevronLeft /> Evals
          </Button>
        }
        description={
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Code2 aria-hidden="true" className="size-3.5" />
              {spec.agent_io ? "Saved HTTP contract" : "Runs in your code"}
            </span>
            <span>
              Agent{" "}
              <span className="font-medium text-foreground">{spec.agent}</span>
            </span>
            <span>
              Dataset{" "}
              <span className="font-medium text-foreground">
                {datasetLabel(definition.data, datasets.data ?? [])}
              </span>
            </span>
          </div>
        }
      >
        <details className="text-xs text-muted-foreground">
          <summary className="w-fit cursor-pointer hover:text-foreground">
            Scoring configuration
          </summary>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
            <dt>Scorers</dt>
            <dd>{spec.scorers.map(scorerLabel).join(", ")}</dd>
            <dt>Trials per case</dt>
            <dd>{spec.trials}</dd>
            <dt>Pass criteria</dt>
            <dd>{gateLabel(spec.gate)}</dd>
          </dl>
        </details>
      </LensPageHeader>
      <RunsTab
        definition={definition.data}
        startingEndpoint={startingEndpoint}
        datasetName={dataset?.name ?? spec.dataset_id}
        revision={spec.revision ?? dataset?.revision ?? 1}
        onOpen={onOpenRun}
      />
      {apiSetup && (
        <Dialog open onOpenChange={setApiSetup}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>Run from CLI</DialogTitle>
              <DialogDescription>
                Run this saved eval from your machine or CI
              </DialogDescription>
            </DialogHeader>
            <HttpAgentSetup definition={definition.data} />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
