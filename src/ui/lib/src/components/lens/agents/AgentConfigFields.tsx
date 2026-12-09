"use client";

import { useId, useRef, useState } from "react";
import { PromptModel } from "./PromptModel";
import { parameterRestriction, type GatewayModel } from "./agentConfig";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { emptyPrompt, numericParams, promptWarnings, templateToken, variableTypes, type Draft, type PromptDraft, type VariableDraft } from "./agentConfigDraft";

export const controlClass = "border-muted-foreground! transition-none focus-visible:border-ring! focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60";
export const actionClass = "transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:opacity-80 disabled:opacity-60";
export const selectClass = `h-9 min-w-0 rounded-md border bg-background px-2.5 text-sm ${controlClass} active:bg-muted`;
export const labelClass = "flex min-w-0 flex-col gap-1.5 text-sm font-medium";
const caption = "text-xs font-normal text-muted-foreground";

export function ModelOptions({ model, models }: { model: string; models: readonly string[] }) {
  return <>
    <option value="">Choose a gateway model</option>
    {model && !models.includes(model) && <option value={model}>{model} (not in gateway catalog)</option>}
    {models.map((model) => <option key={model}>{model}</option>)}
  </>;
}

function templateContent(template: string) {
  return template.split(templateToken).map((part, index) =>
    index % 2 ? <mark className="rounded bg-primary/10 text-primary" key={index}>{part}</mark> : part);
}

function TemplateEditor({ prompt, disabled, viewing, onChange }: { prompt: PromptDraft; disabled: boolean; viewing: boolean; onChange: (value: string) => void }) {
  const mirror = useRef<HTMLPreElement>(null);
  const layout = "font-mono text-[13px] leading-6 [overflow-wrap:anywhere] whitespace-pre-wrap p-3";
  if (viewing) return <pre aria-label="Template" className={`min-w-0 rounded-md bg-muted/65 ${layout}`}>{templateContent(prompt.template)}</pre>;
  return <label className="block">
    <span className="sr-only">Template</span>
    <span className="relative block rounded-md bg-muted/65">
      <pre ref={mirror} aria-hidden className={`pointer-events-none absolute inset-0 overflow-hidden rounded-md ${layout}`}>
        {templateContent(prompt.template)}
        {"\n"}
      </pre>
      <textarea className={`relative block min-h-32 w-full resize-y rounded-md border-0 bg-transparent text-transparent caret-foreground selection:bg-primary/25 focus-visible:outline-2 focus-visible:outline-ring ${layout}`}
        value={prompt.template} onChange={(event) => onChange(event.target.value)} readOnly={disabled}
        spellCheck={false} placeholder="Write instructions with {{variables}}" onScroll={(event) => {
          if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
        }} />
    </span>
  </label>;
}

function VariableChips({ prompt, disabled, viewing, onChange }: { prompt: PromptDraft; disabled: boolean; viewing: boolean; onChange: (rows: VariableDraft[]) => void }) {
  const rows = prompt.variables;
  const [open, setOpen] = useState<number>();
  const row = open === undefined ? undefined : rows[open];
  const update = (index: number, patch: Partial<VariableDraft>) =>
    onChange(rows.map((row, current) => current === index ? { ...row, ...patch } : row));
  const chip = "rounded bg-muted px-2 py-1 font-mono text-xs";
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground">
      <span>Variables:</span>
      {rows.map(({ name, type }, index) => viewing
        ? <code key={index} className={chip}>{name} ({type})</code>
        : <button key={index} type="button" className={`${chip} ${actionClass} hover:bg-accent`} disabled={disabled} aria-expanded={open === index} onClick={() => setOpen(open === index ? undefined : index)}>{name || "New variable"} ({type})</button>)}
      {viewing && !rows.length && <span>None</span>}
      {!viewing && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => {
        setOpen(rows.length);
        onChange([...rows, { name: "", type: "str", values: "" }]);
      }}>Add variable</Button>}
    </div>
    {!viewing && row && open !== undefined && <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/35 p-2">
      <Input aria-label={`Variable ${open + 1} name`} value={row.name} placeholder="name" onChange={(event) => update(open, { name: event.target.value })} readOnly={disabled} className="w-36 font-mono" />
      <select aria-label={`Variable ${open + 1} type`} className={selectClass} value={row.type} disabled={disabled}
        onChange={(event) => { const type = variableTypes.find((item) => item === event.target.value); if (type) update(open, { type }); }}>
        {variableTypes.map((type) => <option key={type}>{type}</option>)}
      </select>
      {row.type === "enum" && <Textarea aria-label={`Variable ${open + 1} enum values`} value={row.values} placeholder="One value per line" className="min-h-12 w-44 font-mono text-xs" readOnly={disabled} onChange={(event) => update(open, { values: event.target.value })} />}
      <label className="flex items-center gap-1.5 text-[13px]">
        <input type="checkbox" className="size-4 accent-primary" aria-label={`Variable ${open + 1} required`} checked={row.required !== false} disabled={disabled} onChange={(event) => update(open, { required: event.target.checked })} /> Required
      </label>
      <Button type="button" size="sm" variant="ghost" aria-label={`Remove variable ${open + 1}`} disabled={disabled} onClick={() => { onChange(rows.filter((_, current) => current !== open)); setOpen(undefined); }}>Remove</Button>
    </div>}
  </div>;
}

