"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { LensPageHeader } from "../ui/LensPageHeader";
import { agentConfigLabel, diffConfig, labels, type Config, type Label, type Proposal } from "./agentConfig";
import { agentConfigApi } from "./agentConfigApi";
import { AgentConfigFields, ModelOptions, actionClass, controlClass, labelClass, selectClass } from "./AgentConfigFields";
import { initialDraft, parseDraft, toDraft, type Draft } from "./agentConfigDraft";

type ViewProps = { agent: string; accessToken: string; readOnly: boolean };

export function AgentConfigDiff({ before, after }: { before: Config; after: Config }) {
  const changes = diffConfig(before, after);
  return changes.length ? (
    <div className="grid gap-2" aria-label="Configuration diff">
      <div className="grid grid-cols-2 gap-2 px-2 text-xs font-medium text-muted-foreground"><span>Before</span><span>After</span></div>
      {changes.map(({ field, before, after }) => (
        <div key={field} className="min-w-0 space-y-1 border-t p-2">
          <h4 className="break-all font-mono text-xs">{field}</h4>
          <div className="grid grid-cols-2 gap-2">
            <pre className="min-w-0 whitespace-pre-wrap break-words rounded bg-destructive/10 p-2 text-xs">{before === undefined ? "Not set" : `− ${before}`}</pre>
            <pre className="min-w-0 whitespace-pre-wrap break-words rounded bg-primary/10 p-2 text-xs">{after === undefined ? "Not set" : `+ ${after}`}</pre>
          </div>
        </div>
      ))}
    </div>
  ) : <p className="text-sm text-muted-foreground">No changes.</p>;
}

