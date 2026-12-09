"use client";

import { ArrowLeft, FileText, GitCompare, Plus, Search, Trash2 } from "lucide-react";
import { Fragment, useState } from "react";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, NUMERIC_CELL_CLASS } from "../../ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { Textarea } from "../../ui/textarea";
import { StateMessage } from "../../shared/StateMessage";
import { cn } from "../../../lib/cva.config";
import { browserDemoStorage, readDemoState, writeDemoState } from "../data/demo/storage";
import { usePromptRoute } from "../route";
import { agentConfigLabel } from "../agents/agentConfig";
import { LensPageHeader } from "../ui/LensPageHeader";
import { demoPrompts } from "./demo";
import {
  PRODUCTION,
  LATEST,
  bodyText,
  configError,
  diffLines,
  latest,
  variables,
  withLabel,
  withVersion,
  type Prompt,
  type PromptBody,
  type PromptDraft,
  type PromptMessage,
  type PromptVersion,
} from "./prompts";

const AUTHOR = "Alex Morgan";
const ago = (then: number, now: number) => {
  const hours = Math.round((now - then) / 3_600_000);
  if (hours < 1) return "just now";
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
};

function Label({ name }: { name: string }) {
  return (
    <Badge
      variant={name === PRODUCTION ? "default" : name === LATEST ? "secondary" : "outline"}
      className="font-mono text-[11px]"
    >
      {name}
    </Badge>
  );
}

export function PromptsView() {
  const route = usePromptRoute();
  const [now] = useState(() => Date.now());
  const [prompts, setPrompts] = useState<Prompt[]>(
    () => (readDemoState(browserDemoStorage(), "prompts") as Prompt[] | null) ?? demoPrompts(now),
  );
  const save = (next: Prompt[]) => {
    setPrompts(next);
    writeDemoState(browserDemoStorage(), "prompts", next);
  };
  const prompt = prompts.find(({ name }) => name === route.prompt);
  const replace = (next: Prompt) => save(prompts.map((item) => (item.name === next.name ? next : item)));
  return (
    <section aria-label={agentConfigLabel} className="flex w-full min-w-0 flex-1 flex-col">
      {route.prompt_view === "new" ? (
        <PromptEditor
          title="New prompt"
          taken={prompts.map(({ name }) => name)}
          onCancel={() => route.set({ prompt_view: null })}
          onSave={(name, draft) => {
            save([withVersion({ name, tags: [], versions: [] }, draft, AUTHOR, Date.now()), ...prompts]);
            route.set({ prompt: name, prompt_view: null, prompt_version: null });
          }}
        />
      ) : prompt && route.prompt_view === "edit" ? (
        <PromptEditor
          title={`New version of ${prompt.name}`}
          base={prompt.versions.find(({ version }) => version === route.prompt_version) ?? latest(prompt)}
          name={prompt.name}
          onCancel={() => route.set({ prompt_view: null })}
          onSave={(_, draft) => {
            const next = withVersion(prompt, draft, AUTHOR, Date.now());
            replace(next);
            route.set({ prompt_view: null, prompt_version: latest(next).version });
          }}
        />
      ) : prompt ? (
        <PromptDetail
          prompt={prompt}
          now={now}
          onChange={replace}
          onDelete={() => {
            save(prompts.filter((item) => item !== prompt));
            route.set({ prompt: null, prompt_version: null });
          }}
        />
      ) : (
        <PromptList prompts={prompts} now={now} />
      )}
    </section>
  );
}