export function AgentConfigFields({ draft, disabled, viewing, models, gatewayModel, onChange }: { draft: Draft; disabled: boolean; viewing: boolean; models: readonly string[]; gatewayModel?: GatewayModel; onChange: (draft: Draft) => void }) {
  const parameterHint = useId();
  const [selected, setSelected] = useState(0);
  const [modelOpen, setModelOpen] = useState(!draft.model);
  const index = Math.min(selected, draft.prompts.length - 1);
  const prompt = draft.prompts[index];
  const changePrompt = (patch: Partial<PromptDraft>) => onChange({
    ...draft, prompts: draft.prompts.map((value, current) => current === index ? { ...value, ...patch } : value),
  });
  const warnings = prompt ? promptWarnings(prompt) : [];
  return <div className="grid min-w-0 gap-3">
    {viewing ? <div className="order-last flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
      {draft.model && <PromptModel model={draft.model} provider={gatewayModel?.providers?.[0]} />}
      {Object.entries({ ...JSON.parse(draft.advanced), ...Object.fromEntries(numericParams.filter(({ key }) => draft.params[key]).map(({ key }) => [key, draft.params[key]])) }).map(([key, value]) => <span key={key} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{key}: {typeof value === "string" ? value : JSON.stringify(value)}</span>)}
    </div> : <details className="order-last" open={modelOpen} onToggle={(event) => setModelOpen(event.currentTarget.open)}>
    <summary className="w-fit cursor-pointer text-[13px] text-muted-foreground">Model &amp; parameters{draft.model && ` · ${draft.model}`}</summary>
    <div className="grid gap-2 py-2 sm:grid-cols-3 xl:grid-cols-[minmax(0,2.4fr)_repeat(3,minmax(0,1fr))]">
      <label className={`${labelClass} sm:col-span-3 xl:col-span-1`}>Model
        <span className="flex items-center gap-2">
        {draft.model && <PromptModel model={draft.model} provider={gatewayModel?.providers?.[0]} logoOnly />}
        <select className={`${selectClass} min-w-0 flex-1`} value={draft.model} disabled={disabled} onChange={(event) => onChange({ ...draft, model: event.target.value })}>
          <ModelOptions model={draft.model} models={models} />
        </select>
        </span>
      </label>
      {numericParams.map(({ key, label, min, max, step }) => {
        const value = draft.params[key];
        const restriction = parameterRestriction(gatewayModel, key, value);
        const hint = `${parameterHint}-${key}`;
        return <div className="min-w-0" key={key}>
          <label className={labelClass}>{label}
            <Input type="number" className={controlClass} placeholder="Default" min={min} max={max} step={step} value={value}
              readOnly={disabled || (!!restriction && value === "")} aria-describedby={restriction ? hint : undefined}
              aria-invalid={!!restriction && value !== ""}
              onChange={(event) => onChange({ ...draft, params: { ...draft.params, [key]: event.target.value } })} />
          </label>
          {restriction && <p id={hint} className={`mt-1 text-xs ${value ? "text-destructive" : "text-muted-foreground"}`}>{restriction}{value ? ". Clear this field before saving." : "."}</p>}
          {key === "max_tokens" && value && Number(value) < 128 && <p className="mt-1 text-xs text-muted-foreground">A low token budget can truncate or leave the response empty, especially on reasoning models.</p>}
        </div>;
      })}
      <details className="col-span-full">
        <summary className={`w-fit cursor-pointer rounded-sm text-xs font-medium text-muted-foreground ${actionClass}`}>Additional parameters</summary>
        <label className={`${labelClass} mt-2`}>Additional parameters
          <Textarea className={`font-mono text-xs ${controlClass}`} value={draft.advanced} readOnly={disabled} spellCheck={false}
            onChange={(event) => onChange({ ...draft, advanced: event.target.value })} />
        </label>
      </details>
    </div>
    </details>}
    <div className="flex flex-wrap items-center gap-1.5">
        {draft.prompts.map(({ name }, current) => <Button key={current} type="button" size="sm" className="h-7 font-mono" variant={current === index ? "secondary" : "ghost"} aria-pressed={current === index} onClick={() => setSelected(current)}>{name || "New prompt"}</Button>)}
        {!viewing && !disabled && <Button size="sm" variant="ghost" type="button" onClick={() => {
          onChange({ ...draft, prompts: [...draft.prompts, emptyPrompt()] });
          setSelected(draft.prompts.length);
        }}>Add prompt</Button>}
    </div>
    {prompt && <>
        <TemplateEditor prompt={prompt} disabled={disabled} viewing={viewing} onChange={(template) => changePrompt({ template })} />
        <VariableChips key={index} prompt={prompt} disabled={disabled} viewing={viewing} onChange={(variables) => changePrompt({ variables })} />
        {!viewing && !!warnings.length && <ul className="text-xs text-destructive" aria-live="polite">
          {warnings.map((warning, index) => <li key={index}>{warning}</li>)}
        </ul>}
        {(!viewing || prompt.schema) && <details>
          <summary className="w-fit cursor-pointer text-[13px] text-muted-foreground">{viewing ? "Output schema" : "Prompt settings"}</summary>
        {!viewing && <div className="flex items-end justify-between gap-2 py-2">
          <label className={labelClass}>Prompt name
            <Input value={prompt.name} onChange={(event) => changePrompt({ name: event.target.value })} readOnly={disabled} className={`font-mono ${controlClass}`} />
          </label>
          {!disabled && draft.prompts.length > 1 && <Button variant="ghost" size="sm" type="button" className={actionClass} onClick={() => onChange({ ...draft, prompts: draft.prompts.filter((_, current) => current !== index) })}>Remove prompt</Button>}
        </div>}
          <label className={`${labelClass} py-2`}>Output JSON schema
            <Textarea className={`font-mono text-xs ${controlClass}`} value={prompt.schema} onChange={(event) => changePrompt({ schema: event.target.value })} readOnly={viewing || disabled} spellCheck={false} />
          </label>
        </details>}
    </>}
  </div>;
}
