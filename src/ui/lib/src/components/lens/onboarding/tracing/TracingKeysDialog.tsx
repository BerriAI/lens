"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { paths } from "../../../../lib/http/schema";
import { apiClient } from "../../../../lib/http/requests";
import { Button } from "../../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../../ui/dialog";
import { useLensAccessToken } from "../../data/LensServices";
import { useOnboarding } from "../OnboardingContext";
import { TracingKey } from "./TracingSetupCard";
import {
  tracingKeysQuery,
  useTracingKeys,
  type TracingKeyRecord,
} from "./tracingKeys";

type KeyActions = {
  readonly onSelect?: (key: TracingKeyRecord) => void;
  readonly onRevoked?: (id: string) => void;
};

export function TracingKeysDialog({
  open,
  onOpenChange,
  onSelect,
  onRevoked,
}: KeyActions & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Manage tracing keys</DialogTitle>
          <DialogDescription>
            Keys let agents send traces to Lens.
          </DialogDescription>
        </DialogHeader>
        {open && (
          <TracingKeyList
            onSelect={
              onSelect &&
              ((key) => {
                onSelect(key);
                onOpenChange(false);
              })
            }
            onRevoked={onRevoked}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function NewKey({ close }: { close: () => void }) {
  const token = useLensAccessToken();
  const cache = useQueryClient();
  const [name, setName] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New tracing key</DialogTitle>
          <DialogDescription>
            {secret
              ? "Copy the key before closing this window."
              : "Name the key so you can recognize or revoke it later."}
          </DialogDescription>
        </DialogHeader>
        {!secret && (
          <label className="grid gap-1 text-sm">
            Key name
            <input
              autoFocus
              className="rounded-md border bg-background px-3 py-2"
              value={name}
              maxLength={128}
              placeholder="Agent tracing"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
        )}
        <TracingKey
          accessToken={token}
          tracingKey={secret}
          name={name.trim() || undefined}
          compact
          primary
          onCreated={(value, _active, record) => {
            setSecret(value);
            cache.setQueryData<TracingKeyRecord[]>(
              tracingKeysQuery(token),
              (old) => [
                record,
                ...(old ?? []).filter((key) => key.id !== record.id),
              ],
            );
            void cache.invalidateQueries({ queryKey: tracingKeysQuery(token) });
          }}
        />
        {secret && (
          <Button variant="outline" onClick={close}>
            Done
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}

type Selection =
  { kind: "one"; id: string; name: string } | { kind: "all"; ids: string[] };
const pageSize = 6;
const bulkPath = "/lens/admin/tracing/keys/actions/revoke";

export function TracingKeyList({
  heading,
  onSelect,
  onRevoked,
}: KeyActions & { heading?: string }) {
  const token = useLensAccessToken();
  const { canMintTracingKey, readOnly } = useOnboarding();
  const manage = canMintTracingKey && !readOnly;
  const keys = useTracingKeys(token, true);
  const cache = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [pendingSync, setPendingSync] = useState(false);
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");
  const records = keys.data ?? [];
  const filtered = records.filter((key) =>
    key.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  );
  const lastPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const current = Math.min(page, lastPage);
  const choose = (next: Selection | null) => {
    setError(false);
    setSelection(next);
  };
  const revoke = async (confirmed: Selection) => {
    setBusy(true);
    setError(false);
    try {
      const ids = new Set(
        confirmed.kind === "all" ? confirmed.ids : [confirmed.id],
      );
      if (confirmed.kind === "all") {
        const body = {
          ids: confirmed.ids,
        } satisfies paths[typeof bulkPath]["post"]["requestBody"]["content"]["application/json"];
        const active = await apiClient.post<boolean>(bulkPath, {
          accessToken: token,
          body,
        });
        setPendingSync(!active);
      } else {
        await apiClient.delete(
          "/lens/admin/tracing/keys/" + encodeURIComponent(confirmed.id),
          { accessToken: token },
        );
      }
      cache.setQueryData<TracingKeyRecord[]>(tracingKeysQuery(token), (old) =>
        old?.filter((key) => !ids.has(key.id)),
      );
      if (onRevoked) ids.forEach(onRevoked);
      setSelection(null);
      void cache.invalidateQueries({ queryKey: tracingKeysQuery(token) });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading && <h2 className="text-base font-semibold">{heading}</h2>}
        {manage && (
          <Button size="sm" variant="outline" onClick={() => setCreating(true)}>
            New tracing key
          </Button>
        )}
      </div>
      {records.length > pageSize && (
        <input
          aria-label="Search tracing keys"
          placeholder="Search keys"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(0);
          }}
          className="w-full max-w-xs rounded-md border bg-background px-3 py-1.5 text-sm"
        />
      )}
      {keys.isPending ? (
        <p role="status">Loading tracing keys…</p>
      ) : keys.isError ? (
        <div role="alert">
          Could not load tracing keys.{" "}
          <Button size="sm" variant="link" onClick={() => void keys.refetch()}>
            Retry
          </Button>
        </div>
      ) : records.length === 0 ? (
        <p className="text-muted-foreground">No tracing keys yet.</p>
      ) : (
        <>
          {filtered.length === 0 && <p>No matching tracing keys.</p>}
          <div className="divide-y divide-border/60">
            {filtered
              .slice(current * pageSize, (current + 1) * pageSize)
              .map((key) => {
                const expired =
                  key.expires_at !== null &&
                  key.expires_at * 1000 <= Date.now();
                return (
                  <section
                    key={key.id}
                    aria-label={key.name}
                    className="flex min-w-0 items-center justify-between gap-2 py-2"
                  >
                    <div className="min-w-0">
                      <p className="break-words font-medium">{key.name}</p>
                      <p className="text-xs text-muted-foreground">
                        Created {new Date(key.created_at).toLocaleString()}
                        {expired
                          ? " · Expired"
                          : key.expires_at
                            ? " · Expires " +
                              new Date(
                                key.expires_at * 1000,
                              ).toLocaleDateString()
                            : " · No expiry"}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {onSelect && !expired && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => onSelect(key)}
                        >
                          Use key in my project
                        </Button>
                      )}
                      {manage && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            choose({ kind: "one", id: key.id, name: key.name })
                          }
                        >
                          Revoke
                        </Button>
                      )}
                    </div>
                  </section>
                );
              })}
          </div>
          {lastPage > 0 && (
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!current}
                onClick={() => setPage(current - 1)}
              >
                Previous
              </Button>
              <span>
                {current + 1} of {lastPage + 1}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={current === lastPage}
                onClick={() => setPage(current + 1)}
              >
                Next
              </Button>
            </div>
          )}
        </>
      )}
      {manage && records.length > 0 && !keys.isError && (
        <Button
          size="sm"
          variant="link"
          className="h-auto px-0 text-muted-foreground"
          onClick={() =>
            choose({ kind: "all", ids: records.map((key) => key.id) })
          }
        >
          Revoke all keys
        </Button>
      )}
      {pendingSync && (
        <p role="status">
          Revocation saved. Lens will apply it when the ingestion service
          reconnects.
        </p>
      )}
      {manage && creating && <NewKey close={() => setCreating(false)} />}
      {manage && selection && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) choose(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {selection.kind === "one"
                  ? "Revoke " + selection.name + "?"
                  : "Revoke all " +
                    selection.ids.length.toLocaleString() +
                    " tracing keys?"}
              </DialogTitle>
              <DialogDescription>
                Agents using{" "}
                {selection.kind === "one" ? "this key" : "these keys"} will stop
                sending traces. Existing traces stay available. Revocation
                cannot be undone.
              </DialogDescription>
            </DialogHeader>
            {error && (
              <p role="alert">Could not confirm revocation. Try again.</p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => choose(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() => void revoke(selection)}
              >
                {busy ? "Revoking…" : "Confirm revoke"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
