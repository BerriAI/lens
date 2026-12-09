"use client";

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, FlaskConical, Plus } from "lucide-react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { Dialog, DialogContent, DialogTitle } from "../../ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "../../ui/sheet";
import { ApiError } from "../../../lib/http/client";
import { AgentConfigChat, ConfigChanges } from "./AgentConfigChat";
import { diffConfig, labels, parameterRestriction, type ChatMessage, type Config, type Label } from "./agentConfig";
import { agentConfigApi } from "./agentConfigApi";
import { AgentConfigFields, actionClass, controlClass, labelClass, selectClass } from "./AgentConfigFields";
import { PromptCode } from "./PromptCode";
import { initialDraft, numericParams, parseDraft, toDraft, type Draft, type VariableDraft } from "./agentConfigDraft";
import { PromptTable, promptAuthor, promptBadge, promptCell, promptRow } from "./PromptTable";

function AgentConfigDiff({ before, after }: { before?: Config; after: Config }) {
  return <ConfigChanges changes={diffConfig(before, after)} />;
}

function caseValue({ name, type, required }: VariableDraft, raw: string | undefined) {
  if (raw === undefined || raw === "") {
    if (required === false) return undefined;
    if (type === "str" && raw === "") return raw;
    throw new Error(`Enter a value for ${name}.`);
  }
  if (type === "bool") return raw === "true";
  if (type === "int" || type === "float") {
    const value = Number(raw);
    if (type === "int" ? !Number.isSafeInteger(value) : !Number.isFinite(value)) throw new Error(`Enter a valid ${type === "int" ? "integer" : "number"} for ${name}.`);
    return value;
  }
  return raw;
}