export function AgentConfigView(props: ViewProps) {
  const [selectedTeam, setSelectedTeam] = useState<string>();
  const teams = useQuery({ queryKey: ["agent-config-teams", props.agent, props.accessToken], queryFn: agentConfigApi(props.agent, "", props.accessToken).teams });
  const choices = teams.data ?? [];
  const team = selectedTeam !== undefined && choices.includes(selectedTeam) ? selectedTeam : choices[0];
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overflow-x-hidden" aria-label={`${props.agent} configuration`}>
      <LensPageHeader
        title={`${agentConfigLabel} for ${props.agent}`}
        description="Iterate on your agent’s model, parameters, and prompts. Save an immutable version, then promote it when ready."
        actions={choices.length > 1 ? <label className={labelClass}>Team
          <select className={selectClass} value={team} onChange={(event) => setSelectedTeam(event.target.value)}>
            {choices.map((choice) => <option key={choice} value={choice}>{choice || "No team"}</option>)}
          </select>
        </label> : team ? <span className="rounded-full border px-2.5 py-1 text-xs text-muted-foreground">{team}</span> : undefined}
      />
      {teams.isPending && <p role="status" className="lens-page-body text-sm text-muted-foreground">Finding agent team…</p>}
      {teams.error && <p role="alert" className="lens-page-body text-sm text-destructive">{teams.error.message}</p>}
      {team !== undefined && <ConfigWorkbench key={team} {...props} team={team} />}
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
  const draft = edited ?? (latest.data ? toDraft(latest.data.config) : initialDraft);
  const [message, setMessage] = useState("");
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
  const models = useQuery({ queryKey: ["agent-config-models", accessToken], queryFn: api.models, enabled: !readOnly });
  const modelNames = [...new Set(models.data?.map(({ model_group }) => model_group))];
  const activeLabel = history.data?.labels[label];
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

  const versionOptions = versions.map(({ version }) => <option key={version} value={version}>v{version}</option>);
  return (
    <div className="lens-page-body mx-auto grid w-full max-w-7xl gap-4">
      {loading && <p role="status">Loading configuration…</p>}
      {(error || history.error || latest.error || models.error) && (
        <p role="alert" className="whitespace-pre-wrap text-sm text-destructive">
          {error || history.error?.message || latest.error?.message || models.error?.message}
        </p>
      )}
      {status && <p role="status" className="text-sm">{status}</p>}
      <div className="lens-panel grid min-w-0 gap-5 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div><h3 className="text-sm font-semibold">Configuration editor</h3><p className="text-xs text-muted-foreground">Draft changes do not affect deployed agents.</p></div>
          {!readOnly && <div className="flex flex-wrap gap-2">
            {newest === undefined && (
              <Button size="sm" variant="outline" className={actionClass} disabled={busy || loading || history.isError} onClick={() => void run(async () => {
                const detected = await api.detect();
                setEdited(toDraft(detected.config));
                setMessage("Import system prompt from trace");
                setStatus(`System prompt imported from trace ${detected.trace_id}. Save to create v1.`);
              })}>Import detected system prompt</Button>
            )}
            <Button size="sm" variant="outline" className={actionClass} aria-expanded={aiOpen} disabled={busy} onClick={() => setAiOpen(!aiOpen)}>Improve with AI</Button>
          </div>}
        </div>
        <AgentConfigFields draft={draft} models={modelNames} disabled={readOnly || busy || loading} onChange={setEdited} />
        {!readOnly && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const saved = await api.save({ config: parseDraft(draft), message });
            setEdited(undefined);
            setMessage("");
            await history.refetch();
            setStatus(`Saved v${saved.version}. Labels are unchanged.`);
          });
        }}>
          <label className={`${labelClass} flex-1`}>Version message
            <Input className={controlClass} value={message} onChange={(event) => setMessage(event.target.value)} required maxLength={1024} />
          </label>
          <Button type="submit" className="transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:opacity-80 disabled:opacity-60" disabled={busy || loading || history.isError}>Save as v{next}</Button>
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
            <ModelOptions model={aiModel} models={modelNames} />
          </select>
        </label>
        <label className={labelClass}>Instruction
          <Textarea className={controlClass} value={instruction} onChange={(event) => setInstruction(event.target.value)} required maxLength={4096} />
        </label>
        <Button size="sm" className={`justify-self-start ${actionClass}`} disabled={busy || models.isPending} type="submit">Generate proposal</Button>
        {proposal && <>
          <h4 className="text-sm font-semibold">Proposed changes</h4>
          <div className="rounded-lg border bg-muted/30 p-3">
            <p className="text-xs font-medium text-muted-foreground">Based on {proposal.result.recent_traces} recent {proposal.result.recent_traces === 1 ? "trace" : "traces"}, {proposal.result.recent_findings} {proposal.result.recent_findings === 1 ? "finding" : "findings"}</p>
            <p className="mt-1 text-sm">{proposal.result.rationale}</p>
          </div>
          <AgentConfigDiff before={proposal.base} after={proposal.result.config} />
          <div className="flex gap-2">
            <Button size="sm" type="button" className={actionClass} disabled={busy} onClick={() => {
              setEdited(toDraft(proposal.result.config));
              setProposal(undefined);
              setAiOpen(false);
              setStatus("Proposal applied to the editor. Save a version to keep it.");
            }}>Accept into editor</Button>
            <Button variant="outline" size="sm" type="button" className={actionClass} onClick={() => setProposal(undefined)}>Discard</Button>
          </div>
        </>}
      </form>}
      <div className="lens-panel grid min-w-0 gap-3 p-4 sm:p-5">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div><h3 className="text-sm font-semibold">Version history</h3><p className="text-xs text-muted-foreground">Promote a saved version to change what agents use.</p></div>
          {!readOnly && <label className={labelClass}>Environment
            <select className={selectClass} value={label} onChange={(event) => {
              const selected = labels.find((label) => label === event.target.value);
              if (selected) setLabel(selected);
            }}>{labels.map((label) => <option key={label}>{label}</option>)}</select>
          </label>}
        </div>
        {versions.length === 0 ? <p className="text-sm text-muted-foreground">No versions yet.</p> : <>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full min-w-[600px] text-left text-sm">
              <thead className="bg-muted/50 text-xs text-muted-foreground"><tr>
                {["Version", "Message", "Author", "Time", "Labels", ...(readOnly ? [] : ["Action"])].map((column) => <th key={column} className="px-3 py-2 font-medium">{column}</th>)}
              </tr></thead>
              <tbody>{[...versions].reverse().map(({ version, message, author, created_at }) => {
                const action = activeLabel !== undefined && version < activeLabel ? "Rollback" : "Promote";
                return <tr key={version} className="border-t">
                  <th scope="row" className="sticky left-0 bg-card px-3 py-2 font-medium tabular-nums">v{version}</th>
                  <td className="px-3 py-2">{message}</td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">{author}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground"><time dateTime={created_at}>{new Date(created_at).toLocaleString()}</time></td>
                  <td className="px-3 py-2"><div className="flex flex-wrap gap-1">
                    {labels.filter((name) => history.data?.labels[name] === version).map((name) => <span key={name} className={`rounded-full px-2 py-0.5 text-xs font-medium ${name === "production" ? "bg-primary/10 text-primary" : "bg-muted text-foreground"}`}>{name}</span>)}
                  </div></td>
                  {!readOnly && <td className="px-3 py-2">
                    <Button size="sm" variant="outline" className={actionClass} disabled={busy || version === activeLabel} aria-label={`${action} v${version} to ${label}`} onClick={() => void run(async () => {
                      await api.promote({ label, version });
                      await history.refetch();
                      setStatus(`${label} now resolves to v${version}.`);
                    })}>{version === activeLabel ? "Active" : action}</Button>
                  </td>}
                </tr>;
              })}</tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className={labelClass}>Compare from
              <select className={selectClass} value={from ?? versions[0]?.version} onChange={(event) => setFrom(Number(event.target.value))}>{versionOptions}</select>
            </label>
            <label className={labelClass}>Compare to
              <select className={selectClass} value={to ?? newest} onChange={(event) => setTo(Number(event.target.value))}>{versionOptions}</select>
            </label>
            <Button variant="outline" size="sm" className={actionClass} disabled={busy || versions.length < 2} onClick={() => void run(async () => {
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
