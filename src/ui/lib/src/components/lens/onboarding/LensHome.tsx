"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSessionStorage } from "usehooks-ts";
import { ArrowRight } from "lucide-react";
import { Button } from "../../ui/button";
import type { LensAgents } from "../agents/AgentScoped";
import { useLensAccessToken } from "../data/LensServices";
import { useConnectProjectRoute } from "../route";
import { useOnboarding } from "./OnboardingContext";
import { HomeConnectionStatus } from "./HomeConnectionStatus";
import { OwnAgentSetup } from "./OwnAgentSetup";
import { SetupAgentPrompt } from "./SetupAgentPrompt";
import {
  SETUP_AGENTS,
  agentTelemetrySettings,
  opencodePluginSettings,
  type SetupAgent,
  type SetupPath,
} from "./setupPrompt";
import { useLensHost } from "../../../host/LensHost";
import { hostedApiRoot } from "../../../lib/http/resolveApiBase";
import { getRequestBaseUrl } from "../../../lib/http/runtime";
import { LensPageHeader } from "../ui/LensPageHeader";
import {
  CodeBlock,
  TracingKey,
  useLensService,
} from "./tracing/TracingSetupCard";
import {
  createTracingKey,
  maskSecret,
  tracingKeysQuery,
  useTracingKeys,
  type TracingKeyRecord,
} from "./tracing/tracingKeys";
import { TracingKeysDialog } from "./tracing/TracingKeysDialog";
import { emptyConnection, restoreConnection } from "./homeConnection";
import { connectionAuthStatus } from "./connectionErrors";

const servedByGateway = () =>
  typeof window !== "undefined" &&
  hostedApiRoot(window.location.pathname) !== null;
const shellValue = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const PATHS: readonly {
  readonly id: SetupPath;
  readonly label: string;
  readonly detail: string;
}[] = [
  {
    id: "gateway",
    label: "Through the LiteLLM gateway",
    detail:
      "Your agent's model calls go through LiteLLM. It sends telemetry to the gateway with its LiteLLM key.",
  },
  {
    id: "standalone",
    label: "Standalone Lens",
    detail:
      "Your agent does not use LiteLLM. It sends telemetry straight to Lens with a tracing key.",
  },
];

const MANUAL_TARGET: Record<SetupAgent, string> = {
  "claude-code":
    "Run these in a terminal where ANTHROPIC_AUTH_TOKEN holds your LiteLLM key. They install the Lens plugin for Claude Code, which records each session after its next turn.",
  codex:
    "Run these in a terminal where LITELLM_API_KEY holds your LiteLLM key. They install the Lens plugin for Codex and start recording.",
  opencode:
    "On OpenCode 2.3.2 or later, run these where you start opencode. They install the Lens plugin, which sends your prompts, replies and tool content. OpenCode 1.x uses telemetry instead.",
};

