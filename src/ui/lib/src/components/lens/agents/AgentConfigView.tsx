"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { LensPageHeader } from "../ui/LensPageHeader";
import { diffConfig, formatConfig, labels, readConfig, type Config, type Label, type Proposal } from "./agentConfig";
import { agentConfigApi } from "./agentConfigApi";

type ViewProps = { agent: string; accessToken: string; readOnly: boolean };
type Draft = { model: string; params: string; prompts: string };
const initial: Draft = {
  model: "",
  params: "{}",
  prompts: formatConfig({ system: { template: "", variables: {} } }),
};
const toDraft = ({ model, params, prompts }: Config): Draft => ({
  model,
  params: formatConfig(Object.fromEntries(Object.entries(params).filter(([, value]) => value != null))),
  prompts: formatConfig(prompts),
});
const parseDraft = (draft: Draft) => readConfig(draft.model, draft.params, draft.prompts);
const selectClass = "h-8 rounded-md border bg-background px-2 text-sm";
const labelClass = "flex min-w-0 flex-col gap-1 text-sm font-medium";

export function AgentConfigDiff({ before, after }: { before: Config; after: Config }) {
  const changes = diffConfig(before, after);
  return changes.length ? (
    <div className="grid gap-2" aria-label="Configuration diff">
      {changes.map(({ field, before, after }) => (
        <div key={field} className="lens-panel min-w-0 space-y-1 p-2">
          <h4 className="break-all font-mono text-xs">{field}</h4>
          {before !== undefined && <pre className="whitespace-pre-wrap break-words rounded bg-red-500/10 p-2 text-xs">− {before}</pre>}
          {after !== undefined && <pre className="whitespace-pre-wrap break-words rounded bg-emerald-500/10 p-2 text-xs">+ {after}</pre>}
        </div>
      ))}
    </div>
  ) : <p className="text-sm text-muted-foreground">No changes.</p>;
}

export function AgentConfigView(props: ViewProps) {
  const [teamInput, setTeamInput] = useState("");
  const [team, setTeam] = useState("");
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto" aria-label={`${props.agent} configuration`}>
      <LensPageHeader
        title={`${props.agent} · Config`}
        description="Iterate on your agent’s model, parameters, and prompts. Save an immutable version, then promote it when ready."
        actions={
          <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); setTeam(teamInput.trim()); }}>
            <label className={labelClass}>Team ID
              <Input value={teamInput} onChange={(event) => setTeamInput(event.target.value)} placeholder="Default namespace" />
            </label>
            <Button size="sm" variant="outline" type="submit">Load team</Button>
          </form>
        }
      />
      <ConfigWorkbench key={team} {...props} team={team} />
    </section>
  );
}

