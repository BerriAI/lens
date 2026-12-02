"use client";

import { useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, Workflow } from "lucide-react";
import { Layer, Rectangle, ResponsiveContainer, Sankey, Tooltip } from "recharts";
import { SearchSelect } from "../../shared/SearchSelect";
import type { TimeWindow } from "../../shared/timeRange/timeRange";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { useProfilesApi } from "../data/LensServices";
import type { WorkType } from "./api";
import { settingsKey, taxonomyKey } from "./CategoryLifecycle";
import { CategoryEditor } from "./CategoryEditor";
import { formatCount, profileColors } from "./profilesData";
import type { ProfilesFlow, TaxonomyView } from "./schemas";
import {
  classifierChoice,
  cleanWorkTypes,
  DEFAULT_WORK_TYPES,
  flowGraph,
  flowHighlight,
  flowRows,
  formatShare,
  formatTokens,
  MAX_HISTORY_MS,
  workTypesError,
  type FlowHover,
  type FlowNode,
} from "./tokenFlowData";

const OUTCOME_COLORS: Record<string, string> = { completed: "var(--primary)", errored: "var(--destructive)" };

function nodeColor(node: FlowNode, colors: ReadonlyMap<string, string>) {
  if (node.kind === "profile") return colors.get(node.id) ?? "var(--muted-foreground)";
  if (node.kind === "outcome") return OUTCOME_COLORS[node.id];
  return "var(--muted-foreground)";
}

interface LinkProps {
  sourceX: number;
  sourceY: number;
  sourceControlX: number;
  targetX: number;
  targetY: number;
  targetControlX: number;
  linkWidth: number;
  index: number;
}

interface NodeProps {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  payload: FlowNode;
}

function FlowChart({ flow, colors }: { flow: ProfilesFlow; colors: ReadonlyMap<string, string> }) {
  const graph = useMemo(() => flowGraph(flow), [flow]);
  const stages = new Set(graph.nodes.map((node) => node.kind)).size;
  const height = Math.max(280, Math.max(...["profile", "model", "outcome"].map((kind) => graph.nodes.filter((node) => node.kind === kind).length)) * 44);
  const [hover, setHover] = useState<FlowHover | null>(null);
  const lit = useMemo(() => (hover ? flowHighlight(flow, graph, hover) : null), [flow, graph, hover]);
  const renderLink = ({ sourceX, sourceY, sourceControlX, targetX, targetY, targetControlX, linkWidth, index }: LinkProps) => (
    <path
      d={`M${sourceX},${sourceY} C${sourceControlX},${sourceY} ${targetControlX},${targetY} ${targetX},${targetY}`}
      fill="none"
      stroke={lit?.links.has(index) ? "var(--primary)" : "var(--muted-foreground)"}
      strokeWidth={linkWidth}
      strokeOpacity={lit ? (lit.links.has(index) ? 0.45 : 0.08) : 0.22}
    />
  );
  const renderNode = ({ x, y, width, height: nodeHeight, payload, index }: NodeProps) => {
    const last = payload.kind === "profile";
    return (
      <Layer opacity={lit && !lit.nodes.has(index) ? 0.35 : 1}>
        <Rectangle x={x} y={y} width={width} height={nodeHeight} fill={nodeColor(payload, colors)} radius={2} />
        <text
          x={last ? x - 8 : x + width + 8}
          y={y + nodeHeight / 2}
          textAnchor={last ? "end" : "start"}
          dominantBaseline="middle"
          className="fill-foreground text-xs"
        >
          {payload.name}
          <tspan className="fill-muted-foreground"> {formatShare(graph.total ? payload.tokens / graph.total : 0)}</tspan>
        </text>
      </Layer>
    );
  };
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[640px]">
        <div className="grid text-xs text-muted-foreground" style={{ gridTemplateColumns: `repeat(${stages}, 1fr)` }}>
          <span>Outcome</span>
          <span className="text-center">Model</span>
          <span className="text-right">Work type</span>
        </div>
        <div style={{ height }} role="img" aria-label="Token flow from outcome to model to work type">
          <ResponsiveContainer width="100%" height="100%">
            <Sankey
              data={graph}
              nodePadding={14}
              nodeWidth={10}
              iterations={0}
              margin={{ top: 8, right: 4, bottom: 8, left: 4 }}
              link={renderLink as never}
              onMouseEnter={(item: { index: number }, type: "node" | "link") => setHover({ type, index: item.index })}
              onMouseLeave={() => setHover(null)}
              // recharts passes its own node geometry; the payload is one of our FlowNode entries
              node={renderNode as never}
            >
              <Tooltip
                formatter={(value) => [`${formatTokens(Number(value))} tokens`, ""]}
                separator=""
                contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 6, fontSize: 12 }}
              />
            </Sankey>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}