function PromptList({ prompts, now }: { prompts: Prompt[]; now: number }) {
  const route = usePromptRoute();
  const [query, setQuery] = useState("");
  const shown = prompts.filter(({ name, tags }) => (name + " " + tags.join(" ")).toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <>
      <LensPageHeader
        page="prompts"
        title={agentConfigLabel}
        description="Version prompts and choose which version each environment serves"
        actions={
          <Button size="sm" onClick={() => route.set({ prompt_view: "new" })}>
            <Plus aria-hidden /> New prompt
          </Button>
        }
      />
      <div className="lens-page-body flex min-h-0 flex-1 flex-col gap-3">
        <div className="relative max-w-xs">
          <Search size={14} aria-hidden className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Search prompts"
            placeholder="Search prompts"
            className="h-8 pl-8"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        {shown.length === 0 ? (
          <StateMessage
            role="status"
            icon={<FileText className="size-5" />}
            title={prompts.length ? "No prompts match" : "No prompts yet"}
            description={prompts.length ? "Try a different search." : "Create a prompt to version it and serve it to your agents."}
          />
        ) : (
          <div className="rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead className={NUMERIC_CELL_CLASS}>Versions</TableHead>
                  <TableHead>Production</TableHead>
                  <TableHead className={NUMERIC_CELL_CLASS}>Linked traces</TableHead>
                  <TableHead>Last updated</TableHead>
                  <TableHead>Tags</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((prompt) => {
                  const head = latest(prompt);
                  const production = prompt.versions.find(({ labels }) => labels.includes(PRODUCTION));
                  return (
                    <TableRow key={prompt.name}>
                      <TableCell>
                        <button
                          type="button"
                          className="font-medium hover:underline"
                          onClick={() => route.set({ prompt: prompt.name, prompt_version: null })}
                        >
                          {prompt.name}
                        </button>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{head.body.type === "chat" ? "Chat" : "Text"}</TableCell>
                      <TableCell className={NUMERIC_CELL_CLASS}>{prompt.versions.length}</TableCell>
                      <TableCell>
                        {production ? (
                          <span className="font-mono text-xs">v{production.version}</span>
                        ) : (
                          <span className="text-muted-foreground">Not set</span>
                        )}
                      </TableCell>
                      <TableCell className={NUMERIC_CELL_CLASS}>
                        {prompt.versions.reduce((sum, { traces }) => sum + traces, 0).toLocaleString()}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{ago(head.created, now)}</TableCell>
                      <TableCell>
                        <span className="flex gap-1">
                          {prompt.tags.map((tag) => (
                            <Badge key={tag} variant="outline">
                              {tag}
                            </Badge>
                          ))}
                        </span>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </>
  );
}

function Highlighted({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\{\{\s*[A-Za-z_][\w.]*\s*\}\})/g).map((part, index) =>
        index % 2 ? (
          <mark key={index} className="rounded bg-info/15 px-0.5 text-info">
            {part}
          </mark>
        ) : (
          <Fragment key={index}>{part}</Fragment>
        ),
      )}
    </>
  );
}

function Body({ body }: { body: PromptBody }) {
  const block = "whitespace-pre-wrap rounded-md border bg-muted/40 p-3 font-mono text-[13px] leading-6";
  if (body.type === "text")
    return (
      <pre className={block}>
        <Highlighted text={body.text} />
      </pre>
    );
  return (
    <ol className="space-y-3">
      {body.messages.map((message, index) => (
        <li key={index}>
          <p className="mb-1 text-xs font-medium capitalize text-muted-foreground">{message.role}</p>
          <pre className={block}>
            <Highlighted text={message.content} />
          </pre>
        </li>
      ))}
    </ol>
  );
}

function PromptDetail({
  prompt,
  now,
  onChange,
  onDelete,
}: {
  prompt: Prompt;
  now: number;
  onChange: (next: Prompt) => void;
  onDelete: () => void;
}) {
  const route = usePromptRoute();
  const [compare, setCompare] = useState(false);
  const [labelling, setLabelling] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const selected = prompt.versions.find(({ version }) => version === route.prompt_version) ?? latest(prompt);
  const previous = prompt.versions.find(({ version }) => version === selected.version - 1);
  const names = variables(selected.body);
  const pin = selected.labels.includes(PRODUCTION) ? PRODUCTION : selected.labels.includes(LATEST) ? LATEST : null;
  const sdkRef = pin ? `label="${pin}"` : `version=${selected.version}`;
  const queryRef = pin ? `label=${pin}` : `version=${selected.version}`;
  return (
    <>
      <LensPageHeader
        page="prompts"
        title={prompt.name}
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={() => route.set({ prompt: null, prompt_version: null })}>
              <ArrowLeft aria-hidden /> {agentConfigLabel}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setConfirmDelete(true)}>
              <Trash2 aria-hidden /> Delete
            </Button>
            <Button size="sm" onClick={() => route.set({ prompt_view: "edit", prompt_version: selected.version })}>
              <Plus aria-hidden /> New version
            </Button>
          </>
        }
      />
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Versions" className="w-64 shrink-0 overflow-y-auto border-r p-3">
          <h2 className="mb-2 px-1 text-sm font-semibold">{prompt.name}</h2>
          <ol className="space-y-1">
            {[...prompt.versions].reverse().map((item) => (
              <li key={item.version}>
                <button
                  type="button"
                  aria-current={item === selected || undefined}
                  onClick={() => route.set({ prompt_version: item.version })}
                  className={cn("w-full rounded-md p-2 text-left hover:bg-muted", item === selected && "bg-muted")}
                >
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs font-semibold">v{item.version}</span>
                    {item.labels.map((name) => (
                      <Label key={name} name={name} />
                    ))}
                  </span>
                  <span className="mt-1 block truncate text-xs">{item.message || "No commit message"}</span>
                  <span className="block text-xs text-muted-foreground">
                    {item.author}, {ago(item.created, now)}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </nav>
        <div className="min-w-0 flex-1 overflow-y-auto p-[var(--lens-page-gutter)]">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h3 className="font-mono text-sm font-semibold">Version {selected.version}</h3>
            {selected.labels.map((name) => (
              <Label key={name} name={name} />
            ))}
            <span className="ml-auto flex gap-2">
              {previous && (
                <Button variant="outline" size="sm" aria-pressed={compare} onClick={() => setCompare(!compare)}>
                  <GitCompare aria-hidden /> {compare ? "Hide changes" : `Compare with v${previous.version}`}
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => setLabelling(true)}>
                Edit labels
              </Button>
              {!selected.labels.includes(PRODUCTION) && (
                <Button size="sm" onClick={() => onChange(withLabel(prompt, selected.version, PRODUCTION, true))}>
                  Promote to production
                </Button>
              )}
            </span>
          </div>
          <Tabs value={route.prompt_tab} onValueChange={(value) => route.set({ prompt_tab: value as typeof route.prompt_tab })}>
            <TabsList>
              <TabsTrigger value="prompt">Prompt</TabsTrigger>
              <TabsTrigger value="config">Config</TabsTrigger>
              <TabsTrigger value="traces">Linked traces</TabsTrigger>
              <TabsTrigger value="use">Use prompt</TabsTrigger>
            </TabsList>
            <TabsContent value="prompt" className="space-y-4 pt-3">
              {compare && previous ? (
                <pre aria-label={`Changes from version ${previous.version}`} className="rounded-md border font-mono text-[13px] leading-6">
                  {diffLines(bodyText(previous.body), bodyText(selected.body)).map((line, index) => (
                    <span
                      key={index}
                      className={cn(
                        "block whitespace-pre-wrap px-3",
                        line.kind === "added" && "bg-success/15",
                        line.kind === "removed" && "bg-destructive/10 line-through",
                      )}
                    >
                      {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
                      {line.text}
                    </span>
                  ))}
                </pre>
              ) : (
                <Body body={selected.body} />
              )}
              <div>
                <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">Variables</h4>
                {names.length ? (
                  <span className="flex flex-wrap gap-1.5">
                    {names.map((name) => (
                      <Badge key={name} variant="outline" className="font-mono">
                        {name}
                      </Badge>
                    ))}
                  </span>
                ) : (
                  <p className="text-sm text-muted-foreground">This version has no variables.</p>
                )}
              </div>
            </TabsContent>
            <TabsContent value="config" className="pt-3">
              <pre className="rounded-md border bg-muted/40 p-3 font-mono text-[13px] leading-6">{selected.config || "{}"}</pre>
            </TabsContent>
            <TabsContent value="traces" className="space-y-3 pt-3">
              <p className="text-sm">
                <span className="font-semibold tabular-nums">{selected.traces.toLocaleString()}</span>{" "}
                <span className="text-muted-foreground">traces used version {selected.version}</span>
              </p>
              <div className="rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Version</TableHead>
                      <TableHead className={NUMERIC_CELL_CLASS}>Traces</TableHead>
                      <TableHead className={NUMERIC_CELL_CLASS}>Median latency</TableHead>
                      <TableHead className={NUMERIC_CELL_CLASS}>Avg cost</TableHead>
                      <TableHead className={NUMERIC_CELL_CLASS}>Signals fired</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...prompt.versions].reverse().map((item) => (
                      <TableRow key={item.version}>
                        <TableCell className="font-mono text-xs">v{item.version}</TableCell>
                        <TableCell className={NUMERIC_CELL_CLASS}>{item.traces.toLocaleString()}</TableCell>
                        <TableCell className={NUMERIC_CELL_CLASS}>{item.traces ? `${(0.9 + item.version * 0.21).toFixed(2)}s` : "-"}</TableCell>
                        <TableCell className={NUMERIC_CELL_CLASS}>{item.traces ? `$${(0.0031 + item.version * 0.0004).toFixed(4)}` : "-"}</TableCell>
                        <TableCell className={NUMERIC_CELL_CLASS}>{item.traces ? `${Math.max(0.4, 3.1 - item.version * 0.9).toFixed(1)}%` : "-"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </TabsContent>
            <TabsContent value="use" className="space-y-3 pt-3">
              <p className="text-sm text-muted-foreground">
                Fetch by label so a promotion takes effect without a deploy. Traces record the prompt name and version.
              </p>
              <pre className="overflow-x-auto rounded-md border bg-muted/40 p-3 font-mono text-[13px] leading-6">
                {`from lens import get_prompt

prompt = get_prompt("${prompt.name}", ${sdkRef})
messages = prompt.compile(${names.map((name) => `${name}=...`).join(", ")})

response = client.chat.completions.create(
    messages=messages,
    **prompt.config,
    metadata={"lens_prompt": prompt.ref},
)`}
              </pre>
              <pre className="overflow-x-auto rounded-md border bg-muted/40 p-3 font-mono text-[13px] leading-6">
                {`curl "$LENS_URL/lens/prompts/${encodeURIComponent(prompt.name)}?${queryRef}" \\
  -H "Authorization: Bearer $LENS_API_KEY"`}
              </pre>
            </TabsContent>
          </Tabs>
        </div>
      </div>
      {labelling && (
        <LabelDialog
          version={selected}
          onClose={() => setLabelling(false)}
          onToggle={(name, on) => onChange(withLabel(prompt, selected.version, name, on))}
        />
      )}
      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {prompt.name}</DialogTitle>
            <DialogDescription>
              This deletes all {prompt.versions.length} versions. Agents that fetch this prompt will get an error.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={onDelete}>
              Delete prompt
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function LabelDialog({
  version,
  onClose,
  onToggle,
}: {
  version: PromptVersion;
  onClose: () => void;
  onToggle: (name: string, on: boolean) => void;
}) {
  const [custom, setCustom] = useState("");
  const names = [...new Set([PRODUCTION, "staging", ...version.labels.filter((name) => name !== LATEST)])];
  const name = custom.trim().toLowerCase();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Labels for version {version.version}</DialogTitle>
          <DialogDescription>
            A label points at one version. Moving it here removes it from the version that had it. latest always follows the newest version.
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-2">
          {names.map((item) => (
            <li key={item} className="flex items-center justify-between">
              <label htmlFor={`label-${item}`} className="font-mono text-sm">
                {item}
              </label>
              <Switch id={`label-${item}`} checked={version.labels.includes(item)} onCheckedChange={(on) => onToggle(item, on)} />
            </li>
          ))}
        </ul>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (/^[a-z0-9][a-z0-9_-]*$/.test(name) && name !== LATEST) {
              onToggle(name, true);
              setCustom("");
            }
          }}
        >
          <Input aria-label="New label" placeholder="New label, for example canary" value={custom} onChange={(event) => setCustom(event.target.value)} />
          <Button type="submit" variant="outline">
            Add
          </Button>
        </form>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const ROLES: PromptMessage["role"][] = ["system", "user", "assistant"];
const FIELD = "mb-1 block text-xs font-medium text-muted-foreground";

function PromptEditor({
  title,
  name: fixedName,
  base,
  taken = [],
  onCancel,
  onSave,
}: {
  title: string;
  name?: string;
  base?: PromptVersion;
  taken?: string[];
  onCancel: () => void;
  onSave: (name: string, draft: PromptDraft) => void;
}) {
  const [name, setName] = useState(fixedName ?? "");
  const [type, setType] = useState<PromptBody["type"]>(base?.body.type ?? "chat");
  const [text, setText] = useState(base?.body.type === "text" ? base.body.text : "");
  const [messages, setMessages] = useState<PromptMessage[]>(
    base?.body.type === "chat"
      ? base.body.messages
      : [
          { role: "system", content: "" },
          { role: "user", content: "" },
        ],
  );
  const [config, setConfig] = useState(base?.config ?? '{\n  "model": "gpt-6-luna"\n}');
  const [message, setMessage] = useState("");
  const [production, setProduction] = useState(false);
  const body: PromptBody = type === "text" ? { type, text } : { type, messages };
  const nameError = fixedName
    ? null
    : !name.trim()
      ? "Enter a name"
      : taken.includes(name.trim())
        ? "A prompt with this name exists"
        : null;
  const invalidConfig = configError(config);
  const empty = !bodyText(body).replace(/^(system|user|assistant):$/gm, "").trim();
  const names = variables(body);
  const edit = (index: number, change: Partial<PromptMessage>) =>
    setMessages(messages.map((item, at) => (at === index ? { ...item, ...change } : item)));
  return (
    <>
      <LensPageHeader
        page="prompts"
        title={title}
        actions={
          <>
            <Button variant="outline" size="sm" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!!nameError || !!invalidConfig || empty}
              onClick={() => onSave(name.trim(), { body, config, message: message.trim(), production })}
            >
              {fixedName ? "Save new version" : "Create prompt"}
            </Button>
          </>
        }
      />
      <div className="lens-page-body grid min-h-0 flex-1 gap-6 overflow-y-auto lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="space-y-4">
          <h2 className="text-sm font-semibold">{title}</h2>
          {!fixedName && (
            <div>
              <label htmlFor="prompt-name" className={FIELD}>
                Name
              </label>
              <Input
                id="prompt-name"
                placeholder="support/triage"
                value={name}
                onChange={(event) => setName(event.target.value)}
                aria-describedby="prompt-name-hint"
              />
              <p id="prompt-name-hint" className="mt-1 text-xs text-muted-foreground">
                Use / to group prompts into folders.
              </p>
            </div>
          )}
          {!base && (
            <div role="radiogroup" aria-label="Prompt type" className="inline-flex rounded-md bg-muted p-0.5">
              {(["chat", "text"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={type === value}
                  onClick={() => setType(value)}
                  className={cn(
                    "h-7 rounded-[5px] px-3 text-[13px] font-medium capitalize text-muted-foreground",
                    type === value && "bg-background text-foreground shadow-sm",
                  )}
                >
                  {value}
                </button>
              ))}
            </div>
          )}
          {type === "text" ? (
            <div>
              <label htmlFor="prompt-text" className={FIELD}>
                Prompt
              </label>
              <Textarea
                id="prompt-text"
                rows={10}
                className="font-mono text-[13px]"
                placeholder="Write the prompt. Use {{variable}} for values filled in at run time."
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
            </div>
          ) : (
            <div className="space-y-3">
              {messages.map((item, index) => (
                <div key={index} className="rounded-md border p-3">
                  <div className="mb-2 flex items-center justify-between">
                    <select
                      aria-label={`Message ${index + 1} role`}
                      className="rounded-md border bg-background px-2 py-1 text-xs capitalize"
                      value={item.role}
                      onChange={(event) => edit(index, { role: event.target.value as PromptMessage["role"] })}
                    >
                      {ROLES.map((role) => (
                        <option key={role} value={role}>
                          {role}
                        </option>
                      ))}
                    </select>
                    {messages.length > 1 && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove message ${index + 1}`}
                        onClick={() => setMessages(messages.filter((_, at) => at !== index))}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    )}
                  </div>
                  <Textarea
                    aria-label={`Message ${index + 1} content`}
                    rows={4}
                    className="font-mono text-[13px]"
                    placeholder="Use {{variable}} for values filled in at run time."
                    value={item.content}
                    onChange={(event) => edit(index, { content: event.target.value })}
                  />
                </div>
              ))}
              <Button variant="outline" size="sm" onClick={() => setMessages([...messages, { role: "user", content: "" }])}>
                <Plus aria-hidden /> Add message
              </Button>
            </div>
          )}
        </div>
        <div className="space-y-4">
          <div>
            <h3 className={FIELD}>Variables</h3>
            {names.length ? (
              <span className="flex flex-wrap gap-1.5">
                {names.map((item) => (
                  <Badge key={item} variant="outline" className="font-mono">
                    {item}
                  </Badge>
                ))}
              </span>
            ) : (
              <p className="text-sm text-muted-foreground">None yet</p>
            )}
          </div>
          <div>
            <label htmlFor="prompt-config" className={FIELD}>
              Config
            </label>
            <Textarea
              id="prompt-config"
              rows={6}
              className="font-mono text-[13px]"
              value={config}
              aria-invalid={!!invalidConfig}
              onChange={(event) => setConfig(event.target.value)}
            />
            {invalidConfig && (
              <p role="alert" className="mt-1 text-xs text-destructive">
                {invalidConfig}
              </p>
            )}
          </div>
          <div>
            <label htmlFor="prompt-message" className={FIELD}>
              Commit message
            </label>
            <Input id="prompt-message" placeholder="What changed" value={message} onChange={(event) => setMessage(event.target.value)} />
          </div>
          <div className="flex items-center justify-between rounded-md border p-3">
            <label htmlFor="prompt-production" className="text-sm">
              Serve this version in production
            </label>
            <Switch id="prompt-production" checked={production} onCheckedChange={setProduction} />
          </div>
        </div>
      </div>
    </>
  );
}
