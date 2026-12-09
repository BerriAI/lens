"use client";

import { useState } from "react";
import { Button } from "../../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import type { Config } from "./agentConfig";

const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const pyValue = (value: string | number | boolean) => typeof value === "boolean" ? (value ? "True" : "False") : JSON.stringify(value);

export function promptSnippets(name: string, config: Config) {
  const variables = Object.fromEntries(Object.entries(config.prompts.system?.variables ?? {}).map(([key, spec]) => [key,
    spec.type === "enum" ? spec.values[0] ?? "" :
      spec.type === "int" ? 3 : spec.type === "float" ? 0.5 : spec.type === "bool" ? true : "example",
  ]));
  const metadata = { lens_prompt: name, lens_prompt_variables: variables };
  const pyVariables = "{" + Object.entries(variables).map(([key, value]) => `${JSON.stringify(key)}: ${pyValue(value)}`).join(", ") + "}";
  const pyMetadata = `metadata = {
    "lens_prompt": ${JSON.stringify(name)},
    "lens_prompt_variables": ${pyVariables},
}`;
  const model = JSON.stringify(config.model);
  const routedModel = JSON.stringify("openai/" + config.model);
  const message = { role: "user", content: "Can you help me with my request?" };
  const messages = JSON.stringify([message]);
  const pythonEnv = `base_url = os.environ["LITELLM_PROXY_API_BASE"].rstrip("/") + "/v1"
api_key = os.environ["LITELLM_PROXY_API_KEY"]`;
  const snippets: { name: string; install?: string; note?: string; code: string }[] = [
    { name: "OpenAI Python", install: "pip install openai", code: `import os
from openai import OpenAI

${pythonEnv}
client = OpenAI(base_url=base_url, api_key=api_key)
${pyMetadata}
response = client.chat.completions.create(
    model=${model},
    messages=${messages},
    extra_body={"metadata": metadata},
)
print(response.choices[0].message.content)` },
    { name: "OpenAI TS", install: "npm install openai", code: `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: process.env.LITELLM_PROXY_API_BASE!.replace(/\\/$/, "") + "/v1",
  apiKey: process.env.LITELLM_PROXY_API_KEY!,
});
const response = await client.post<OpenAI.Chat.ChatCompletion>("/chat/completions", {
  body: {
    model: ${model},
    messages: ${messages},
    metadata: ${JSON.stringify(metadata)},
  },
});
console.log(response.choices[0].message.content);` },
    { name: "LiteLLM SDK", install: "pip install litellm", code: `import os
import litellm

${pythonEnv}
${pyMetadata}
response = litellm.completion(
    model=${routedModel},
    api_base=base_url,
    api_key=api_key,
    messages=${messages},
    extra_body={"metadata": metadata},
)
print(response.choices[0].message.content)` },
    { name: "LangGraph", install: "pip install langgraph langchain-litellm", code: `import os
from langchain_litellm import ChatLiteLLM
from langgraph.graph import END, START, MessagesState, StateGraph

${pythonEnv}
${pyMetadata}
model = ChatLiteLLM(
    model=${routedModel}, api_base=base_url, api_key=api_key,
).bind(extra_body={"metadata": metadata})

def answer(state: MessagesState):
    return {"messages": [model.invoke(state["messages"])]}

builder = StateGraph(MessagesState)
builder.add_node("answer", answer)
builder.add_edge(START, "answer")
builder.add_edge("answer", END)
result = builder.compile().invoke({"messages": ${messages}})
print(result["messages"][-1].content)` },
    { name: "Claude Agent SDK", install: "pip install claude-agent-sdk litellm", note: "Claude Agent SDK uses the Anthropic Messages API. This example fetches and renders the production config before starting the agent. Select a Claude model in Lens.", code: `import asyncio
import os
import litellm
from claude_agent_sdk import ClaudeAgentOptions, ResultMessage, query

async def main():
    config = await litellm.aget_agent_config(name=${JSON.stringify(name)})
    variables = ${pyVariables}
    options = ClaudeAgentOptions(
        model=config.model,
        system_prompt=config.prompt("system").render(**variables),
        tools=[],
        env={
            "ANTHROPIC_BASE_URL": os.environ["LITELLM_PROXY_API_BASE"],
            "ANTHROPIC_AUTH_TOKEN": os.environ["LITELLM_PROXY_API_KEY"],
            "ANTHROPIC_CUSTOM_HEADERS": (
                f"x-litellm-lens-config-id: {config.id}\\n"
                f"x-litellm-lens-config-version: {config.version}"
            ),
        },
    )
    async for event in query(prompt=${JSON.stringify(message.content)}, options=options):
        if isinstance(event, ResultMessage):
            if event.is_error:
                raise RuntimeError(event.result)
            print(event.result)

asyncio.run(main())` },
    { name: "curl", code: `curl --fail-with-body "${"$" + "{LITELLM_PROXY_API_BASE%/}"}/v1/chat/completions" \\
  -H "Authorization: Bearer $LITELLM_PROXY_API_KEY" \\
  -H "Content-Type: application/json" \\
  --data-raw ${quote(JSON.stringify({ model: config.model, messages: [message], metadata }, null, 2))}` },
  ];
  return snippets;
}

export function PromptCode({ name, config }: { name: string; config: Config }) {
  const [open, setOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const snippets = promptSnippets(name, config);
  return <>
    <Button size="sm" variant="outline" onClick={() => { setCopyStatus(""); setOpen(true); }}>Use in code</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-3xl">
        <DialogTitle>Use {name} in code</DialogTitle>
        <DialogDescription>Set <code>LITELLM_PROXY_API_BASE</code> to your gateway URL without <code>/v1</code>, and <code>LITELLM_PROXY_API_KEY</code> to a key in this prompt’s team. These examples use the production version.</DialogDescription>
        <a
          href="https://docs.litellm.ai/docs/proxy/lens/prompt-management"
          target="_blank"
          rel="noopener noreferrer"
          className="text-sm text-primary underline underline-offset-4"
        >
          Prompt Management quickstart
        </a>
        <Tabs defaultValue="OpenAI Python" onValueChange={() => setCopyStatus("")}>
          <TabsList aria-label="Code examples" className="h-auto flex-wrap">
            {snippets.map(({ name }) => <TabsTrigger key={name} value={name}>{name}</TabsTrigger>)}
          </TabsList>
          {snippets.map(({ name, install, note, code }) => <TabsContent key={name} value={name} className="min-w-0 space-y-2">
            {note && <p className="text-muted-foreground">{note}</p>}
            {install && <p className="font-mono text-xs text-muted-foreground">{install}</p>}
            <pre className="overflow-x-auto rounded-md bg-muted/65 p-3 font-mono text-[13px]"><code>{code}</code></pre>
            <Button size="sm" variant="outline" onClick={() => {
              void navigator.clipboard.writeText(code).then(() => setCopyStatus("Copied"), () => setCopyStatus("Could not copy. Select the code above to copy it."));
            }}>Copy snippet</Button>
            <span role="status" className="ml-2 text-xs text-muted-foreground">{copyStatus}</span>
          </TabsContent>)}
        </Tabs>
      </DialogContent>
    </Dialog>
  </>;
}
