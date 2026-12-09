"use client";

import { useEffect, useRef, useState } from "react";
import { MessagesSquare } from "lucide-react";
import { Button } from "../../ui/button";
import { Textarea } from "../../ui/textarea";
import { Markdown } from "../traces/detail/content/Markdown";
import { ModelOptions, actionClass, controlClass, labelClass, selectClass } from "./AgentConfigFields";
import { formatConfig, type ChatMessage, type ChatReply } from "./agentConfig";
import { PromptTable, promptCell, promptRow } from "./PromptTable";

type Turn = { user: ChatMessage; reply: ChatReply; undo: () => void };
type Change = { field: string; before?: unknown; after?: unknown };

function changeValue(value: unknown, marker: string) {
  return value == null ? "Not set" : `${marker} ${typeof value === "string" ? value : formatConfig(value)}`;
}

export function ConfigChanges({ changes }: { changes: readonly Change[] }) {
  return changes.length ? <div className="min-w-0" aria-label="Before and after changes">
    <PromptTable columns={["Before", "After"]} className="table-fixed">
      {changes.map(({ field, before, after }) => <ChangeRows key={field} field={field} before={before} after={after} />)}
    </PromptTable>
  </div> : <p className="text-sm text-muted-foreground">No changes.</p>;
}

function ChangeRows({ field, before, after }: Change) {
  return <>
    <tr className={promptRow}><th scope="row" colSpan={2} className={`${promptCell} break-all text-left font-mono text-xs`}>{field}</th></tr>
    <tr className={promptRow}>
      <td className={`${promptCell} align-top ${before == null ? "" : "bg-destructive/10"}`}><pre className="whitespace-pre-wrap break-words font-mono text-xs">{changeValue(before, "−")}</pre></td>
      <td className={`${promptCell} align-top ${after == null ? "" : "bg-success/10"}`}><pre className="whitespace-pre-wrap break-words font-mono text-xs">{changeValue(after, "+")}</pre></td>
    </tr>
  </>;
}

const toolLabels: Record<string, string> = {
  set_model: "Set model",
  set_parameters: "Update runtime parameters",
  set_prompt: "Write prompt",
  rename_prompt: "Rename prompt",
  remove_prompt: "Remove prompt",
  set_variable: "Set typed variable",
  remove_variable: "Remove variable",
  set_output_schema: "Set output schema",
  read_context: "Read trace context",
  import_trace_prompt: "Import trace prompt",
};

export function AgentConfigChat({ models, busy, disabled, empty, linked, onSend }: {
  models: readonly string[];
  busy: boolean;
  disabled: boolean;
  empty: boolean;
  linked: boolean;
  onSend: (model: string, messages: ChatMessage[]) => Promise<Pick<Turn, "reply" | "undo">>;
}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [chosenModel, setChosenModel] = useState("");
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const conversation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const log = conversation.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [turns, pending]);
  const model = chosenModel || models[0] || "";
  const starter = "Create a config from the prompt in my latest trace";

  async function send(content: string) {
    const user: ChatMessage = { role: "user", content: content.trim() };
    if (!user.content || busy || disabled || !model) return;
    setError("");
    setPending(user.content);
    try {
      const history = turns.slice(-10).flatMap((turn): ChatMessage[] => [turn.user, { role: "assistant", content: turn.reply.message }]);
      const result = await onSend(model, [...history, user]);
      setTurns([...turns, { user, ...result }]);
      setText("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending("");
    }
  }

  return <section className="lens-panel flex min-h-0 min-w-0 flex-col" aria-label="Draft assistant">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
      <div>
        <h3 className="flex items-center gap-2 text-sm font-semibold"><MessagesSquare aria-hidden className="size-4 text-muted-foreground" />Draft assistant</h3>
        <p className="text-xs text-muted-foreground">Chat to edit the draft. Save and promote changes separately.</p>
      </div>
      <label className={labelClass}>Assistant model
        <select className={`${selectClass} focus-visible:outline-2 disabled:opacity-60 active:bg-muted`} value={model} disabled={busy || disabled} onChange={(event) => setChosenModel(event.target.value)}>
          <ModelOptions model={model} models={models} />
        </select>
      </label>
    </div>
    <div ref={conversation} role="log" aria-label="Draft conversation" className="grid max-h-[33rem] min-h-28 min-w-0 flex-1 content-start gap-2 overflow-y-auto px-3 py-2 lg:max-h-none lg:min-h-0">
      {!turns.length && !pending && <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{empty && linked ? "Import a prompt from a recent trace, or tell the assistant what you want your agent to do." : "Ask to change a prompt, model, or setting."}{!empty && linked && " You can ask the assistant to check recent traces and findings first."}</p>
        {empty && linked && <Button type="button" variant="outline" size="sm" className={`max-w-full whitespace-normal ${actionClass}`} disabled={busy || disabled || !model} onClick={() => setText(starter)}>{starter}</Button>}
      </div>}
      {turns.map(({ user, reply, undo }, index) => <div key={index} className="grid min-w-0 gap-2">
        <p className="justify-self-end whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 text-sm">{user.content}</p>
        {reply.steps.map((step, stepIndex) => <div key={stepIndex} className="grid min-w-0 gap-1.5 rounded-md border border-border bg-muted/20 p-2">
          <p className="text-xs font-medium text-muted-foreground">{toolLabels[step.tool] ?? "Unknown tool"}</p>
          {step.detail && <p className="break-words text-xs text-muted-foreground">{step.detail}</p>}
          {!!step.changes.length && <ConfigChanges changes={step.changes} />}
        </div>)}
        <Markdown className="break-words text-sm" text={reply.message} />
        {reply.steps.some((step) => step.changes.length > 0) && <Button type="button" variant="outline" size="sm" className="justify-self-start" disabled={busy || disabled} onClick={() => { undo(); setTurns(turns.slice(0, index)); }}>
          {index === turns.length - 1 ? "Undo turn" : "Undo from this turn"}
        </Button>}
      </div>)}
      {pending && <div className="space-y-2">
        <p className="whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 text-sm">{pending}</p>
        <p role="status" className="text-sm text-muted-foreground">Working on the draft…</p>
      </div>}
    </div>
    {error && <p role="alert" className="px-3 text-sm text-destructive">{error}</p>}
    <form className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-2 border-t border-border px-3 py-2" onSubmit={(event) => { event.preventDefault(); void send(text); }}>
      <label className={labelClass}>Message
        <Textarea className={controlClass} value={text} maxLength={1024} placeholder="What would you like to change?" readOnly={busy} onChange={(event) => setText(event.target.value)} />
      </label>
      <Button type="submit" size="sm" variant="secondary" className={actionClass} disabled={busy || disabled || !model || !text.trim()}>Send</Button>
    </form>
  </section>;
}
