import type { ReactNode } from "react";
import { ApiError, isStorageMemoryLimit } from "../../../lib/http/client";
import { Button } from "../../ui/button";

export function accessDenied(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export function workspaceRetryInterval(error: unknown, normalInterval: number | false = false): number | false {
  if (error instanceof ApiError) {
    if (accessDenied(error)) return false;
    if ([408, 429, 500, 502, 503, 504].includes(error.status)) return Math.max(30_000, error.retryAfterMs ?? 0);
  }
  return error instanceof TypeError || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
    ? 30_000 : normalInterval;
}

export function WorkspaceReadError({
  title, error, admin = false, retry, children,
}: {
  title: string;
  error: unknown;
  admin?: boolean;
  retry: () => void;
  children?: ReactNode;
}) {
  const memory = isStorageMemoryLimit(error);
  const checking = error == null;
  const automatic = workspaceRetryInterval(error) !== false;
  let detail = "Try again. If this continues, ask your proxy administrator to check Lens.";
  if (checking) detail = "Checking again…";
  else if (error instanceof ApiError && error.status === 401) detail = "Sign in again, then reopen Lens.";
  else if (error instanceof ApiError && error.status === 403) detail = "Ask your proxy administrator for access.";
  else if (automatic) detail = "Lens will try again automatically.";
  return (
    <section className="space-y-3">
      <div role="status" className="space-y-1">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-sm text-muted-foreground">{memory && "ClickHouse reached its memory limit. "}{detail}</p>
        {automatic && (
          <p className="text-sm text-muted-foreground">
            {!admin ? "If this continues, contact your proxy administrator." : memory
              ? "If this continues, check ClickHouse memory usage and running queries."
              : "If this continues, check the Lens service logs."}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" variant="outline" disabled={checking} onClick={retry}>Try again</Button>
        {children}
      </div>
    </section>
  );
}
