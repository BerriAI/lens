"use client";
import { useMemo, useState } from "react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { autorouterModel, difficultyText, difficultyTier, expectedSavings, families, tiers, type RouteRow } from "./autorouter";

const scopeName = (scope: string) =>
  scope === "all" ? "Organization" : scope === "self" ? "You" : scope.replace(/^team:/, "Team · ").replace(/^user:/, "User · ");
const slug = (scope: string) =>
  "lens-" + (scope === "all" ? "org" : scope.replace(/^(team|user):/, "")).toLowerCase().replace(/[^a-z0-9]+/g, "-");

export function AutorouterExport({ rows, scope, decisionModel, close }: {
  rows: RouteRow[];
  scope: string;
  decisionModel: string;
  close: () => void;
}) {
  const [family, setFamily] = useState("anthropic");
  const [name, setName] = useState(() => slug(scope));
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState(false);
  const [created, setCreated] = useState(false);
  const models = families[family].models;
  const options = [...new Set(tiers.map((tier) => models[tier]))];
  const savings = expectedSavings(rows, (row) => overrides[row.work] ?? models[difficultyTier(row.average)]);
  const body = useMemo(
    () => autorouterModel(name, rows, family, overrides, decisionModel, scope),
    [name, rows, family, overrides, decisionModel, scope],
  );
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{created ? "Autorouter created" : "Export as Autorouter"}</DialogTitle>
          <DialogDescription>
            {created
              ? `${name} is now a model in LiteLLM. Requests sent to it are classified by work type and routed to the model below.`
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
              <span className="text-muted-foreground">Applies to</span>
              <p className="py-1.5 font-medium">{scopeName(scope)}</p>
            </div>
          </div>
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
                const model = overrides[row.work] ?? models[difficultyTier(row.average)];
                return (
                  <tr key={row.work}>
                    <td className="font-medium">{row.work}</td>
                    <td>{row.sessions.toLocaleString()}</td>
                    <td>{difficultyText(row.average)}</td>
                    <td>
                      {created ? model : (
                        <Select value={model} onValueChange={(v) => v && setOverrides({ ...overrides, [row.work]: v })}>
                          <SelectTrigger aria-label={`Model for ${row.work}`} size="sm"><SelectValue>{model}</SelectValue></SelectTrigger>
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
        {preview && <pre className="max-h-56 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(body, null, 2)}</pre>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="link" size="sm" className="px-0" onClick={() => setPreview(!preview)}>
            {preview ? "Hide LiteLLM config" : "View LiteLLM config"}
          </Button>
          {created ? <Button onClick={close}>Done</Button> : (
            <Button disabled={!name.trim() || !rows.length} onClick={() => setCreated(true)}>Create autorouter</Button>
          )}
        </div>
        {created && <p className="text-xs text-muted-foreground">Demo workspace: nothing was sent to a gateway.</p>}
      </DialogContent>
    </Dialog>
  );
}
