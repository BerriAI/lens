"use client";

import { useState } from "react";
import { Button } from "../../ui/button";
import { Textarea } from "../../ui/textarea";
import { ModelOptions, actionClass, controlClass, labelClass, selectClass } from "./AgentConfigFields";
import { formatConfig, type ChatMessage, type ChatReply } from "./agentConfig";

type Turn = { user: ChatMessage; reply: ChatReply };
type Change = { field: string; before?: unknown; after?: unknown };

function changeValue(value: unknown, marker: string) {
  return value == null ? "Not set" : `${marker} ${typeof value === "string" ? value : formatConfig(value)}`;
}

export function ConfigChanges({ changes }: { changes: readonly Change[] }) {
  return changes.length ? <div className="grid min-w-0 gap-2" aria-label="Configuration diff">
    <div className="grid grid-cols-2 gap-2 px-2 text-xs font-medium text-muted-foreground"><span>Before</span><span>After</span></div>
    {changes.map(({ field, before, after }) => <div key={field} className="min-w-0 space-y-1 border-t p-2">
      <div className="break-all font-mono text-xs">{field}</div>
      <div className="grid grid-cols-2 gap-2">
        <pre className="min-w-0 whitespace-pre-wrap break-words rounded bg-destructive/10 p-2 text-xs">{changeValue(before, "−")}</pre>
        <pre className="min-w-0 whitespace-pre-wrap break-words rounded bg-success/10 p-2 text-xs">{changeValue(after, "+")}</pre>
      </div>
    </div>)}
  </div> : <p className="text-sm text-muted-foreground">No changes.</p>;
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

export function AgentConfigChat({ models, busy, disabled, empty, onSend }: {
  models: readonly string[];
  busy: boolean;
  disabled: boolean;
  empty: boolean;
  onSend: (model: string, messages: ChatMessage[]) => Promise<ChatReply>;
}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [chosenModel, setChosenModel] = useState("");
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const model = chosenModel || models[0] || "";
  const starter = "Create a config from the prompt in my latest trace";

  async function send(content: string) {
    const user: ChatMessage = { role: "user", content: content.trim() };
    if (!user.content || busy || disabled || !model) return;
    setError("");
    setPending(user.content);
    try {
      const history = turns.slice(-10).flatMap((turn): ChatMessage[] => [turn.user, { role: "assistant", content: turn.reply.message }]);
      const reply = await onSend(model, [...history, user]);
      setTurns([...turns, { user, reply }]);
      setText("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending("");
    }
  }

  return <section className="lens-panel grid min-w-0 content-start gap-3 p-4 sm:p-5" aria-label="Draft assistant">
    <div className="flex flex-wrap items-end justify-between gap-2">
      <div>
        <h3 className="text-sm font-semibold">Draft assistant</h3>
        <p className="text-xs text-muted-foreground">Chat to edit the draft. Save and promote changes separately.</p>
      </div>
      <label className={labelClass}>Assistant model
        <select className={`${selectClass} focus-visible:outline-2 disabled:opacity-60 active:bg-muted`} value={model} disabled={busy || disabled} onChange={(event) => setChosenModel(event.target.value)}>
          <ModelOptions model={model} models={models} />
        </select>
      </label>
    </div>
    <div role="log" aria-label="Configuration conversation" className="grid max-h-[33rem] min-w-0 content-start gap-3 overflow-y-auto border-y py-3">
      {!turns.length && !pending && <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{empty ? "Start with prompt management: import a prompt from a trace or describe the prompts and settings you need." : "Ask to change a prompt, model, or setting. You can ask the assistant to check recent traces and findings first."}</p>
        {empty && <Button type="button" variant="outline" size="sm" className={`max-w-full whitespace-normal ${actionClass}`} disabled={busy || disabled || !model} onClick={() => setText(starter)}>{starter}</Button>}
      </div>}
      {turns.map(({ user, reply }, index) => <div key={index} className="grid min-w-0 gap-2">
        <p className="justify-self-end whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 text-sm">{user.content}</p>
        {reply.steps.map((step, stepIndex) => <div key={stepIndex} className="grid min-w-0 gap-1 border-l-2 border-border pl-3">
          <p className="text-sm font-medium">{toolLabels[step.tool] ?? "Unknown tool"}</p>
          {step.detail && <p className="break-words text-xs text-muted-foreground">{step.detail}</p>}
          {!!step.changes.length && <ConfigChanges changes={step.changes} />}
        </div>)}
        <p className="whitespace-pre-wrap break-words text-sm">{reply.message}</p>
      </div>)}
      {pending && <div className="space-y-2">
        <p className="whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 text-sm">{pending}</p>
        <p role="status" className="text-sm text-muted-foreground">Working on the draft…</p>
      </div>}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); void send(text); }}>
      <label className={labelClass}>Message
        <Textarea className={controlClass} value={text} maxLength={1024} placeholder="What would you like to change?" readOnly={busy} onChange={(event) => setText(event.target.value)} />
      </label>
      <Button type="submit" size="sm" className={`justify-self-end ${actionClass}`} disabled={busy || disabled || !model || !text.trim()}>Send</Button>
    </form>
  </section>;
}
