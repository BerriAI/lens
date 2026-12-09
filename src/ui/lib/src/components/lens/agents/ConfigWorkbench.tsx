"use client";

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, History as HistoryIcon } from "lucide-react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { ApiError } from "../../../lib/http/client";
import { AgentConfigChat, ConfigChanges } from "./AgentConfigChat";
import { diffConfig, labels, parameterRestriction, type ChatMessage, type Config, type Label } from "./agentConfig";
import { agentConfigApi } from "./agentConfigApi";
import { AgentConfigFields, actionClass, controlClass, labelClass, selectClass } from "./AgentConfigFields";
import { initialDraft, numericParams, parseDraft, toDraft, type Draft } from "./agentConfigDraft";
import { PromptCard } from "./PromptCard";
import { PromptTable, promptAuthor, promptBadge, promptCell, promptRow } from "./PromptTable";

function AgentConfigDiff({ before, after }: { before?: Config; after: Config }) {
  return <ConfigChanges changes={diffConfig(before, after)} />;
}

export function ConfigWorkbench({ agent, name, accessToken, readOnly, team, onBack }: { agent?: string; name: string; team?: string; accessToken: string; readOnly: boolean; onBack: () => void }) {
  const saveForm = useId();
  const api = agentConfigApi(agent, team, accessToken, name);
  const key = ["agent-config", name ?? agent, team, accessToken];
  const history = useQuery({ queryKey: key, queryFn: api.history });
  const versions = history.data?.versions ?? [];
  const newest = versions.at(-1)?.version;
  const [label, setLabel] = useState<Label>("production");
  const [reason, setReason] = useState("");
  const [deployment, setDeployment] = useState<{ version: number; previous?: number; before?: Config; after: Config; draft?: boolean; checked?: boolean }>();
  const [caseInput, setCaseInput] = useState("");
  const [caseVariables, setCaseVariables] = useState("{}");
  const [trial, setTrial] = useState<{ config: Config; input: string; variables: string; production?: number; result: Awaited<ReturnType<typeof api.trial>> }>();
  const [showLatest, setShowLatest] = useState(false);
  const activeLabel = history.data?.labels[label];
  const pending = history.data?.pending_release;
  const pickup = useQuery({ queryKey: [...key, "pickup"], queryFn: api.pickup, enabled: Object.keys(history.data?.labels ?? {}).length > 0, refetchInterval: 10_000 });
  const latestPickup = pickup.data?.reduce<{ version: number; last_seen_ms: number } | undefined>((latest, row) => !latest || row.last_seen_ms > latest.last_seen_ms ? row : latest, undefined);
  function pickupLabel(environment: Label) {
    const version = history.data?.labels[environment];
    if (version === undefined) return environment;
    const seen = pickup.data?.find((row) => row.version === version);
    const uptime = seen && Math.max(0, Math.floor((Date.now() - seen.last_seen_ms) / 1000));
    const state = pickup.isError ? "Status unavailable" : pickup.isPending ? "Checking runtime" : environment === "production" && latestPickup && latestPickup.version !== version
      ? `Stale · last seen v${latestPickup.version}` : uptime === undefined ? "No traffic in 24h" : `Last seen ${uptime < 60 ? `${uptime}s` : `${Math.floor(uptime / 60)}m`} ago`;
    return `${environment} v${version} · ${state}`;
  }
  const displayedVersion = showLatest ? newest : activeLabel ?? newest;
  const revision = useQuery({ queryKey: [...key, displayedVersion], queryFn: () => api.revision(displayedVersion!), enabled: displayedVersion !== undefined });
  const [edited, setEdited] = useState<{ draft: Draft; base: number }>();
  const draft = edited?.draft ?? (revision.data ? toDraft(revision.data.config) : initialDraft);
  const base = edited?.base ?? revision.data?.version ?? 0;
  const changeDraft = (draft: Draft) => setEdited({ draft, base });
  const [message, setMessage] = useState("");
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
  const next = newest === undefined ? 1 : newest + 1;
  const loading = history.isPending || (displayedVersion !== undefined && revision.isPending);
  const previewDeployment = (version: number) => void run(async () => {
    const [before, after] = await Promise.all([activeLabel === undefined ? undefined : api.revision(activeLabel), api.revision(version)]);
    setDeployment({ version, previous: activeLabel, before: before?.config, after: after.config });
  });
  const promote = (version: number, approve = false) => void run(async () => {
    if (!approve && deployment?.draft) {
      const saved = await api.save({ config: deployment.after, message: reason.trim(), base_version: base });
      version = saved.version;
      setShowLatest(true);
      setEdited(undefined);
      setDeployment({ ...deployment, draft: false, version });
      await history.refetch();
    }
    const target = approve && pending ? pending.label : label;
    const result = await api.promote({ label: target, version, base_version: approve ? pending?.base_version : deployment?.previous ?? 0, ...(reason.trim() ? { reason: reason.trim() } : {}), ...(approve ? { approve } : {}) });
    setReason("");
    setDeployment(undefined);
    setShowLatest(false);
    setEdited(undefined);
    await history.refetch();
    setStatus(result.pending_release ? `Approval requested for ${target} v${version}.` : `${target} now resolves to v${version}.`);
  });
  const reviewDraft = () => void run(async () => {
    const after = parseDraft(draft);
    const [, before] = await Promise.all([api.review(after), activeLabel === undefined ? undefined : api.revision(activeLabel)]);
    setDeployment({ version: next, previous: activeLabel, before: before?.config, after, draft: true, checked: true });
  });
  const runCase = () => void run(async () => {
    const config = parseDraft(draft);
    const variables: unknown = JSON.parse(caseVariables);
    if (!variables || typeof variables !== "object" || Array.isArray(variables)) throw new Error("Case variables must be a JSON object.");
    setTrial({ config, input: caseInput, variables: caseVariables, production: history.data?.labels.production, result: await api.trial({ config, case: { input: caseInput, variables: variables as Record<string, unknown> } }) });
  });
  const result = trial && trial.input === caseInput && trial.variables === caseVariables && trial.production === history.data?.labels.production && (() => {
    try { return JSON.stringify(trial.config) === JSON.stringify(parseDraft(draft)) ? trial.result : undefined; }
    catch { return undefined; }
  })();

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await action();
    } catch (error) {
      const conflict = error instanceof ApiError && error.status === 409;
      const body = conflict ? error.body : undefined;
      const stale = typeof body === "object" && body !== null && "code" in body && body.code === "stale_version";
      setError(stale
        ? "The configuration changed. Reload the draft or compare versions before trying again."
        : error instanceof Error ? error.message : String(error));
      if (stale || (conflict && deployment)) {
        if (deployment) setDeployment(undefined);
        await history.refetch();
      }
    } finally {
      setBusy(false);
    }
  }

  async function send(model: string, messages: ChatMessage[]) {
    setBusy(true);
    setStatus("");
    try {
      const result = await api.chat({ model, messages, config: parseDraft(draft, true) });
      if (result.steps.some((step) => step.changes.length)) changeDraft(toDraft(result.config));
      return { reply: result, undo: () => setEdited(edited) };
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
            <p className="text-xs text-muted-foreground">{agent ? `Linked to ${agent}` : "Standalone prompt"} · Team: {team || "No team"}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Environment" className="flex flex-wrap gap-0.5">
            {(["production", "staging"] as const).map((environment) => <Button key={environment} size="sm" variant={environment === label ? "secondary" : "ghost"} className="h-7 px-2 text-xs" aria-label={environment} aria-pressed={environment === label} disabled={busy} onClick={() => { if (environment === label) return; setLabel(environment); setShowLatest(false); setDeployment(undefined); setEdited(undefined); }}>{pickupLabel(environment)}</Button>)}
          </div>
          {!readOnly && <Button size="sm" disabled={busy || loading || history.isError || revision.isError || restricted || (newest ?? 0) !== base || !!pending} onClick={reviewDraft}>Review draft</Button>}
          {!readOnly && newest !== undefined && newest !== activeLabel && !edited && <Button size="sm" variant="ghost" disabled={busy || loading || !!pending} onClick={() => previewDeployment(newest)}>Promote latest</Button>}
        </div>
      </header>
      {loading && <p role="status">Loading prompt versions…</p>}
      {(error || history.error || revision.error || models.error) && (
        <p role="alert" className="whitespace-pre-wrap text-sm text-destructive">
          {error || history.error?.message || revision.error?.message || models.error?.message}
        </p>
      )}
      {status && <p role="status" className="text-sm">{status}</p>}
      {pending && <p role="status" className="flex flex-wrap items-center gap-2 text-sm">
        {pending.requester} requested {pending.label} v{pending.version}. {pending.reason}
        {!readOnly && <><Button size="sm" disabled={busy} onClick={() => promote(pending.version, true)}>Approve release</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => { await api.approval(true, true); await history.refetch(); })}>Cancel request</Button></>}
      </p>}
      {deployment && <PromptCard icon={HistoryIcon} title={`Review ${label}: ${activeLabel === undefined ? "unset" : `v${activeLabel}`} → v${deployment.version}`}>
        <div className="grid gap-2 p-3">
          <AgentConfigDiff before={deployment.before} after={deployment.after} />
          {deployment.checked && <p className="text-sm">Typed contract and model capability checks passed.</p>}
          <p className="text-sm text-muted-foreground">{result ? "Draft and production case results are shown below." : "No case run for this draft."}</p>
          {deployment.draft && result && <div className="grid gap-2 sm:grid-cols-2">
            <pre className="whitespace-pre-wrap break-words text-xs">{result.production ?? "No production release"}</pre>
            <pre className="whitespace-pre-wrap break-words text-xs">{result.draft}</pre>
          </div>}
          <label className={labelClass}>Deployment reason (required)
            <Input className={controlClass} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={1024} />
          </label>
          <div className="flex gap-2">
            <Button size="sm" disabled={busy || deployment.previous !== activeLabel || !reason.trim() || !!pending} onClick={() => promote(deployment.version)}>{history.data?.require_approval ? "Request approval" : deployment.draft ? "Publish" : "Confirm deployment"}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setDeployment(undefined)}>Cancel</Button>
          </div>
        </div>
      </PromptCard>}
      {!loading && newest !== undefined && base !== newest && <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span>{edited ? "Draft based on" : "Viewing"} v{base}. Compare versions below or load latest to edit v{newest}.</span>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { setEdited(undefined); setError(""); setShowLatest(true); }}>Load latest</Button>
      </div>}
      <div className="grid min-w-0 gap-3">
      <div className="grid min-w-0 gap-2">
        <div className="grid min-w-0 content-start gap-2">
            {newest === undefined && agent && (
              <Button size="sm" variant="outline" className={actionClass} disabled={busy || loading || history.isError} onClick={() => void run(async () => {
                const detected = await api.detect();
                changeDraft(toDraft(detected.config));
                setMessage("Import system prompt from trace");
                setStatus(`System prompt imported from trace ${detected.trace_id}. Save to create v1.`);
              })}>Import detected system prompt</Button>
            )}
          <AgentConfigFields draft={draft} models={modelNames} gatewayModel={gatewayModel} disabled={readOnly || busy || loading || revision.isError || !!deployment} onChange={changeDraft} />
        </div>
        {!readOnly && <details className="lens-panel px-3 py-2"><summary className="cursor-pointer text-sm">Save without publishing</summary><form id={saveForm} className="flex flex-wrap items-end gap-2 pt-2" onSubmit={(event) => {
          event.preventDefault();
          if (restricted || (newest ?? 0) !== base) return;
          void run(async () => {
            const saved = await api.save({ config: parseDraft(draft), message, base_version: base });
            setShowLatest(true);
            setEdited(undefined);
            setMessage("");
            await history.refetch();
            setStatus(`Saved v${saved.version}. Labels are unchanged.`);
          });
        }}>
          <label className={`${labelClass} flex-1`}>Version message (required)
            <Input className={controlClass} value={message} onChange={(event) => setMessage(event.target.value)} required maxLength={1024} />
          </label>
          <Button type="submit" size="sm" variant="outline" disabled={busy || loading || history.isError || revision.isError || restricted || (newest ?? 0) !== base}>Save as v{next}</Button>
        </form></details>}
      </div>
      {!readOnly && <details className="lens-panel px-3 py-2"><summary className="cursor-pointer text-sm">Prompt assistant</summary>
        <AgentConfigChat key={displayedVersion ?? 0} models={modelNames} busy={busy} disabled={loading || history.isError || revision.isError || !!deployment} empty={newest === undefined} linked={!!agent} onSend={send} />
      </details>}
      </div>
      {!readOnly && <div className="lens-panel grid gap-2 px-3 py-2">
        <h3 className="text-sm font-medium">Try a test case</h3>
        <label className={labelClass}>User message<textarea className={controlClass} value={caseInput} onChange={(event) => setCaseInput(event.target.value)} /></label>
        <label className={labelClass}>Variables (JSON)<Input className={controlClass} value={caseVariables} onChange={(event) => setCaseVariables(event.target.value)} /></label>
        <Button size="sm" variant="outline" className="justify-self-start" disabled={busy || loading || !caseInput.trim()} onClick={runCase}>Run case</Button>
        {result && <>
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            <div className="min-w-0"><h4 className="text-xs font-medium">Production</h4><pre className="whitespace-pre-wrap break-words text-xs">{result.production ?? "No production release"}</pre></div>
            <div className="min-w-0"><h4 className="text-xs font-medium">Draft</h4><pre className="whitespace-pre-wrap break-words text-xs">{result.draft}</pre></div>
          </div>
          {result.production !== null && (result.production === result.draft ? <p className="text-xs">No output changes.</p> : <ConfigChanges changes={[{ field: "Output", before: result.production, after: result.draft }]} />)}
        </>}
      </div>}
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
                  {!readOnly && <td className={`${promptCell} sticky right-0 bg-card`}>
                    <Button size="sm" variant="outline" className={actionClass} disabled={busy || version === activeLabel} aria-label={`${action} v${version} to ${label}`} onClick={() => previewDeployment(version)}>{version === activeLabel ? "Active" : action}</Button>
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
          {!!history.data?.deployments.length && <>
            <h4 className="border-t border-border px-3 py-2 text-sm font-medium">Deployment history</h4>
            <PromptTable inset={false} columns={["Environment", "From → To", "Actor", "Time", "Reason"]}>
              {[...history.data.deployments].reverse().map((event, index) => <tr key={index} className={promptRow}>
                <td className={promptCell}>{event.label}</td>
                <td className={promptCell}>{event.previous_version === null ? "Unset" : `v${event.previous_version}`} → v{event.version}</td>
                <td className={promptCell}>{promptAuthor(event.author)}{event.requested_by && ` (requested by ${event.requested_by})`}</td>
                <td className={promptCell}><time dateTime={event.created_at}>{new Date(event.created_at).toLocaleString()}</time></td>
                <td className={promptCell}>{event.reason}</td>
              </tr>)}
            </PromptTable>
          </>}
        </>}
      </PromptCard>
      {!readOnly && newest !== undefined && <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input type="checkbox" checked={history.data?.require_approval ?? false} disabled={busy || !!pending} onChange={(event) => {
          const enabled = event.target.checked;
          void run(async () => { await api.approval(enabled); await history.refetch(); });
        }} /> Require a second user to approve releases
      </label>}
    </div>
  );
}
