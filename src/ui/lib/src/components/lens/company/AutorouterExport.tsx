"use client";
import { useMemo, useState } from "react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { ENTERPRISE_URL, isLicenseRefusal, type GatewayAutorouters } from "../../../host/gatewayAutorouters";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Input } from "../../ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import {
  autorouterModel, demoModels, difficultyText, difficultyTier, expectedSavings, families, routedRows, servedModel, tiers, type RouteRow,
} from "./autorouter";

const scopeName = (scope: string) =>
  scope === "all" ? "Organization" : scope === "self" ? "You" : scope.replace(/^team:/, "Team · ").replace(/^user:/, "User · ");
const slug = (scope: string) =>
  "lens-" + (scope === "all" ? "org" : scope.replace(/^(team|user):/, "")).toLowerCase().replace(/[^a-z0-9]+/g, "-");
// Custom options LiteLLM gateways accepted before the limit was raised, one of which is "other".
const LEGACY_WORK_OPTIONS = 7;
// LiteLLM's validation error for more options than the gateway accepts.
const TOO_MANY_OPTIONS = /tier_definitions must define between/;

export function AutorouterExport({ rows, scope, decisionModel, team, gateway, close }: {
  rows: RouteRow[];
  scope: string;
  decisionModel: string;
  /** The team the router can be added to: the team in view, or the only team of the user in view. */
  team?: string;
  /** Absent in the demo workspace, where nothing is sent to a gateway. */
  gateway?: GatewayAutorouters;
  close: () => void;
}) {
  const [family, setFamily] = useState("anthropic");
  const [name, setName] = useState(() => slug(scope));
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState(false);
  const [addToTeam, setAddToTeam] = useState(scope.startsWith("team:"));
  const catalog = useQuery({
    queryKey: ["gateway-autorouter-models"],
    queryFn: gateway ? ({ signal }) => gateway.models(signal) : skipToken,
    retry: false,
  });
  const served = gateway ? catalog.data : demoModels;
  const aliases = families[family].models;
  const familyModel = (average: number) => (served ? servedModel(aliases[difficultyTier(average)], served) : undefined);
  const chosen = (row: RouteRow) => overrides[row.work] ?? familyModel(row.average);
  const options = served ? [...new Set([...tiers.flatMap((tier) => servedModel(aliases[tier], served) ?? []), ...served.keys()])] : [];
  const owner = addToTeam ? team : undefined;
  const build = (limit?: number) => {
    const routed = routedRows(rows, limit);
    return autorouterModel({
      name: name.trim(),
      rows: routed,
      pick: (average, work) => (work && overrides[work]) || familyModel(average) || "",
      decisionModel,
      team: owner,
    });
  };
  // The gateway's verdict depends on who owns the router and how many options it has, not on the models picked.
  const verdict = useQuery({
    queryKey: ["gateway-autorouter-check", owner, rows.length, decisionModel],
    queryFn: gateway && served
      ? async ({ signal }) => {
          const refusal = await gateway.check(build(), signal);
          if (refusal?.reason !== "invalid" || !TOO_MANY_OPTIONS.test(refusal.message) || rows.length <= LEGACY_WORK_OPTIONS) return { refusal };
          return { refusal: await gateway.check(build(LEGACY_WORK_OPTIONS), signal), limit: LEGACY_WORK_OPTIONS };
        }
      : skipToken,
    retry: false,
  });
  const limit = verdict.data?.limit;
  const body = useMemo(() => build(limit), [name, rows, family, overrides, decisionModel, owner, limit, served]); // eslint-disable-line react-hooks/exhaustive-deps
  const create = useMutation({ mutationFn: async () => (gateway ? gateway.create(body) : body.model_name) });
  const created = create.isSuccess;
  // Work types without their own option run on the router's fallback model.
  const own = new Set(routedRows(rows, limit).map((row) => row.work));
  const routedModel = (row: RouteRow) => (own.has(row.work) ? chosen(row) : body.litellm_params.complexity_router_default_model);
  const savings = served ? expectedSavings(rows, routedModel, served) : null;
  const unrouted = rows.filter((row) => own.has(row.work) && !chosen(row));
  const license = verdict.data?.refusal?.reason === "license" || isLicenseRefusal(create.error);
  const problem = catalog.isError || verdict.isError
    ? "Could not reach LiteLLM to check this autorouter. Reload Lens to try again."
    : verdict.data?.refusal?.reason === "invalid"
      ? verdict.data.refusal.message
      : create.error && !license
        ? create.error.message
        : unrouted.length
          ? `This gateway does not serve ${families[family].label}'s model for ${unrouted.map((row) => row.work).join(", ")}. Pick a model for each, or choose another family.`
          : undefined;
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{created ? "Autorouter created" : "Export as Autorouter"}</DialogTitle>
          <DialogDescription>
            {created
              ? `${body.model_name} is now a model in LiteLLM${owner ? `, available to team ${owner}` : ""}. Requests sent to it are classified by work type and routed to the model below.`
              : "Each work type becomes an option for the decision model. Its average difficulty picks the model that serves it. The model is re-picked on each new user message, from the four models of one family."}
          </DialogDescription>
        </DialogHeader>
        {!created && (
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">Router name</span>
              <Input aria-label="Router name" value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">Model family</span>
              <Select value={family} onValueChange={(v) => { if (v) { setFamily(v); setOverrides({}); } }}>
                <SelectTrigger aria-label="Model family" className="w-full"><SelectValue>{families[family].label}</SelectValue></SelectTrigger>
                <SelectContent>
                  {Object.entries(families).map(([id, f]) => <SelectItem key={id} value={id}>{f.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </label>
            <div className="space-y-1 text-sm">
              <span className="text-muted-foreground">Based on</span>
              <p className="py-1.5 font-medium">{scopeName(scope)}</p>
            </div>
          </div>
        )}
        {!created && team && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={addToTeam} onCheckedChange={(checked) => setAddToTeam(checked === true)} />
            <span>Add this model to team {team}</span>
            <span className="text-muted-foreground">so its keys can call it right away</span>
          </label>
        )}
        {savings !== null && (
          <p className="text-sm">
            <strong>{savings < 0 ? `${Math.round(-savings * 100)}% more spend` : `${Math.round(savings * 100)}% expected savings`}</strong>
            <span className="text-muted-foreground"> for {scopeName(scope)}, had these sessions run on the models below.</span>
          </p>
        )}
        <div className="max-h-80 overflow-auto rounded-md border">
          <table className="org-table">
            <thead><tr><th>Work type</th><th>Sessions</th><th>Avg difficulty</th><th>Model</th></tr></thead>
            <tbody>
              {rows.map((row) => {
                const model = routedModel(row);
                return (
                  <tr key={row.work}>
                    <td className="font-medium">{row.work}</td>
                    <td>{row.sessions.toLocaleString()}</td>
                    <td>{difficultyText(row.average)}</td>
                    <td>
                      {created ? model : !own.has(row.work) ? `${model} (as other)` : (
                        <Select value={model ?? ""} onValueChange={(v) => v && setOverrides({ ...overrides, [row.work]: v })}>
                          <SelectTrigger aria-label={`Model for ${row.work}`} size="sm"><SelectValue>{model ?? "Pick a model"}</SelectValue></SelectTrigger>
                          <SelectContent>
                            {options.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {limit !== undefined && !created && (
          <p className="text-sm text-muted-foreground">
            This gateway allows {limit + 1} options per autorouter, so the {limit} most used work types get their own option and the rest route as other. Upgrade LiteLLM to export all {rows.length}.
          </p>
        )}
        {license && !created && (
          <p role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            This gateway already has the one autorouter with custom options that LiteLLM allows without Enterprise. Remove that autorouter, or{" "}
            <a className="font-medium underline" href={ENTERPRISE_URL} target="_blank" rel="noreferrer">get LiteLLM Enterprise</a>{" "}
            to create one per team.
          </p>
        )}
        {problem && !created && <p role="alert" className="text-sm text-destructive">{problem}</p>}
        {preview && <pre className="max-h-56 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(body, null, 2)}</pre>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="link" size="sm" className="px-0" onClick={() => setPreview(!preview)}>
            {preview ? "Hide LiteLLM config" : "View LiteLLM config"}
          </Button>
          {created ? <Button onClick={close}>Done</Button> : (
            <Button
              disabled={!name.trim() || !rows.length || !!unrouted.length || create.isPending || (!!gateway && (!verdict.data || !!verdict.data.refusal))}
              onClick={() => create.mutate()}
            >
              {create.isPending ? "Creating…" : "Create autorouter"}
            </Button>
          )}
        </div>
        {created && !gateway && <p className="text-xs text-muted-foreground">Demo workspace: nothing was sent to a gateway.</p>}
      </DialogContent>
    </Dialog>
  );
}