export function LensHome({
  agents,
  enabled,
  onOpenAgents,
  onSetup,
}: {
  readonly agents: LensAgents;
  readonly enabled: boolean;
  readonly onOpenAgents: () => void;
  readonly onSetup?: () => void;
}) {
  const [project] = useConnectProjectRoute();
  const accessToken = useLensAccessToken();
  const connection = useLensService(accessToken, {
    enabled,
    refetchInterval: 3000,
  });
  const { canMintTracingKey, canViewInvestigations, readOnly } =
    useOnboarding();
  const keys = useTracingKeys(accessToken, enabled && canViewInvestigations);
  const cache = useQueryClient();
  const [progress, setProgress] = useSessionStorage(
    "lens.agent-connection",
    emptyConnection,
    {
      initializeWithValue: false,
      deserializer: restoreConnection,
    },
  );
  const [created, setCreated] = useState<{
    value: string;
    record: TracingKeyRecord;
  } | null>(null);
  const [manageKeys, setManageKeys] = useState(false);
  const [setupMode, setSetupMode] = useState<
    "coding-agent" | "manual" | "own-agent"
  >("coding-agent");
  const manual = setupMode === "manual";
  const ownAgent = setupMode === "own-agent";
  const embedded = useLensHost().surface !== "standalone";
  const [chosenPath, setPath] = useState<SetupPath | null>(null);
  const path =
    chosenPath ??
    (embedded || servedByGateway() || connection.data?.gateway_connected
      ? "gateway"
      : "standalone");
  const gateway = path === "gateway";
  const [agent, setAgent] = useState<SetupAgent>("claude-code");
  const agentLabel = SETUP_AGENTS.find((option) => option.id === agent)?.label;
  const gatewayUrl = embedded
    ? (getRequestBaseUrl() || globalThis.location?.origin || "").replace(
        /\/$/,
        "",
      )
    : "";
  const hostedRoot = hostedApiRoot(globalThis.location?.pathname ?? "");
  const ownAgentGatewayUrl = hostedRoot?.endsWith("/lens")
    ? `${globalThis.location.origin}${hostedRoot.slice(0, -"/lens".length)}`
    : gatewayUrl;
  const [preparing, setPreparing] = useState(false);
  const selected = progress.keyId
    ? (keys.data?.find((key) => key.id === progress.keyId) ??
      (!keys.isSuccess && created?.record.id === progress.keyId
        ? created.record
        : undefined))
    : undefined;
  const tracingKey =
    created?.record.id === selected?.id ? created?.value : undefined;
  const traceUrl = connection.data?.url?.replace(/\/$/, "") ?? "";
  const ready = Boolean(
    connection.data?.connected &&
    connection.data.status.storage_ready &&
    traceUrl,
  );
  const auth = connectionAuthStatus(connection.error);
  const issue =
    auth === 401
      ? "Sign in again to connect your agent."
      : auth === 403
        ? "Ask your Lens administrator for access to this connection."
        : connection.error
          ? "Could not reach Lens. Retry the connection check."
          : !connection.data
            ? "Checking your Lens connection…"
            : !connection.data.connected
              ? "Lens is unavailable. Check your deployment, then retry."
              : !connection.data.status.storage_ready
                ? "Trace storage is not ready. Check your deployment, then retry."
                : gateway
                  ? null
                  : !traceUrl
                    ? "Set your public Lens address in deployment setup so your agent knows where to send traces."
                    : connection.data.status.credentials_ready === false
                      ? "Lens is syncing tracing credentials. This page will update when they are ready."
                      : null;
  const startWatching = () =>
    setProgress((current) => ({
      ...current,
      startedAt: current.startedAt ?? Date.now(),
    }));
  const restart = () => {
    setCreated(null);
    setProgress(emptyConnection);
  };
  const canCreate = canMintTracingKey && !readOnly;
  const usingExisting =
    !tracingKey && (progress.existing || Boolean(progress.keyId));
  const rememberKey = (
    value: string,
    _active: boolean,
    record: TracingKeyRecord,
  ) => {
    setCreated({ value, record });
    setProgress({ keyId: record.id, startedAt: null, existing: false });
    cache.setQueryData<TracingKeyRecord[]>(
      tracingKeysQuery(accessToken),
      (current) => [
        ...(current ?? []).filter((key) => key.id !== record.id),
        record,
      ],
    );
    void keys.refetch();
  };
  const prepareKey = async () => {
    setPreparing(true);
    try {
      const result = await createTracingKey(
        accessToken,
        project?.name ?? "Agent tracing",
      );
      rememberKey(result.key, result.active, result.record);
      return result.key;
    } finally {
      setPreparing(false);
    }
  };
  const environment = (key?: string) =>
    `export LITELLM_TRACING_KEY=${shellValue(key ?? "<your tracing key>")}\nexport OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${shellValue(`${traceUrl}/v1/traces`)}\nexport OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer $LITELLM_TRACING_KEY"\nexport OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"`;

  const keyChoices = (
    <>
      {!canCreate && (
        <p className="text-sm text-muted-foreground">
          Ask your Lens administrator for a tracing key, or use one already in
          your project.
        </p>
      )}
      {usingExisting && !tracingKey && (
        <div className="space-y-2 text-sm">
          {selected ? (
            <>
              <p className="font-medium">Using {selected.name}</p>
              <p className="text-muted-foreground">
                Lens cannot show this key again. The instructions use the copy
                saved in your project.
              </p>
            </>
          ) : (
            <p role="status" className="text-muted-foreground">
              The instructions will use the tracing key in your project’s
              environment.
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            {canViewInvestigations && (
              <Button
                variant="link"
                size="sm"
                className="h-auto px-0"
                onClick={() => setManageKeys(true)}
              >
                Choose another key
              </Button>
            )}
            {canCreate && (
              <Button
                variant="link"
                size="sm"
                className="h-auto px-0"
                onClick={restart}
              >
                Use a new key
              </Button>
            )}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t pt-4">
        {!usingExisting && !tracingKey && (
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0"
            disabled={preparing}
            onClick={() =>
              setProgress((current) => ({ ...current, existing: true }))
            }
          >
            Use an existing key
          </Button>
        )}
        {canViewInvestigations && (
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0"
            disabled={preparing}
            onClick={() => setManageKeys(true)}
          >
            Manage tracing keys
          </Button>
        )}
      </div>
    </>
  );

  return (
    <section aria-label="Connect an agent" className="w-full">
      <LensPageHeader
        page="home"
        title="Connect agent"
        description="Send a trace from your project and see what your agent is doing."
        actions={
          agents.list.agents.length > 0 && (
            <Button variant="outline" size="sm" onClick={onOpenAgents}>
              View agents <ArrowRight aria-hidden className="size-3.5" />
            </Button>
          )
        }
      />
      <div className="lens-page-body max-w-3xl space-y-6">
        {!enabled ? (
          <p className="text-sm text-muted-foreground">
            Turn off Demo data above to connect your own agent. The sample
            traces will remain available when you turn it back on.
          </p>
        ) : (
          <>
            {issue && (
              <div
                role="status"
                className="rounded-lg border bg-muted/30 p-4 text-sm"
              >
                <p>{issue}</p>
                {connection.data || connection.error ? (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {auth === 401 ? (
                      <Button
                        size="sm"
                        onClick={() => window.location.reload()}
                      >
                        Reload to sign in
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={connection.isFetching}
                        onClick={() => void connection.refetch()}
                      >
                        Retry connection
                      </Button>
                    )}
                    {onSetup && !auth && (
                      <Button size="sm" variant="outline" onClick={onSetup}>
                        Deployment setup
                      </Button>
                    )}
                  </div>
                ) : null}
              </div>
            )}
            <div
              role="radiogroup"
              aria-label="How your agent connects"
              className="grid gap-3 sm:grid-cols-2"
            >
              {PATHS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={path === option.id}
                  disabled={preparing}
                  onClick={() => setPath(option.id)}
                  className={`rounded-lg border p-4 text-left transition-colors ${
                    path === option.id
                      ? "border-primary bg-primary/5 ring-1 ring-primary"
                      : "bg-background hover:bg-muted/40"
                  }`}
                >
                  <span className="block text-sm font-semibold">
                    {option.label}
                  </span>
                  <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                    {option.detail}
                  </span>
                </button>
              ))}
            </div>
            <section
              className="lens-panel space-y-5 p-5 sm:p-6"
              aria-labelledby="home-connect-heading"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3
                  id="home-connect-heading"
                  className="text-base font-semibold"
                >
                  {gateway
                    ? "Connect through the LiteLLM gateway"
                    : "Connect to Lens standalone"}
                </h3>
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="link"
                    size="sm"
                    className="h-auto px-0 text-xs"
                    aria-expanded={manual}
                    disabled={preparing}
                    onClick={() =>
                      setSetupMode(
                        manual || ownAgent ? "coding-agent" : "manual",
                      )
                    }
                  >
                    {manual || ownAgent
                      ? "Use a coding agent"
                      : "Set up manually"}
                  </Button>
                  <Button
                    variant={ownAgent ? "default" : "outline"}
                    size="sm"
                    aria-pressed={ownAgent}
                    disabled={preparing}
                    onClick={() => setSetupMode("own-agent")}
                  >
                    Your own agent
                  </Button>
                </div>
              </div>
              {gateway ? (
                ownAgent ? (
                  <OwnAgentSetup path="gateway" baseUrl={ownAgentGatewayUrl} />
                ) : manual ? (
                  <div className="space-y-3">
                    <p className="text-sm leading-6 text-muted-foreground">
                      Point your agent’s telemetry at your LiteLLM gateway and
                      authenticate with the LiteLLM key it already uses for
                      model calls. The gateway forwards it to Lens, so you do
                      not need a Lens tracing key.
                    </p>
                    <div
                      role="radiogroup"
                      aria-label="Coding agent"
                      className="flex flex-wrap gap-2"
                    >
                      {SETUP_AGENTS.map((option) => (
                        <Button
                          key={option.id}
                          role="radio"
                          aria-checked={agent === option.id}
                          size="sm"
                          variant={agent === option.id ? "default" : "outline"}
                          onClick={() => setAgent(option.id)}
                        >
                          {option.label}
                        </Button>
                      ))}
                    </div>
                    <p className="text-sm leading-6 text-muted-foreground">
                      {MANUAL_TARGET[agent]}
                    </p>
                    <CodeBlock
                      code={
                        agent === "opencode"
                          ? opencodePluginSettings(
                              gatewayUrl || "<your LiteLLM gateway address>",
                              "<your LiteLLM key>",
                            )
                          : agentTelemetrySettings(
                              agent,
                              gatewayUrl || "<your LiteLLM gateway address>",
                              agent === "codex"
                                ? "LITELLM_API_KEY"
                                : "ANTHROPIC_AUTH_TOKEN",
                              "shell",
                            )
                      }
                      copyLabel={`Copy ${agentLabel} settings`}
                      wrap
                    />
                  </div>
                ) : (
                  <SetupAgentPrompt
                    goal="tracing"
                    path="gateway"
                    agent={agent}
                    onAgentChange={setAgent}
                    agentName={project?.name}
                    prominent
                  />
                )
              ) : manual || ownAgent ? (
                <div className="space-y-5" id="tracing-key">
                  <div className="space-y-3">
                    <h4 className="lens-section-label">1. Get a tracing key</h4>
                    <p className="text-sm leading-6 text-muted-foreground">
                      A tracing key lets your agent send telemetry to Lens. Keep
                      your existing model API key for model calls.
                    </p>
                    {ready && canCreate && !usingExisting && (
                      <TracingKey
                        accessToken={accessToken}
                        tracingKey={tracingKey ?? null}
                        name={project?.name ?? "Agent tracing"}
                        compact
                        primary
                        onCreated={rememberKey}
                      />
                    )}
                    {keyChoices}
                  </div>
                  <div className="space-y-3">
                    <h4 className="lens-section-label">
                      2. Configure your project
                    </h4>
                    {!ownAgent && (
                      <p className="text-sm leading-6 text-muted-foreground">
                        Add these variables where your project loads its
                        environment. Configure your framework’s OpenTelemetry
                        exporter and include
                        <code> gen_ai.agent.name</code> on its root agent span.
                      </p>
                    )}
                    {ready ? (
                      ownAgent ? (
                        <OwnAgentSetup
                          path="standalone"
                          baseUrl={traceUrl}
                          tracingKey={tracingKey}
                          onCopied={startWatching}
                        />
                      ) : (
                        <CodeBlock
                          code={environment(tracingKey)}
                          display={environment(
                            tracingKey ? maskSecret(tracingKey) : undefined,
                          )}
                          copyLabel="Copy project environment"
                          wrap
                          onCopied={startWatching}
                        />
                      )
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        Restore the Lens connection to get your tracing
                        endpoint.
                      </p>
                    )}
                    {!ownAgent && (
                      <p className="text-xs leading-5 text-muted-foreground">
                        For Moyai, use <code>LITELLM_TRACE_ENDPOINT</code> with
                        an HTTPS URL ending in <code>/v1/traces</code> and save
                        the key as <code>LITELLM_TRACE_API_KEY</code>. Its
                        tracing is built in.
                      </p>
                    )}
                  </div>
                </div>
              ) : (
                <SetupAgentPrompt
                  goal="tracing"
                  path="standalone"
                  agent={agent}
                  onAgentChange={setAgent}
                  connection={connection.error ? undefined : connection.data}
                  agentName={project?.name}
                  tracingKey={tracingKey}
                  prepareTracingKey={
                    ready && canCreate && !usingExisting && !tracingKey
                      ? prepareKey
                      : undefined
                  }
                  prominent
                  onCopied={startWatching}
                />
              )}
              {!gateway && !manual && !ownAgent && keyChoices}
              {!gateway && tracingKey && !manual && !ownAgent && (
                <details className="text-sm" id="tracing-key">
                  <summary className="w-fit cursor-pointer text-muted-foreground">
                    Your tracing key
                  </summary>
                  <div className="mt-3">
                    <CodeBlock
                      code={tracingKey}
                      display={maskSecret(tracingKey)}
                      copyLabel="Copy tracing key"
                    />
                    <p className="mt-2 text-xs leading-5 text-muted-foreground">
                      This key only sends telemetry and checks delivery. Keep
                      your model API key for model calls. Save it before
                      refreshing; Lens cannot show it again.
                    </p>
                  </div>
                </details>
              )}
            </section>
            <section
              className="lens-panel space-y-4 p-5 sm:p-6"
              aria-labelledby="home-trace-heading"
            >
              <h3 id="home-trace-heading" className="lens-section-label">
                See your trace
              </h3>
              {gateway ? (
                <div className="space-y-3">
                  <p className="text-sm font-medium">Run one task</p>
                  <p className="text-sm leading-6 text-muted-foreground">
                    Run a real task through your gateway, then open your agents
                    to see its trace.
                  </p>
                  <Button variant="outline" onClick={onOpenAgents}>
                    View agents <ArrowRight aria-hidden className="size-4" />
                  </Button>
                </div>
              ) : (
                <HomeConnectionStatus
                  keyRecord={selected}
                  startedAt={progress.startedAt}
                  enabled={enabled && ready && !issue}
                  onRestart={restart}
                  onSelectKey={
                    canViewInvestigations
                      ? () => setManageKeys(true)
                      : undefined
                  }
                />
              )}
            </section>
            {canViewInvestigations && (
              <TracingKeysDialog
                open={manageKeys}
                onOpenChange={setManageKeys}
                onSelect={(record) => {
                  setCreated((current) =>
                    current?.record.id === record.id ? current : null,
                  );
                  setProgress((current) => ({
                    keyId: record.id,
                    startedAt:
                      current.keyId === record.id ? current.startedAt : null,
                    existing: true,
                  }));
                }}
                onRevoked={(id) => {
                  if (id === progress.keyId) restart();
                }}
              />
            )}
          </>
        )}
      </div>
    </section>
  );
}
