"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import type { components, paths } from "../../../../lib/http/schema";
import { ApiError } from "../../../../lib/http/client";
import { apiClient } from "../../../../lib/http/requests";
import { Button } from "../../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../ui/dialog";
import { deletionProgress } from "./deleteTracesProgress";

type Preview = components["schemas"]["TraceDeletionPreview"];
type Job = components["schemas"]["TraceDeletionJob"];
type Selection =
  paths["/lens/admin/trace-deletions/preview"]["post"]["requestBody"]["content"]["application/json"];
const endpoint = "/lens/admin/trace-deletions";

function records(preview: Preview) {
  const counts: [number, string][] = [[preview.count, "trace"]];
  if (preview.activity)
    counts.push(
      [preview.activity.usage_records, "usage record"],
      [preview.activity.log_records, "log record"],
    );
  return counts
    .map(([n, name]) => `${n.toLocaleString()} ${name}${n === 1 ? "" : "s"}`)
    .join(", ");
}

export function DeleteTraces({ accessToken }: { accessToken: string }) {
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<Selection["scope"]>("all");
  const [service, setService] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [watch, setWatch] = useState("");
  const [resumed, setResumed] = useState("");
  const listId = useId();
  const jobKey = ["traceDeletion", accessToken, watch];
  const job = useQuery({
    queryKey: jobKey,
    queryFn: () =>
      apiClient.get<Job | null>(
        watch ? endpoint + "/" + encodeURIComponent(watch) : endpoint,
        { accessToken },
      ),
    enabled: open || !!watch,
    refetchInterval: (q) => (q.state.data?.status === "running" ? 1000 : false),
    refetchIntervalInBackground: true,
  });
  const services = useQuery({
    queryKey: ["traceDeletionServices", accessToken],
    queryFn: () =>
      apiClient.get<string[]>(endpoint + "/services", { accessToken }),
    enabled: open && scope === "service",
  });
  const prepare = useMutation({
    mutationFn: () =>
      apiClient.post<Preview>(endpoint + "/preview", {
        accessToken,
        body: (scope === "service"
          ? { scope, service }
          : { scope }) satisfies Selection,
      }),
    onSuccess: setPreview,
  });
  const submit = useMutation({
    mutationFn: (id: string) =>
      apiClient.post<Job>(endpoint + "/" + encodeURIComponent(id), {
        accessToken,
      }),
    onSuccess: (data) => {
      cache.setQueryData(["traceDeletion", accessToken, data.id], data);
      setWatch(data.id);
      setPreview(null);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 410) setPreview(null);
      void job.refetch();
    },
  });
  useEffect(() => {
    if (open && !watch && !job.isFetching && job.data?.status === "running") {
      cache.setQueryData(["traceDeletion", accessToken, job.data.id], job.data);
      setWatch(job.data.id);
    }
  }, [accessToken, cache, job.data, job.isFetching, open, watch]);
  const refreshed = useRef("");
  const completed = job.data?.status === "completed" ? job.data : undefined;
  useEffect(() => {
    if (!completed || completed.id === refreshed.current) return;
    refreshed.current = completed.id;
    void cache.invalidateQueries({
      predicate: (q) =>
        /^(agentTrace|traceConversation|trace-availability|traceDeletionServices|traceFeedback|traceSignals|traceFindings|otel-log|lensAgents|company-|scope-lookup|scope-selection)/.test(
          String(q.queryKey[0]),
        ),
    });
  }, [completed, cache]);
  useEffect(() => {
    if (!open && watch && job.data && job.data.status !== "running") setWatch("");
  }, [job.data, open, watch]);
  const running = job.data?.status === "running" ? job.data : undefined;
  const deleting = submit.isPending || job.data?.status === "running";
  const progress = deleting ? deletionProgress(job.data) : null;
  const failed = job.data?.status === "failed" ? job.data : undefined;
  const finished = !!completed && !!watch;
  const choosing =
    !deleting && !finished && (!failed || failed.step === 0 || preview);
  const missingService = scope === "service" && !service.trim();
  const error = prepare.error ?? submit.error ?? job.error;
  function changeScope(next: Selection["scope"]) {
    setScope(next);
    setPreview(null);
    prepare.reset();
    submit.reset();
  }
  function setDialogOpen(next: boolean) {
    if (!next && (submit.isPending || prepare.isPending)) return;
    setOpen(next);
    if (!next) {
      if (!deleting) setWatch("");
      setResumed("");
      changeScope("all");
      setService("");
    }
  }
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setDialogOpen(true)}>
        Delete Lens data
      </Button>
      <Dialog open={open} onOpenChange={setDialogOpen}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Delete Lens data</DialogTitle>
            <DialogDescription>
              {deleting
                ? "You can close this dialog while Lens deletes the selected records."
                : finished
                  ? "Lens verified the deletion in storage."
                  : "Choose which records to permanently delete from this Lens workspace."}
            </DialogDescription>
          </DialogHeader>
          {deleting && (
            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2 text-sm">
                <p role="status" className="flex items-center gap-2 font-medium">
                  <LoaderCircle
                    aria-hidden
                    className="size-4 shrink-0 animate-spin"
                  />
                  {job.data?.activity || preview?.activity
                    ? "Deleting Lens activity…"
                    : "Deleting traces…"}
                </p>
                {progress && (
                  <span className="text-xs font-medium tabular-nums text-muted-foreground">
                    {progress.percent}%
                  </span>
                )}
              </div>
              {progress && (
                <>
                  <div
                    role="progressbar"
                    aria-label="Deletion progress"
                    aria-valuemin={0}
                    aria-valuemax={progress.totalSteps}
                    aria-valuenow={progress.completedSteps}
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-all duration-300"
                      style={{ width: `${progress.percent}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {progress.stepLabel} ({progress.currentStep} /{" "}
                      {progress.totalSteps})
                    </span>
                    <span className="tabular-nums">{progress.etaText}</span>
                  </div>
                </>
              )}
            </div>
          )}
          {failed && !deleting && (
            <p role="alert">
              Deletion stopped before it finished. Retry to continue.
            </p>
          )}
          {choosing && (
            <fieldset className="grid gap-3" disabled={prepare.isPending}>
              <legend className="sr-only">Data to delete</legend>
              <label className="flex items-center gap-2 font-medium">
                <input
                  type="radio"
                  name={listId}
                  checked={scope !== "activity"}
                  onChange={() => changeScope("all")}
                />{" "}
                Traces only
              </label>
              {scope !== "activity" && (
                <div className="ml-5 grid gap-2">
                  <label className="grid gap-1 text-sm">
                    Services{" "}
                    <select
                      className="rounded-md border bg-background px-3 py-2"
                      value={scope}
                      onChange={(e) =>
                        changeScope(
                          e.target.value === "service" ? "service" : "all",
                        )
                      }
                    >
                      <option value="all">All services</option>
                      <option value="service">One service</option>
                    </select>
                  </label>
                  {scope === "service" && (
                    <label className="grid gap-1">
                      Service name
                      <input
                        className="rounded-md border bg-background px-3 py-2"
                        list={listId + "-services"}
                        value={service}
                        onChange={(e) => {
                          changeScope("service");
                          setService(e.target.value);
                        }}
                      />
                      <datalist id={listId + "-services"}>
                        {services.data?.map((s) => (
                          <option key={s} value={s} />
                        ))}
                      </datalist>
                    </label>
                  )}
                </div>
              )}
              <label className="grid grid-cols-[auto_1fr] items-center gap-x-2 font-medium">
                <input
                  type="radio"
                  name={listId}
                  checked={scope === "activity"}
                  onChange={() => changeScope("activity")}
                />{" "}
                All Lens activity
                <span className="col-start-2 mt-1 text-sm font-normal text-muted-foreground">
                  Traces, logs, and usage history across all services. Gateway
                  billing and settings are kept.
                </span>
              </label>
            </fieldset>
          )}
          {preview && !deleting && (
            <p role="status">
              {records(preview)} matched as of{" "}
              {new Date(preview.cutoff_ms).toLocaleString()}.
            </p>
          )}
          {completed && !deleting && !preview && (
            <p role="status">
              {finished ? "Deletion complete." : "Last deletion completed."}{" "}
              {records(completed)} deleted.
            </p>
          )}
          {error && (
            <p role="alert">
              {error.message}
              {job.error && (
                <Button variant="link" onClick={() => void job.refetch()}>
                  Retry status check
                </Button>
              )}
            </p>
          )}
          {running?.wait_reason && (
            <p role="status" className="text-sm">
              {running.wait_reason === "storage_retry"
                ? "Lens is waiting for ClickHouse to recover. It will continue from this step when storage is available."
                : "Lens has seen no progress for at least a minute. You can resume this deletion from its saved step."}
            </p>
          )}
          {running && resumed === running.id && (
            <p role="status" className="text-sm">Resume requested for this deletion.</p>
          )}
          {running && (
            <DialogFooter>
              <Button variant="outline" disabled={submit.isPending} onClick={() => setDialogOpen(false)}>
                Close
              </Button>
              <Button
                disabled={submit.isPending}
                onClick={() => submit.mutate(running.id, { onSuccess: () => setResumed(running.id) })}
              >
                Resume deletion
              </Button>
            </DialogFooter>
          )}
          {!deleting && (
            <DialogFooter>
              <Button
                variant="outline"
                disabled={prepare.isPending}
                onClick={() => setDialogOpen(false)}
              >
                {finished ? "Done" : "Cancel"}
              </Button>
              {failed && !preview && (
                <Button onClick={() => submit.mutate(failed.id)}>
                  Retry deletion
                </Button>
              )}
              {choosing &&
                (preview && (preview.count > 0 || preview.activity) ? (
                  <Button
                    variant="destructive"
                    onClick={() => submit.mutate(preview.id)}
                  >
                    {preview.activity
                      ? "Delete all Lens activity"
                      : "Delete " + records(preview)}
                  </Button>
                ) : (
                  <Button
                    disabled={
                      prepare.isPending || job.isPending || missingService
                    }
                    onClick={() => prepare.mutate()}
                  >
                    {prepare.isPending
                      ? "Preparing preview…"
                      : "Preview deletion"}
                  </Button>
                ))}
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
