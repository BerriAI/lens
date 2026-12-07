"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

type Preview = components["schemas"]["TraceDeletionPreview"];
type Job = components["schemas"]["TraceDeletionJob"];
type Selection =
  paths["/lens/admin/trace-deletions/preview"]["post"]["requestBody"]["content"]["application/json"];
const endpoint = "/lens/admin/trace-deletions";

export function DeleteTraces({ accessToken, onDeleted }: { accessToken: string; onDeleted?: () => void }) {
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<Selection["scope"]>("service");
  const [service, setService] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const listId = useId();
  const jobKey = ["traceDeletion", accessToken];
  const job = useQuery({
    queryKey: jobKey,
    queryFn: () => apiClient.get<Job | null>(endpoint, { accessToken }),
    enabled: (query) => open || query.state.data?.status === "running",
    refetchInterval: (query) =>
      query.state.data?.status === "running" ? 1000 : false,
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
        body: (scope === "all"
          ? { scope }
          : { scope, service }) satisfies Selection,
      }),
    onSuccess: setPreview,
  });
  const submit = useMutation({
    mutationFn: (id: string) =>
      apiClient.post<Job>(endpoint + "/" + encodeURIComponent(id), {
        accessToken,
      }),
    onSuccess: (data) => {
      cache.setQueryData(jobKey, data);
      setPreview(null);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 410) setPreview(null);
      void job.refetch();
    },
  });
  const refreshed = useRef("");
  const completed = job.data?.status === "completed" ? job.data.id : "";
  useEffect(() => {
    if (!completed || completed === refreshed.current) return;
    refreshed.current = completed;
    void cache.invalidateQueries({
      predicate: (query) =>
        /^(agentTrace|traceConversation|trace-availability|traceDeletionServices|traceSources|company-dashboard|company-analysis-progress|company-breakdown|company-work-models)/.test(
          String(query.queryKey[0]),
        ),
    });
    onDeleted?.();
  }, [completed, cache, onDeleted]);
  const running = job.data?.status === "running";
  const failed = job.data?.status === "failed" ? job.data : null;
  const canPreview = !running && (!failed || failed.step === 0);
  const busy = prepare.isPending || submit.isPending;
  const error = prepare.error ?? submit.error ?? job.error;
  function changeScope() {
    setPreview(null);
    prepare.reset();
    submit.reset();
  }
  function setDialogOpen(next: boolean) {
    if (!next && busy) return;
    setOpen(next);
    if (!next) changeScope();
  }
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Delete traces
      </Button>
      <Dialog open={open} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete traces</DialogTitle>
            <DialogDescription>
              Preview the retained traces to permanently delete from this
              gateway. New traces can continue arriving.
            </DialogDescription>
          </DialogHeader>
          {running && (
            <p role="status">
              Deleting {job.data?.count.toLocaleString()} traces. You can close
              this dialog.
            </p>
          )}
          {failed && (
            <p role="alert">
              Deletion stopped before it finished. Retry to continue with the
              same traces.
            </p>
          )}
          {canPreview && (
            <fieldset className="space-y-3" disabled={busy}>
              <legend className="sr-only">Deletion scope</legend>
              <label className="flex items-center gap-2">
                <input
                  name={listId + "-scope"}
                  type="radio"
                  checked={scope === "service"}
                  onChange={() => {
                    changeScope();
                    setScope("service");
                  }}
                />
                One service
              </label>
              {scope === "service" && (
                <label className="grid gap-1">
                  Service name
                  <input
                    className="rounded-md border bg-background px-3 py-2"
                    list={listId}
                    value={service}
                    onChange={(e) => {
                      changeScope();
                      setService(e.target.value);
                    }}
                  />
                  <datalist id={listId}>
                    {services.data?.map((name) => (
                      <option key={name} value={name} />
                    ))}
                  </datalist>
                </label>
              )}
              <label className="flex items-center gap-2">
                <input
                  name={listId + "-scope"}
                  type="radio"
                  checked={scope === "all"}
                  onChange={() => {
                    changeScope();
                    setScope("all");
                  }}
                />
                All services
              </label>
            </fieldset>
          )}
          {preview && canPreview && (
            <p role="status">
              <strong>{preview.count.toLocaleString()} traces</strong> matched{" "}
              {preview.service || "all services"} as of{" "}
              {new Date(preview.cutoff_ms).toLocaleString()}.
            </p>
          )}
          {!preview && completed && (
            <p role="status">
              Last deletion completed. {job.data?.count.toLocaleString()} traces
              selected.
            </p>
          )}
          {error && <p role="alert">{error.message}</p>}
          {failed?.step === 0 && !preview && (
            <Button
              variant="outline"
              disabled={busy || (scope === "service" && !service.trim())}
              onClick={() => prepare.mutate()}
            >
              Preview a new deletion
            </Button>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              Close
            </Button>
            {failed && !preview ? (
              <Button disabled={busy} onClick={() => submit.mutate(failed.id)}>
                Retry deletion
              </Button>
            ) : (
              !running &&
              (preview && preview.count > 0 ? (
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() => submit.mutate(preview.id)}
                >
                  Delete {preview.count.toLocaleString()} traces
                </Button>
              ) : (
                <Button
                  disabled={
                    busy ||
                    job.isPending ||
                    (scope === "service" && !service.trim())
                  }
                  onClick={() => prepare.mutate()}
                >
                  Preview deletion
                </Button>
              ))
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
