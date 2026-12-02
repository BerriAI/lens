"use client";

import { useState } from "react";
import { ArrowLeft, Download, Loader2, TriangleAlert } from "lucide-react";
import { Button } from "../../ui/button";
import { StateMessage } from "../../shared/StateMessage";
import { useDatasetRoute, useOptimizationRoute } from "../route";
import { useOptimizationStore } from "../data/LensServices";
import { IdChip } from "../traces/ui/IdChip";
import {
  isRevisionConflict,
  useDataset,
  useExportDataset,
  useSaveRevision,
} from "./api";
import { AddCaseDialog } from "./AddCaseDialog";
import { CasePanel } from "./CasePanel";
import { LensPageHeader } from "../ui/LensPageHeader";
import { CaseTable } from "./CaseTable";
import {
  changedEdits,
  withEdits,
  type CaseEdit,
  type CaseEdits,
} from "./caseView";
import type { Dataset } from "./types";

export interface DatasetDetailProps {
  readonly datasetId: string;
  readonly readOnly: boolean;
  readonly onBack: () => void;
}

export function DatasetDetail({
  datasetId,
  readOnly,
  onBack,
}: DatasetDetailProps) {
  const { revision, setRevision } = useDatasetRoute();
  const latest = useDataset(datasetId);
  const viewed = useDataset(datasetId, revision);
  if (latest.isPending || viewed.isPending)
    return (
      <StateMessage
        role="status"
        icon={
          <Loader2 className="size-5 animate-spin motion-reduce:animate-none" />
        }
        title="Loading dataset…"
        description="Fetching its cases."
      />
    );
  if (!latest.data || !viewed.data)
    return (
      <StateMessage
        role="alert"
        tone="destructive"
        icon={<TriangleAlert className="size-5" />}
        title="Couldn't load this dataset"
        description={
          (latest.error ?? viewed.error)?.message ??
          "The proxy returned no dataset."
        }
      >
        <Button size="sm" variant="outline" onClick={onBack}>
          All datasets
        </Button>
      </StateMessage>
    );
  return (
    <DatasetRevision
      viewed={viewed.data}
      latest={latest.data}
      fetchingLatest={latest.isFetching}
      readOnly={readOnly}
      onBack={onBack}
      onPickRevision={(next) =>
        setRevision(next === latest.data.revision ? null : next)
      }
      onShowLatest={() => setRevision(null)}
      onReload={() => void latest.refetch()}
    />
  );
}

interface DatasetRevisionProps {
  readonly viewed: Dataset;
  readonly latest: Dataset;
  readonly fetchingLatest: boolean;
  readonly readOnly: boolean;
  readonly onBack: () => void;
  readonly onPickRevision: (revision: number) => void;
  readonly onShowLatest: () => void;
  readonly onReload: () => void;
}

interface Draft {
  readonly base: Dataset;
  readonly edits: CaseEdits;
}

function makeDraft(base: Dataset, edits: CaseEdits): Draft | null {
  const changes = changedEdits(base.cases, edits);
  return Object.keys(changes).length ? { base, edits: changes } : null;
}

