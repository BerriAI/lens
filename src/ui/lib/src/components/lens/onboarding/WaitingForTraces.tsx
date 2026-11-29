"use client";

import { Activity, ArrowRight, RefreshCw } from "lucide-react";
import { Button } from "../../ui/button";
import { useConnectProjectRoute } from "../route";

export function WaitingForTraces({
  onConnect,
  onCheck,
  checking,
  detail,
}: {
  readonly onConnect?: () => void;
  readonly onCheck: () => void;
  readonly checking: boolean;
  readonly detail?: string | null;
}) {
  const [project] = useConnectProjectRoute();
  return (
    <section
      aria-label="Waiting for traces"
      className="lens-page-body flex flex-1 flex-col items-center justify-center"
    >
      <div className="w-full max-w-md py-8">
        <Activity aria-hidden className="mb-4 size-6 text-muted-foreground" />
        <h2 className="text-lg font-semibold">
          {project ? "Your first trace will appear here" : "See what your agent does"}
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          {project ? (
            <>
              Continue connecting <span className="break-all font-medium text-foreground">{project.name}</span>, then
              run a task with it. You can open the trace here when it arrives.
            </>
          ) : (
            "A trace shows one run of your agent: its prompts, replies, tool calls, cost, and errors. Connect an agent, run a task, then open its trace here."
          )}
        </p>
        {onConnect && (
          <Button className="mt-4" onClick={onConnect}>
            {project ? "Continue setup" : "Connect agent"}
            <ArrowRight aria-hidden className="size-4" />
          </Button>
        )}
        {detail && (
          <p role="alert" className="mt-4 text-sm text-muted-foreground">
            Lens cannot receive traces yet. Open Connect agent to check the connection and finish setup.
          </p>
        )}
        <div className="mt-4">
          <Button
            variant="ghost"
            size="sm"
            disabled={checking}
            onClick={onCheck}
            className="px-0 text-xs text-muted-foreground"
          >
            <RefreshCw aria-hidden className="size-3.5" />
            {checking ? "Checking…" : "Check for traces"}
          </Button>
        </div>
      </div>
    </section>
  );
}