function ConfigWorkbench({ agent, accessToken, readOnly, team }: ViewProps & { team: string }) {
  const api = agentConfigApi(agent, team, accessToken);
  const key = ["agent-config", agent, team, accessToken];
  const history = useQuery({ queryKey: key, queryFn: api.history });
  const versions = history.data?.versions ?? [];
  const newest = versions.at(-1)?.version;
  const latest = useQuery({ queryKey: [...key, newest], queryFn: () => api.revision(newest!), enabled: newest !== undefined });
  const [edited, setEdited] = useState<Draft>();
  const draft = edited ?? (latest.data ? toDraft(latest.data.config) : initial);
  const [message, setMessage] = useState("");
  const [selection, setSelection] = useState<number>();
  const [label, setLabel] = useState<Label>("production");
  const [from, setFrom] = useState<number>();
  const [to, setTo] = useState<number>();
  const [diff, setDiff] = useState<{ before: Config; after: Config }>();
  const [aiOpen, setAiOpen] = useState(false);
  const [aiModel, setAiModel] = useState("");
  const [instruction, setInstruction] = useState("");
  const [proposal, setProposal] = useState<{ base: Config; result: Proposal }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const models = useQuery({ queryKey: ["agent-config-models", accessToken], queryFn: api.models, enabled: aiOpen && !readOnly });
  const version = selection ?? newest;
  const activeLabel = history.data?.labels[label];
  const promoting = version !== undefined && version !== activeLabel;
  const next = newest === undefined ? 1 : newest + 1;
  const loading = history.isPending || latest.isFetching;

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function setField(field: keyof Draft, value: string) {
    setEdited({ ...draft, [field]: value });
  }

  const versionOptions = versions.map(({ version }) => <option key={version} value={version}>v{version}</option>);
  return (
    <div className="lens-page-body grid gap-4">
      {loading && <p role="status">Loading configuration…</p>}
      {(error || history.error || latest.error || models.error) && (
        <p role="alert" className="whitespace-pre-wrap text-sm text-destructive">
          {error || history.error?.message || latest.error?.message || models.error?.message}
        </p>
      )}
      {status && <p role="status" className="text-sm">{status}</p>}
      <div className="lens-panel grid min-w-0 gap-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Configuration editor</h3>
          {!readOnly && <div className="flex flex-wrap gap-2">
            {newest === undefined && (
              <Button size="sm" variant="outline" disabled={busy || loading || history.isError} onClick={() => void run(async () => {
                const detected = await api.detect();
                setEdited(toDraft(detected.config));
                setMessage("Import system prompt from trace");
                setStatus(`System prompt imported from trace ${detected.trace_id}. Save to create v1.`);
              })}>Import detected system prompt</Button>
            )}
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setAiOpen(!aiOpen)}>Improve with AI</Button>
          </div>}
        </div>
        <label className={labelClass}>Model
          <Input value={draft.model} onChange={(event) => setField("model", event.target.value)} readOnly={readOnly || busy} />
        </label>
        <div className="grid gap-3 lg:grid-cols-2">
          <label className={labelClass}>Parameters (JSON)
            <Textarea className="min-h-40 font-mono text-xs" value={draft.params} onChange={(event) => setField("params", event.target.value)} readOnly={readOnly || busy} spellCheck={false} />
            <span className="text-xs font-normal text-muted-foreground">temperature, max_tokens, top_p, tools</span>
          </label>
          <label className={labelClass}>Named prompts (JSON)
            <Textarea className="min-h-40 font-mono text-xs" value={draft.prompts} onChange={(event) => setField("prompts", event.target.value)} readOnly={readOnly || busy} spellCheck={false} />
            <span className="text-xs font-normal text-muted-foreground">Use {"{{name}}"} in templates. Declare variables as str, int, float, bool, or enum. Add output_schema for structured responses.</span>
          </label>
        </div>
        {!readOnly && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const saved = await api.save({ config: parseDraft(draft), message });
            setEdited(undefined);
            setMessage("");
            setSelection(saved.version);
            await history.refetch();
            setStatus(`Saved v${saved.version}. Labels are unchanged.`);
          });
        }}>
          <label className={`${labelClass} flex-1`}>Version message
            <Input value={message} onChange={(event) => setMessage(event.target.value)} required maxLength={1024} />
          </label>
          <Button type="submit" size="sm" disabled={busy || loading || history.isError}>Save as v{next}</Button>
        </form>}
      </div>
      {aiOpen && !readOnly && <form className="lens-panel grid gap-2 p-4" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          const base = parseDraft(draft);
          setProposal({ base, result: await api.improve({ config: base, model: aiModel, instruction }) });
        });
      }}>
        <h3 className="text-sm font-semibold">Improve with AI</h3>
        <label className={labelClass}>Gateway model
          <select className={selectClass} value={aiModel} onChange={(event) => setAiModel(event.target.value)} required>
            <option value="">Choose a gateway model</option>
            {models.data?.map(({ model_group }) => <option key={model_group}>{model_group}</option>)}
          </select>
        </label>
        <label className={labelClass}>Instruction
          <Textarea value={instruction} onChange={(event) => setInstruction(event.target.value)} required maxLength={4096} />
        </label>
        <Button size="sm" className="justify-self-start" disabled={busy || models.isPending} type="submit">Generate proposal</Button>
        {proposal && <>
          <h4 className="text-sm font-semibold">Proposed changes</h4>
          <p className="text-sm">{proposal.result.rationale}</p>
          <AgentConfigDiff before={proposal.base} after={proposal.result.config} />
          <div className="flex gap-2">
            <Button size="sm" type="button" disabled={busy} onClick={() => {
              setEdited(toDraft(proposal.result.config));
              setProposal(undefined);
              setAiOpen(false);
              setStatus("Proposal applied to the editor. Save a version to keep it.");
            }}>Accept into editor</Button>
            <Button variant="outline" size="sm" type="button" onClick={() => setProposal(undefined)}>Discard</Button>
          </div>
        </>}
      </form>}
      <div className="lens-panel grid min-w-0 gap-3 p-4">
        <h3 className="text-sm font-semibold">Version history</h3>
        <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
          {labels.map((label) => <span key={label}>{label}: {history.data?.labels[label] ? `v${history.data.labels[label]}` : "Not set"}</span>)}
        </div>
        {versions.length === 0 ? <p className="text-sm text-muted-foreground">No versions yet.</p> : <>
          <ol className="max-h-48 space-y-2 overflow-auto text-sm">
            {[...versions].reverse().map((entry) => <li key={entry.version} className="flex flex-wrap gap-x-3">
              <span className="font-mono">v{entry.version}</span>
              <span>{entry.message}</span>
              <span className="text-muted-foreground">{entry.author} · {new Date(entry.created_at).toLocaleString()}</span>
            </li>)}
          </ol>
          {!readOnly && <div className="flex flex-wrap items-end gap-2">
            <label className={labelClass}>Version to publish
              <select className={selectClass} value={version} onChange={(event) => setSelection(Number(event.target.value))}>{versionOptions}</select>
            </label>
            <label className={labelClass}>Environment
              <select className={selectClass} value={label} onChange={(event) => {
                const selected = labels.find((label) => label === event.target.value);
                if (selected) setLabel(selected);
              }}>{labels.map((label) => <option key={label}>{label}</option>)}</select>
            </label>
            <Button size="sm" disabled={busy || !promoting} onClick={() => void run(async () => {
              if (version === undefined) return;
              await api.promote({ label, version });
              await history.refetch();
              setStatus(`${label} now resolves to v${version}.`);
            })}>{activeLabel && version && version < activeLabel ? "Roll back" : "Promote"}</Button>
          </div>}
          <div className="flex flex-wrap items-end gap-2">
            <label className={labelClass}>Compare from
              <select className={selectClass} value={from ?? versions[0]?.version} onChange={(event) => setFrom(Number(event.target.value))}>{versionOptions}</select>
            </label>
            <label className={labelClass}>Compare to
              <select className={selectClass} value={to ?? newest} onChange={(event) => setTo(Number(event.target.value))}>{versionOptions}</select>
            </label>
            <Button variant="outline" size="sm" disabled={busy || versions.length < 2} onClick={() => void run(async () => {
              if (newest === undefined) return;
              const [before, after] = await Promise.all([api.revision(from ?? versions[0].version), api.revision(to ?? newest)]);
              setDiff({ before: before.config, after: after.config });
            })}>Compare versions</Button>
          </div>
          {diff && <AgentConfigDiff {...diff} />}
        </>}
      </div>
    </div>
  );
}