function DatasetRevision(props: DatasetRevisionProps) {
  const {
    viewed,
    latest,
    fetchingLatest,
    readOnly,
    onBack,
    onPickRevision,
    onShowLatest,
    onReload,
  } = props;
  const { caseId, setCaseId } = useDatasetRoute();
  const optimize = useOptimizationRoute();
  const optimizationStore = useOptimizationStore();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [addingCase, setAddingCase] = useState(false);
  const save = useSaveRevision();
  const exportDataset = useExportDataset();
  const dataset = draft?.base ?? viewed;
  const isLatest = dataset.revision === latest.revision;
  const editable = !readOnly && (isLatest || draft !== null);
  const cases = draft ? withEdits(dataset.cases, draft.edits) : dataset.cases;
  const saveConflict = isRevisionConflict(save.error);
  const conflict =
    draft !== null && !save.isPending && (!isLatest || saveConflict);
  const missingEditedCase =
    conflict &&
    !isLatest &&
    Object.keys(draft.edits).some(
      (id) => !latest.cases.some((item) => item.id === id),
    );
  const edit = (id: string, next: CaseEdit) =>
    setDraft((current) =>
      makeDraft(current?.base ?? viewed, {
        ...current?.edits,
        [id]: { ...current?.edits[id], ...next },
      }),
    );
  const discardDraft = () => {
    setDraft(null);
    save.reset();
    onShowLatest();
    if (saveConflict && isLatest) onReload();
  };
  const applyDraft = () => {
    if (!draft || isLatest || missingEditedCase) return;
    setDraft(makeDraft(latest, draft.edits));
    save.reset();
    onShowLatest();
  };
  const saveRevision = () =>
    save.mutate(
      {
        datasetId: dataset.id,
        body: { base_revision: dataset.revision, cases },
      },
      {
        onSuccess: () => {
          setDraft(null);
          onShowLatest();
        },
      },
    );
  const casePanelOpen = cases.some((item) => item.id === caseId);
  const conflictNotice = conflict && (
    <div
      role="alert"
      className="shrink-0 space-y-2 border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-sm text-destructive"
    >
      <p>
        Someone saved a newer revision. Your draft is still here.{" "}
        {isLatest
          ? "Check for the latest revision to apply your edits."
          : missingEditedCase
            ? "You can't apply it because an edited case is missing from the latest revision."
            : "Applying your draft replaces changes to the same fields. Review the result before saving."}
      </p>
      <div className="flex flex-wrap gap-2">
        {isLatest ? (
          <Button
            variant="outline"
            size="sm"
            disabled={fetchingLatest}
            onClick={onReload}
          >
            Check for latest revision
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={missingEditedCase}
            onClick={applyDraft}
          >
            Apply draft to latest
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={discardDraft}>
          Discard draft
        </Button>
      </div>
    </div>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {addingCase && (
        <AddCaseDialog
          datasetId={dataset.id}
          onClose={() => setAddingCase(false)}
          onSaved={(id) => {
            setAddingCase(false);
            onShowLatest();
            setCaseId(id);
          }}
        />
      )}
      <LensPageHeader
        navigation={
          <Button size="xs" variant="ghost" onClick={onBack}>
            <ArrowLeft aria-hidden="true" /> Datasets
          </Button>
        }
        title={dataset.name}
        description={dataset.agent_name || "Any agent"}
        actions={
          <>
            {!readOnly && isLatest && (
              <Button
                size="sm"
                disabled={draft !== null || save.isPending}
                onClick={() => setAddingCase(true)}
              >
                Add case
              </Button>
            )}
            {optimizationStore && (
              <Button
                size="sm"
                onClick={() =>
                  optimize.create("offline", dataset.id, dataset.revision)
                }
              >
                Optimize models
              </Button>
            )}
            <IdChip value={dataset.id} label="Copy dataset ID" />
            <RevisionPicker
              revision={dataset.revision}
              latest={latest.revision}
              disabled={draft !== null}
              onPick={onPickRevision}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={exportDataset.isPending}
              onClick={() =>
                exportDataset.mutate({
                  id: dataset.id,
                  name: dataset.name,
                  revision: dataset.revision,
                })
              }
            >
              <Download className="size-3.5" />
              Export JSONL
            </Button>
            {editable && (
              <>
                {draft && !conflict && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={save.isPending}
                    onClick={discardDraft}
                  >
                    Discard draft
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={!draft || conflict || save.isPending}
                  onClick={saveRevision}
                >
                  {save.isPending && (
                    <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                  )}
                  Save as revision {dataset.revision + 1}
                </Button>
              </>
            )}
          </>
        }
      />
      <section aria-label="Cases" className="flex min-h-0 flex-1 flex-col">
        {!casePanelOpen && conflictNotice}
        <SaveProblem
          error={(saveConflict ? null : save.error) ?? exportDataset.error}
        />
        {!isLatest && !draft && (
          <p
            role="status"
            className="border-b px-4 py-2 text-xs text-muted-foreground"
          >
            Revision {dataset.revision} is read-only. Switch to the latest
            revision to make changes.
          </p>
        )}
        {cases.length === 0 ? (
          <p className="lens-empty-state m-4 rounded-xl border border-dashed px-4 py-10 text-center text-sm text-muted-foreground">
            This revision has no cases.
          </p>
        ) : (
          <CaseTable
            cases={cases}
            editable={editable && !save.isPending}
            selectedId={caseId}
            onSelect={setCaseId}
            onToggle={(id, included) => edit(id, { included })}
          >
            {(item) => (
              <>
                {casePanelOpen && conflictNotice}
                <CasePanel
                  key={item.id}
                  item={item}
                  datasetName={dataset.name}
                  editable={editable && !save.isPending}
                  onEdit={(next) => edit(item.id, next)}
                />
              </>
            )}
          </CaseTable>
        )}
      </section>
    </div>
  );
}

function SaveProblem({ error }: { error: Error | null }) {
  if (!error) return null;
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-sm text-destructive"
    >
      <span className="min-w-0">{error.message}</span>
    </div>
  );
}

function RevisionPicker({
  revision,
  latest,
  disabled,
  onPick,
}: {
  revision: number;
  latest: number;
  disabled: boolean;
  onPick: (revision: number) => void;
}) {
  const revisions = Array.from(
    { length: latest + 1 },
    (_, offset) => latest - offset,
  );
  return (
    <select
      aria-label="Revision"
      className="h-8 rounded-md border border-[var(--lens-brand)]/20 bg-background pr-7 pl-2 font-mono text-xs text-[var(--lens-brand)] hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
      value={revision}
      disabled={disabled}
      onChange={(event) => onPick(Number(event.target.value))}
    >
      {revisions.map((value) => (
        <option key={value} value={value}>
          Revision {value}
          {value === latest ? " (latest)" : ""}
        </option>
      ))}
    </select>
  );
}