function CaseField({ variable, value, onChange }: { variable: VariableDraft; value?: string; onChange: (value: string) => void }) {
  const { name, type, values, required } = variable;
  return <label className={labelClass}>
    <span>{name} <code className="ml-1 text-xs text-muted-foreground">{type}{required === false && " · optional"}</code></span>
    {type === "enum" || type === "bool"
      ? <select className={selectClass} value={value ?? ""} onChange={(event) => onChange(event.target.value)}>
          <option value="">{required === false ? "Not set" : "Select a value"}</option>
          {(type === "bool" ? ["true", "false"] : values.split(/\r?\n/).filter(Boolean)).map((option, index) => <option key={index}>{option}</option>)}
        </select>
      : <Input type={type === "str" ? "text" : "number"} step={type === "int" ? 1 : type === "float" ? "any" : undefined} value={value ?? ""} onChange={(event) => onChange(event.target.value)} />}
  </label>;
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
  const [caseVariables, setCaseVariables] = useState<Record<string, string>>({});
  const [trial, setTrial] = useState<{ config: Config; input: string; variables: Record<string, string>; production?: number; result: Awaited<ReturnType<typeof api.trial>> }>();
  const [selectedVersion, setSelectedVersion] = useState<number>();
  const [editing, setEditing] = useState(false);
  const [trying, setTrying] = useState(false);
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
  const displayedVersion = selectedVersion ?? activeLabel ?? newest;
  const revision = useQuery({ queryKey: [...key, displayedVersion], queryFn: () => api.revision(displayedVersion!), enabled: displayedVersion !== undefined });
  const productionVersion = history.data?.labels.production;
  const production = useQuery({ queryKey: [...key, productionVersion], queryFn: () => api.revision(productionVersion!), enabled: productionVersion !== undefined });
  const [edited, setEdited] = useState<{ draft: Draft; base: number }>();
  const draft = edited?.draft ?? (revision.data ? toDraft(revision.data.config) : initialDraft);
  const viewing = readOnly || (!editing && newest !== undefined);
  const caseFields = draft.prompts.find((prompt) => prompt.name === "system")?.variables.filter(({ name }) => name.trim()) ?? [];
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
      const saved = await api.save({ config: deployment.after, message: message.trim() || reason.trim(), base_version: base });
      version = saved.version;
      setSelectedVersion(version);
      setEdited(undefined);
      setDeployment({ ...deployment, draft: false, version });
      await history.refetch();
    }
    const target = approve && pending ? pending.label : label;
    const result = await api.promote({ label: target, version, base_version: approve ? pending?.base_version : deployment?.previous ?? 0, ...(reason.trim() ? { reason: reason.trim() } : {}), ...(approve ? { approve } : {}) });
    setReason("");
    setDeployment(undefined);
    setSelectedVersion(undefined);
    setEdited(undefined);
    setEditing(false);
    setMessage("");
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
    const variables = Object.fromEntries(caseFields.flatMap((field) => {
      const value = caseValue(field, Object.hasOwn(caseVariables, field.name) ? caseVariables[field.name] : undefined);
      return value === undefined ? [] : [[field.name, value]];
    }));
    setTrial({ config, input: caseInput, variables: caseVariables, production: history.data?.labels.production, result: await api.trial({ config, case: { input: caseInput, variables } }) });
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
    <div className="grid w-full content-start text-sm">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="icon-sm" aria-label="Back to prompts" onClick={onBack}><ArrowLeft aria-hidden /></Button>
          <div className="min-w-0">
            <h2 className="break-words text-base font-semibold">{name}</h2>
            <p className="text-xs text-muted-foreground">{agent ? `Linked to ${agent}` : "Standalone prompt"} · Team: {team || "No team"}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Environment" className="flex flex-wrap gap-0.5">
            {labels.map((environment) => <Button key={environment} size="sm" variant={environment === label ? "secondary" : "ghost"} className="h-7 rounded-full px-2 text-xs" aria-label={environment} aria-pressed={environment === label} disabled={busy} onClick={() => { if (environment === label) return; setLabel(environment); if (viewing) setSelectedVersion(undefined); }}>{pickupLabel(environment)}</Button>)}
          </div>
          {production.data && <PromptCode name={name} config={production.data.config} />}
          {!readOnly && <Button size="sm" variant="outline" disabled={busy || loading} onClick={() => { setError(""); setTrying(true); }}><FlaskConical aria-hidden />Try it</Button>}
          {!readOnly && viewing && <Button size="sm" disabled={busy || loading || revision.isError} onClick={() => { setSelectedVersion(displayedVersion); setEdited({ draft, base: newest ?? 0 }); setEditing(true); setError(""); }}><Plus aria-hidden />New version</Button>}
          {!viewing && <Button size="sm" disabled={busy || loading || history.isError || revision.isError || restricted || base !== (newest ?? 0) || !!pending} onClick={reviewDraft}>Review draft</Button>}
        </div>
      </header>
      <div className="grid min-w-0 md:min-h-[calc(100vh-8rem)] md:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[248px_minmax(0,1fr)]">
      <aside aria-label="Versions" className="border-b px-3 py-4 md:border-r md:border-b-0">
        <h3 className="px-2 pb-2 text-[13px] font-semibold">Versions</h3>
        {!versions.length && !loading && <p className="px-2 text-xs text-muted-foreground">No prompt versions yet.</p>}
        <ol className="grid gap-1">
          {[...versions].reverse().map(({ version, message, author, created_at }) => <li key={version}>
            <button type="button" aria-label={`v${version} ${message}`} aria-current={version === displayedVersion ? "true" : undefined} disabled={!viewing || busy} className={`grid w-full gap-0.5 rounded-md px-2 py-2 text-left hover:bg-muted aria-current:bg-muted disabled:cursor-default ${actionClass}`} onClick={() => { setSelectedVersion(version); setError(""); }}>
              <span className="flex flex-wrap items-center gap-1">
                <span className="rounded bg-background px-1.5 font-mono text-xs">v{version}</span>
                {labels.filter((name) => history.data?.labels[name] === version).map((name) => <span key={name} className={promptBadge}>{name}</span>)}
              </span>
              <span className="truncate text-[13px]" title={message}>{message}</span>
              <span className="text-xs text-muted-foreground">{promptAuthor(author)} · <time dateTime={created_at}>{new Date(created_at).toLocaleString()}</time></span>
            </button>
          </li>)}
        </ol>
      </aside>
      <div className="grid min-w-0 content-start gap-4 px-4 py-4 sm:px-6">
      {loading && <p role="status">Loading prompt versions…</p>}
      {((error && !trying && !deployment) || history.error || revision.error || models.error) && (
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
      {deployment && <Dialog open onOpenChange={(open) => { if (!open && !busy) setDeployment(undefined); }}>
        <DialogContent className="sm:max-w-2xl">
          <DialogTitle>{`Review ${label}: ${activeLabel === undefined ? "unset" : `v${activeLabel}`} → v${deployment.version}`}</DialogTitle>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <AgentConfigDiff before={deployment.before} after={deployment.after} />
          {deployment.checked && <p className="text-sm">Typed contract and model capability checks passed.</p>}
          {deployment.draft && <p className="text-sm text-muted-foreground">{result ? "Test case results" : "No case run for this draft."}</p>}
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
        </DialogContent>
      </Dialog>}
      {!loading && <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {(displayedVersion !== undefined || !viewing) && <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{viewing ? `v${displayedVersion}` : `Draft v${next}`}</span>}
          {viewing && <h3 className="break-words text-[14px] font-medium">{revision.data?.message}</h3>}
        </div>
        {viewing && !readOnly && newest !== undefined && newest !== activeLabel && <Button size="sm" variant="ghost" disabled={busy || !!pending} onClick={() => previewDeployment(newest)}>Promote latest</Button>}
        {viewing && !readOnly && displayedVersion !== undefined && displayedVersion !== activeLabel && displayedVersion !== newest && <Button size="sm" variant="ghost" disabled={busy || !!pending} onClick={() => previewDeployment(displayedVersion)}>{activeLabel !== undefined && displayedVersion < activeLabel ? "Roll back to" : "Promote"} v{displayedVersion}</Button>}
        {!viewing && newest !== undefined && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setEdited(undefined); setMessage(""); setError(""); }}>Discard draft</Button>}
      </div>}
      {!viewing && base !== (newest ?? 0) && <div className="flex items-center gap-2 text-muted-foreground">
        A newer version is available.
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setEdited(undefined); setEditing(false); setSelectedVersion(newest); setError(""); }}>Load latest</Button>
      </div>}
      <div className="grid min-w-0 gap-3">
      <div className="grid min-w-0 gap-2">
        <div className="grid min-w-0 content-start gap-2">
            {!viewing && newest === undefined && agent && (
              <Button size="sm" variant="outline" className={actionClass} disabled={busy || loading || history.isError} onClick={() => void run(async () => {
                const detected = await api.detect();
                changeDraft(toDraft(detected.config));
                setMessage("Import system prompt from trace");
                setStatus(`System prompt imported from trace ${detected.trace_id}. Save to create v1.`);
              })}>Import detected system prompt</Button>
            )}
          {!loading && <AgentConfigFields key={displayedVersion ?? 0} draft={draft} models={modelNames} gatewayModel={gatewayModel} viewing={viewing} disabled={viewing || busy || revision.isError || !!deployment} onChange={changeDraft} />}
        </div>
        {!viewing && <form id={saveForm} className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (restricted || base !== (newest ?? 0)) return;
          void run(async () => {
            const saved = await api.save({ config: parseDraft(draft), message, base_version: base });
            setSelectedVersion(saved.version);
            setEdited(undefined);
            setEditing(false);
            setMessage("");
            await history.refetch();
            setStatus(`Saved v${saved.version}. Labels are unchanged.`);
          });
        }}>
          <label className={`${labelClass} flex-1`}>Version message (required)
            <Input placeholder="Describe what changed" value={message} onChange={(event) => setMessage(event.target.value)} required maxLength={1024} />
          </label>
          <Button type="submit" size="sm" variant="ghost" disabled={busy || loading || history.isError || revision.isError || restricted || base !== (newest ?? 0)}>Save as v{next}</Button>
        </form>}
      </div>
      {!viewing && <section className="border-t pt-3">
        <h3 className="mb-2 text-[13px] font-medium">Prompt assistant</h3>
        <AgentConfigChat key={displayedVersion ?? 0} models={modelNames} busy={busy} disabled={loading || history.isError || revision.isError || !!deployment} empty={newest === undefined} linked={!!agent} onSend={send} />
      </section>}
      </div>
      {!readOnly && <Sheet open={trying} onOpenChange={(open) => { if (!busy) setTrying(open); }}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          <SheetHeader><SheetTitle>Try a test case</SheetTitle><SheetDescription>Compare {viewing ? "this version" : "your draft"} with production.</SheetDescription></SheetHeader>
          <div className="grid gap-3 px-4 pb-4">
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <label className={labelClass}>User message<Textarea value={caseInput} onChange={(event) => setCaseInput(event.target.value)} /></label>
        {caseFields.map((variable, index) => <CaseField key={index} variable={variable} value={Object.hasOwn(caseVariables, variable.name) ? caseVariables[variable.name] : undefined} onChange={(value) => setCaseVariables((previous) => ({ ...previous, [variable.name]: value }))} />)}
        <Button size="sm" variant="outline" className="justify-self-start" disabled={busy || loading || !caseInput.trim()} onClick={runCase}>Run case</Button>
        {result && <>
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            <div className="min-w-0"><h4 className="text-xs font-medium">Production</h4><pre className="whitespace-pre-wrap break-words text-xs">{result.production ?? "No production release"}</pre></div>
            <div className="min-w-0"><h4 className="text-xs font-medium">{viewing ? `v${displayedVersion}` : "Draft"}</h4><pre className="whitespace-pre-wrap break-words text-xs">{result.draft}</pre></div>
          </div>
          {result.production !== null && (result.production === result.draft ? <p className="text-xs">No output changes.</p> : <ConfigChanges changes={[{ field: "Output", before: result.production, after: result.draft }]} />)}
        </>}
          </div>
        </SheetContent>
      </Sheet>}
      {viewing && versions.length > 0 && <details className="border-t pt-3">
        <summary className="w-fit cursor-pointer text-[13px] text-muted-foreground">Deployment history &amp; compare</summary>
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
      {!readOnly && <label className="flex items-center gap-2 pt-3 text-xs text-muted-foreground">
        <input type="checkbox" checked={history.data?.require_approval ?? false} disabled={busy || !!pending} onChange={(event) => {
          const enabled = event.target.checked;
          void run(async () => { await api.approval(enabled); await history.refetch(); });
        }} /> Require a second user to approve releases
      </label>}
      </details>}
      </div>
      </div>
    </div>
  );
}
