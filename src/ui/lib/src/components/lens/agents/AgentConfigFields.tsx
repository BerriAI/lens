"use client";

import { useId, useRef, useState, type ReactNode } from "react";
import { Braces, FilePenLine, SlidersHorizontal, TableProperties } from "lucide-react";
import { PromptModel } from "./PromptModel";
import { PromptCard } from "./PromptCard";
import { parameterRestriction, type GatewayModel } from "./agentConfig";
import { PromptTable, promptCell, promptRow } from "./PromptTable";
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

function TemplateEditor({ prompt, disabled, onChange }: { prompt: PromptDraft; disabled: boolean; onChange: (value: string) => void }) {
  const mirror = useRef<HTMLPreElement>(null);
  const layout = "font-mono text-sm leading-5 [overflow-wrap:anywhere] whitespace-pre-wrap p-2";
  return <label className={labelClass}>Template
    <span className="relative block rounded-md bg-muted/20">
      <pre ref={mirror} aria-hidden className={`pointer-events-none absolute inset-0 overflow-hidden rounded-md border border-transparent ${layout}`}>
        {prompt.template.split(templateToken).map((part, index) =>
          index % 2 ? <mark className="rounded bg-primary/10 text-primary" key={index}>{part}</mark> : part)}
        {"\n"}
      </pre>
      <textarea className={`relative block min-h-24 w-full resize-y rounded-md border bg-transparent text-transparent caret-foreground selection:bg-primary/25 ${controlClass} ${layout}`}
        value={prompt.template} onChange={(event) => onChange(event.target.value)} readOnly={disabled}
        spellCheck={false} placeholder="Write instructions with {{variables}}" onScroll={(event) => {
          if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
        }} />
    </span>
  </label>;
}

function VariableTable({ prompt, disabled, onChange, children }: { prompt: PromptDraft; disabled: boolean; onChange: (rows: VariableDraft[]) => void; children?: ReactNode }) {
  const rows = prompt.variables;
  const update = (index: number, patch: Partial<VariableDraft>) =>
    onChange(rows.map((row, current) => current === index ? { ...row, ...patch } : row));
  return <PromptCard icon={TableProperties} title="Variables" actions={!disabled && <Button type="button" size="sm" variant="outline" className={actionClass} onClick={() => onChange([...rows, { name: "", type: "str", values: "" }])}>Add variable</Button>}>
    {rows.length ? <PromptTable inset={false} className="min-w-[440px]" columns={["Name", "Type", "Enum values", "Required", ""]}>
        {rows.map((row, index) => <tr className={promptRow} key={index}>
          <td className={promptCell}><Input aria-label={`Variable ${index + 1} name`} value={row.name} placeholder="name" onChange={(event) => update(index, { name: event.target.value })} readOnly={disabled} className={`font-mono ${controlClass}`} /></td>
          <td className={promptCell}><select aria-label={`Variable ${index + 1} type`} className={selectClass} value={row.type} disabled={disabled}
            onChange={(event) => { const type = variableTypes.find((item) => item === event.target.value); if (type) update(index, { type }); }}>
            {variableTypes.map((type) => <option key={type}>{type}</option>)}
          </select></td>
          <td className={promptCell}>{row.type === "enum" ? <Textarea aria-label={`Variable ${index + 1} enum values`} value={row.values} placeholder="One value per line" className={`min-h-12 font-mono text-xs ${controlClass}`} readOnly={disabled} onChange={(event) => update(index, { values: event.target.value })} /> : <span className={caption}>None</span>}</td>
          <td className={promptCell}><input type="checkbox" className="size-4 accent-primary focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60" aria-label={`Variable ${index + 1} required`} checked={row.required !== false} disabled={disabled} onChange={(event) => update(index, { required: event.target.checked })} /></td>
          <td className={`${promptCell} text-right`}>{!disabled && <Button type="button" size="sm" variant="ghost" className={actionClass} aria-label={`Remove variable ${index + 1}`} onClick={() => onChange(rows.filter((_, current) => current !== index))}>Remove</Button>}</td>
        </tr>)}
    </PromptTable> : <p className={`px-3 py-2 ${caption}`}>Declare variables to supply typed values at runtime.</p>}
    {children}
  </PromptCard>;
}