function FlowTable({ flow, colors }: { flow: ProfilesFlow; colors: ReadonlyMap<string, string> }) {
  const rows = flowRows(flow);
  return (
    <table aria-label="Tokens by work type" className="w-full text-sm">
      <caption className="sr-only">Tokens by work type</caption>
      <thead className="text-left text-xs text-muted-foreground">
        <tr>
          <th scope="col" className="py-1.5 font-normal">Work type</th>
          <th scope="col" className="py-1.5 text-right font-normal">Share</th>
          <th scope="col" className="py-1.5 text-right font-normal">Input tokens</th>
          <th scope="col" className="py-1.5 text-right font-normal">Output tokens</th>
          <th scope="col" className="py-1.5 text-right font-normal">Requests</th>
          <th scope="col" className="py-1.5 text-right font-normal">Errored share</th>
        </tr>
      </thead>
      <tbody className="tabular-nums">
        {rows.map((row) => {
          const total = row.inputTokens + row.outputTokens;
          return (
            <tr key={row.profileId} className="border-t">
              <th scope="row" className="py-1.5 text-left font-normal">
                <span className="mr-2 inline-block size-2 rounded-full" style={{ background: colors.get(row.profileId) }} aria-hidden="true" />
                {row.name}
              </th>
              <td className="py-1.5 text-right">{formatShare(row.share)}</td>
              <td className="py-1.5 text-right">{formatTokens(row.inputTokens)}</td>
              <td className="py-1.5 text-right">{formatTokens(row.outputTokens)}</td>
              <td className="py-1.5 text-right">{formatCount(row.requests)}</td>
              <td className="py-1.5 text-right">{formatShare(total ? row.erroredTokens / total : 0)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function EnableWorkTypes({ agent, window }: { agent: string; window: TimeWindow }) {
  const api = useProfilesApi();
  const client = useQueryClient();
  const id = useId();
  const settings = useQuery({
    queryKey: settingsKey(api.scope, agent),
    queryFn: ({ signal }) => api.settings(agent, signal),
  });
  const [customizing, setCustomizing] = useState(false);
  const [workTypes, setWorkTypes] = useState<WorkType[]>(() => DEFAULT_WORK_TYPES.map((item) => ({ ...item })));
  const [chosen, setChosen] = useState<string | null>(null);
  const view = settings.data;
  const classifier = chosen ?? (view ? classifierChoice(view.options.classification, view.defaults.classification) : "");
  const enable = useMutation({
    mutationFn: (items: readonly WorkType[]) => {
      if (!view) throw new Error("Settings are still loading");
      return api.startWorkTypes({
        agent,
        revision: view.settings.revision,
        classification: classifier,
        start_ms: Math.trunc(Math.max(window.startMs, Date.now() - MAX_HISTORY_MS)),
        work_types: cleanWorkTypes(items),
      });
    },
    onSuccess: async (saved) => {
      client.setQueryData(taxonomyKey(api.scope, agent), saved);
      await client.invalidateQueries({ predicate: (query) => String(query.queryKey[1]).startsWith("profile") });
    },
    onError: () => client.invalidateQueries({ queryKey: settingsKey(api.scope, agent) }),
  });
  const invalid = workTypesError(workTypes);
  const blocked = !view?.can_write || !classifier || enable.isPending;
  const update = (index: number, patch: Partial<WorkType>) =>
    setWorkTypes(workTypes.map((item, position) => (position === index ? { ...item, ...patch } : item)));
  return (
    <section aria-label="Enable token flow" className="flex flex-col gap-4 rounded-md border border-dashed p-4">
      <div className="flex items-start gap-3">
        <Workflow className="mt-0.5 size-5 text-muted-foreground" aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <h4 className="text-sm font-medium">See where {agent}&apos;s tokens go</h4>
          <p className="text-sm text-muted-foreground">
            Lens sorts each run into a work type, then shows how many tokens each work type sent to each model and whether those requests
            completed. Classification reads a short preview of each run through your gateway and incurs model costs.
          </p>
        </div>
      </div>
      {!customizing && (
        <ul aria-label="Default work types" className="flex flex-wrap gap-1.5">
          {DEFAULT_WORK_TYPES.map((item) => (
            <li key={item.name} title={item.description} className="rounded-full border px-2.5 py-0.5 text-xs">
              {item.name}
            </li>
          ))}
        </ul>
      )}
      {customizing && (
        <form
          aria-label="Customize work types"
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            enable.mutate(workTypes);
          }}
        >
          <ol className="flex flex-col gap-2">
            {workTypes.map((item, index) => (
              <li key={index} className="grid grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] items-center gap-2">
                <Input
                  aria-label={`Work type ${index + 1} name`}
                  value={item.name}
                  maxLength={80}
                  placeholder="Name"
                  onChange={(event) => update(index, { name: event.target.value })}
                />
                <Input
                  aria-label={`Work type ${index + 1} description`}
                  value={item.description}
                  maxLength={600}
                  placeholder="What kind of work belongs here"
                  onChange={(event) => update(index, { description: event.target.value })}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove work type ${index + 1}`}
                  onClick={() => setWorkTypes(workTypes.filter((_, position) => position !== index))}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ol>
          <div>
            <Button type="button" variant="ghost" size="sm" onClick={() => setWorkTypes([...workTypes, { name: "", description: "" }])}>
              <Plus className="size-3.5" aria-hidden="true" /> Add work type
            </Button>
          </div>
          <div className="flex max-w-sm flex-col gap-1.5">
            <label htmlFor={`${id}-classifier`} className="text-sm font-medium">
              Classification model
            </label>
            <SearchSelect
              inputId={`${id}-classifier`}
              aria-label="Classification model"
              options={(view?.options.classification ?? []).map((value) => ({ value, label: value }))}
              value={classifier || null}
              onValueChange={(value) => setChosen(value ?? "")}
              placeholder="Choose a model"
              disabled={!view?.can_write || enable.isPending}
              emptyText="No classification model is available on the gateway"
            />
          </div>
          {invalid && (
            <p role="status" className="text-xs text-muted-foreground">
              {invalid}
            </p>
          )}
          <div className="flex items-center gap-2">
            <Button type="submit" disabled={blocked || !!invalid}>
              {enable.isPending ? "Enabling…" : "Enable token flow"}
            </Button>
            <Button type="button" variant="ghost" disabled={enable.isPending} onClick={() => setCustomizing(false)}>
              Back to defaults
            </Button>
          </div>
        </form>
      )}
      {!customizing && (
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={blocked} onClick={() => enable.mutate(DEFAULT_WORK_TYPES)}>
            {enable.isPending ? "Enabling…" : "Enable with defaults"}
          </Button>
          <Button variant="outline" disabled={!view?.can_write || enable.isPending} onClick={() => setCustomizing(true)}>
            Customize
          </Button>
          {classifier && <span className="text-xs text-muted-foreground">Classifies with {classifier}</span>}
        </div>
      )}
      {view && !view.can_write && (
        <p role="status" className="text-sm">
          A Lens administrator can enable token flow for this agent.
        </p>
      )}
      {view?.can_write && !classifier && (
        <p role="status" className="text-sm">
          No classification model is available on the gateway. Add a chat model to the gateway, then enable token flow.
        </p>
      )}
      {settings.error && (
        <p role="alert" className="text-sm text-destructive">
          Could not load classification settings. {settings.error.message}
        </p>
      )}
      {enable.error && (
        <p role="alert" className="text-sm text-destructive">
          {enable.error.message}
        </p>
      )}
    </section>
  );
}

export function TokenFlow({
  agent,
  window,
  signalId,
  taxonomy,
}: {
  agent: string;
  window: TimeWindow;
  signalId: string | null;
  /** The agent's saved categories; undefined while they load. */
  taxonomy: TaxonomyView | undefined;
}) {
  const api = useProfilesApi();
  const [editing, setEditing] = useState(false);
  const active = taxonomy?.active;
  const enabled = taxonomy ? !!active || !!taxonomy.taxonomy : undefined;
  const flow = useQuery({
    queryKey: ["lens", "profile-flow", api.scope, window, agent, signalId],
    queryFn: ({ signal }) => api.flow(window, agent, signal, signalId),
    staleTime: 5000,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[4] === agent && previousQuery?.queryKey[5] === signalId ? previous : undefined,
  });
  const shown = flow.data;
  const colors = useMemo(() => profileColors(shown?.profiles ?? []), [shown]);
  const total = shown?.paths.reduce((sum, path) => sum + path.input_tokens + path.output_tokens, 0) ?? 0;
  return (
    <div className="flex flex-col gap-4">
      {enabled === false && <EnableWorkTypes agent={agent} window={window} />}
      {flow.isPending && <p className="text-xs text-muted-foreground">Loading token flow…</p>}
      {flow.error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
          <p>Could not load token flow. {flow.error.message}</p>
          <Button size="sm" variant="outline" onClick={() => void flow.refetch()}>
            Try again
          </Button>
        </div>
      )}
      {shown && total === 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          No tokens were recorded for {agent}&apos;s model requests in this time range.
        </p>
      )}
      {shown && total > 0 && (
        <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-lg font-semibold tabular-nums">{formatTokens(total)} tokens</p>
              <p className="text-xs text-muted-foreground">
                Input plus output tokens of requests by {agent}, grouped by work type, model and whether the request errored
              </p>
            </div>
            {active && (
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                Customize work types
              </Button>
            )}
          </div>
          {enabled === false && (
            <p role="status" className="text-xs text-muted-foreground">
              Work types are not enabled yet, so runs without a recorded category show as unclassified.
            </p>
          )}
          {shown.pending_runs > 0 && (
            <p role="status" className="text-xs text-muted-foreground">
              {formatCount(shown.pending_runs)} runs are still being classified. Their tokens move to a work type as they finish.
            </p>
          )}
          {(shown.coverage.truncated || shown.coverage.runs_resolved < shown.coverage.runs_listed) && (
            <p role="status" className="text-xs text-muted-foreground">
              Partial figures covering {formatCount(shown.coverage.runs_resolved)} of
              {shown.coverage.truncated ? " at least " : " "}
              {formatCount(shown.coverage.runs_listed)} runs. Narrow the time range for complete figures.
            </p>
          )}
          <FlowChart flow={shown} colors={colors} />
          <FlowTable flow={shown} colors={colors} />
        </>
      )}
      {active && taxonomy && (
        <CategoryEditor agent={agent} active={active} canWrite={taxonomy.can_write} open={editing} onOpenChange={setEditing} />
      )}
    </div>
  );
}
