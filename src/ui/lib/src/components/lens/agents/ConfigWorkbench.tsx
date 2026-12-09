"use client";

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, History as HistoryIcon } from "lucide-react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { AgentConfigChat, ConfigChanges } from "./AgentConfigChat";
import { diffConfig, labels, parameterRestriction, type ChatMessage, type Config, type Label } from "./agentConfig";
import { agentConfigApi } from "./agentConfigApi";
import { AgentConfigFields, actionClass, controlClass, labelClass, selectClass } from "./AgentConfigFields";
import { initialDraft, numericParams, parseDraft, toDraft, type Draft } from "./agentConfigDraft";
import { PromptCard } from "./PromptCard";
import { PromptTable, promptAuthor, promptBadge, promptCell, promptRow } from "./PromptTable";

function AgentConfigDiff({ before, after }: { before: Config; after: Config }) {
  return <ConfigChanges changes={diffConfig(before, after)} />;
}

export function ConfigWorkbench({ agent, name, accessToken, readOnly, team, onBack }: { agent?: string; name: string; team?: string; accessToken: string; readOnly: boolean; onBack: () => void }) {
  const saveForm = useId();
  const api = agentConfigApi(agent, team, accessToken, name);
  const key = ["agent-config", name ?? agent, team, accessToken];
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const models = useQuery({ queryKey: ["agent-config-models", accessToken], queryFn: api.models, enabled: !readOnly });
  const modelNames = [...new Set(models.data?.map(({ model_group }) => model_group))];
  const gatewayModel = models.data?.find(({ model_group }) => model_group === draft.model);
  const restricted = numericParams.some(({ key }) => draft.params[key] !== "" && parameterRestriction(gatewayModel, key, draft.params[key]));
  const activeLabel = history.data?.labels[label];
  const next = newest === undefined ? 1 : newest + 1;
  const loading = history.isPending || latest.isFetching;
  const promote = (version: number) => void run(async () => {
    await api.promote({ label, version });
    await history.refetch();
    setStatus(`${label} now resolves to v${version}.`);
  });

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

  async function send(model: string, messages: ChatMessage[]) {
    setBusy(true);
    setStatus("");
    try {
      const result = await api.chat({ model, messages, config: parseDraft(draft, true) });
      if (result.steps.some((step) => step.changes.length)) setEdited(toDraft(result.config));
      return result;
    } finally {
      setBusy(false);
    }
  }

  const versionOptions = versions.map(({ version }) => <option key={version} value={version}>v{version}</option>);
  return (
    <div className="lens-page-body grid w-full content-start gap-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="icon-sm" aria-label="Back to prompts" onClick={onBack}><ArrowLeft aria-hidden /></Button>
          <div className="min-w-0">
            <h2 className="break-words text-base font-semibold">{name}</h2>
            <p className="text-xs text-muted-foreground">{agent ? `Linked to ${agent}` : "Standalone prompt"}</p>
          </div>
        </div>
        {!readOnly && <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Environment" className="flex gap-0.5 rounded-full border bg-muted/30 p-0.5">
            {(["production", "staging"] as const).map((environment) => <Button key={environment} size="sm" variant={environment === label ? "secondary" : "ghost"} className="h-7 rounded-full px-3 text-xs" aria-pressed={environment === label} onClick={() => setLabel(environment)}>{environment}</Button>)}
          </div>
          <Button type="submit" form={saveForm} size="sm" variant={newest !== undefined && newest !== activeLabel && !edited ? "outline" : "default"} disabled={busy || loading || history.isError || restricted}>Save as v{next}</Button>
          <Button size="sm" variant={newest !== undefined && newest !== activeLabel && !edited ? "default" : "outline"} disabled={busy || loading || history.isError || newest === undefined || newest === activeLabel}
            onClick={() => newest !== undefined && promote(newest)} title="Promote the latest saved version">Promote latest</Button>
        </div>}
      </header>
      {loading && <p role="status">Loading prompt versions…</p>}
      {(error || history.error || latest.error || models.error) && (
        <p role="alert" className="whitespace-pre-wrap text-sm text-destructive">
          {error || history.error?.message || latest.error?.message || models.error?.message}
        </p>
      )}
      {status && <p role="status" className="text-sm">{status}</p>}
      <div className={`grid min-w-0 gap-3 ${readOnly ? "" : "lg:h-[clamp(33rem,70vh,48rem)] lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]"}`}>
      <div className="grid min-h-0 min-w-0 gap-2 lg:grid-rows-[minmax(0,1fr)_auto]">
        <div className="grid min-h-0 min-w-0 content-start gap-2 lg:overflow-y-auto">
            {newest === undefined && agent && (
              <Button size="sm" variant="outline" className={actionClass} disabled={busy || loading || history.isError} onClick={() => void run(async () => {
                const detected = await api.detect();
                setEdited(toDraft(detected.config));
                setMessage("Import system prompt from trace");
                setStatus(`System prompt imported from trace ${detected.trace_id}. Save to create v1.`);
              })}>Import detected system prompt</Button>
            )}
          <AgentConfigFields draft={draft} models={modelNames} gatewayModel={gatewayModel} disabled={readOnly || busy || loading} onChange={setEdited} />
        </div>
        {!readOnly && <form id={saveForm} className="lens-panel px-3 py-2" onSubmit={(event) => {
          event.preventDefault();
          if (restricted) return;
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
        </form>}
      </div>
      {!readOnly && <AgentConfigChat models={modelNames} busy={busy} disabled={loading || history.isError || latest.isError} empty={newest === undefined} linked={!!agent} onSend={send} />}
      </div>
      <PromptCard icon={HistoryIcon} title="Version history">
        {versions.length === 0 ? <p className="px-3 py-2 text-sm text-muted-foreground">No prompt versions yet.</p> : <>
          <PromptTable inset={false} className="min-w-[600px]" columns={["Version", "Message", "Author", "Time", "Labels", ...(readOnly ? [] : ["Action"])]}>
              {[...versions].reverse().map(({ version, message, author, created_at }) => {
                const action = activeLabel !== undefined && version < activeLabel ? "Rollback" : "Promote";
                return <tr key={version} className={promptRow}>
                  <th scope="row" className={`${promptCell} sticky left-0 bg-card font-medium tabular-nums`}>v{version}</th>
                  <td className={promptCell}>{message}</td>
                  <td className={`${promptCell} text-xs text-muted-foreground`}>{promptAuthor(author)}</td>
                  <td className={`${promptCell} whitespace-nowrap text-xs text-muted-foreground`}><time dateTime={created_at}>{new Date(created_at).toLocaleString()}</time></td>
                  <td className={promptCell}><div className="flex flex-wrap gap-1">
                    {labels.filter((name) => history.data?.labels[name] === version).map((name) => <span key={name} className={promptBadge}>{name}</span>)}
                  </div></td>
                  {!readOnly && <td className={promptCell}>
                    <Button size="sm" variant="outline" className={actionClass} disabled={busy || version === activeLabel} aria-label={`${action} v${version} to ${label}`} onClick={() => promote(version)}>{version === activeLabel ? "Active" : action}</Button>
                  </td>}
                </tr>;
              })}
          </PromptTable>
          <div className="flex flex-wrap items-end gap-2 border-t border-border px-3 py-2">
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
          {diff && <div className="px-3 pb-2"><AgentConfigDiff {...diff} /></div>}
        </>}
      </PromptCard>
    </div>
  );
}