export function AgentConfigFields({ draft, disabled, models, gatewayModel, onChange }: { draft: Draft; disabled: boolean; models: readonly string[]; gatewayModel?: GatewayModel; onChange: (draft: Draft) => void }) {
  const parameterHint = useId();
  const [selected, setSelected] = useState(0);
  const index = Math.min(selected, draft.prompts.length - 1);
  const prompt = draft.prompts[index];
  const changePrompt = (patch: Partial<PromptDraft>) => onChange({
    ...draft, prompts: draft.prompts.map((value, current) => current === index ? { ...value, ...patch } : value),
  });
  const warnings = prompt ? promptWarnings(prompt) : [];
  return <div className="grid min-w-0 gap-2">
    <div className="order-last"><PromptCard icon={SlidersHorizontal} title="Model & parameters">
    <div className="grid gap-2 px-3 py-2 sm:grid-cols-3 xl:grid-cols-[minmax(0,2.4fr)_repeat(3,minmax(0,1fr))]">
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
        <summary className={`w-fit cursor-pointer rounded-sm text-xs font-medium text-muted-foreground ${actionClass}`}>Advanced JSON</summary>
        <label className={`${labelClass} mt-2`}>Additional parameters
          <Textarea className={`font-mono text-xs ${controlClass}`} value={draft.advanced} readOnly={disabled} spellCheck={false}
            onChange={(event) => onChange({ ...draft, advanced: event.target.value })} />
        </label>
      </details>
    </div>
    </PromptCard></div>
    <PromptCard icon={FilePenLine} title="Prompts" actions={!disabled && <Button size="sm" variant="outline" type="button" className={actionClass} onClick={() => {
          onChange({ ...draft, prompts: [...draft.prompts, emptyPrompt()] });
          setSelected(draft.prompts.length);
        }}>Add prompt</Button>}>
      <div className="grid gap-2 px-3 py-2">
      <div className="flex w-fit flex-wrap gap-0.5 rounded-full border bg-muted/40 p-0.5 [&_button]:rounded-full">
        {draft.prompts.map(({ name }, current) => <Button key={current} type="button" size="sm" className={`h-6 ${actionClass}`} variant={current === index ? "secondary" : "ghost"} aria-pressed={current === index} onClick={() => setSelected(current)}>{name || "New prompt"}</Button>)}
      </div>
      {prompt && <div className="grid gap-2">
        <div className="flex items-end justify-between gap-2">
          <label className={labelClass}>Prompt name
            <Input value={prompt.name} onChange={(event) => changePrompt({ name: event.target.value })} readOnly={disabled} className={`font-mono ${controlClass}`} />
          </label>
          {!disabled && draft.prompts.length > 1 && <Button variant="ghost" size="sm" type="button" className={actionClass} onClick={() => onChange({ ...draft, prompts: draft.prompts.filter((_, current) => current !== index) })}>Remove prompt</Button>}
        </div>
        <TemplateEditor prompt={prompt} disabled={disabled} onChange={(template) => changePrompt({ template })} />
      </div>}
      </div>
    </PromptCard>
    {prompt && <>
        <VariableTable prompt={prompt} disabled={disabled} onChange={(variables) => changePrompt({ variables })}>
        {!!warnings.length && <ul className="border-t border-border px-3 py-2 text-xs text-destructive" aria-live="polite">
          {warnings.map((warning, index) => <li key={index}>{warning}</li>)}
        </ul>}
        </VariableTable>
        <details className="lens-panel">
          <summary className={`cursor-pointer rounded-md px-3 py-2 text-sm font-semibold ${actionClass}`}>
            <Braces aria-hidden className="mr-2 inline size-4 text-muted-foreground" />Output schema
          </summary>
          <label className={`${labelClass} border-t border-border px-3 py-2`}>Output JSON schema
            <Textarea className={`font-mono text-xs ${controlClass}`} value={prompt.schema} onChange={(event) => changePrompt({ schema: event.target.value })} readOnly={disabled} spellCheck={false} />
          </label>
        </details>
    </>}
  </div>;
}
