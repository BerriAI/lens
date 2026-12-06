# External agent usage prototype

The worker routes are off unless `LENS_EXTERNAL_USAGE_PROTOTYPE=1`. Use an isolated local Lens instance and ClickHouse database. Set `OPENAI_ADMIN_KEY` for the OpenAI Platform organization costs read and `XAI_API_KEY` for the authenticated xAI model-list read. Keep both in the worker environment. Neither connector runs inference or modifies a vendor account

Set `LENS_EXTERNAL_USAGE_RECEIVER_PORT` to the port of a local HTTP receiver. Lens only sends to `127.0.0.1:<port>/threshold`. For a local demo, start a receiver that logs each POST independently and returns 204:

```sh
node -e 'require("node:http").createServer((req,res) => {
  if (req.method !== "POST" || req.url !== "/threshold") return res.writeHead(404).end();
  req.resume();
  req.on("end", () => { console.log(req.headers["idempotency-key"]); res.writeHead(204).end(); });
}).listen(4199,"127.0.0.1")'
```

Sign in as a local Lens admin. Choose **External usage prototype** in the workspace header or under **Connectors** in developer view, then click **Sync usage**. Without a Grok Bot export token, Lens replays a simulated protobuf export. For a repeat sync in the same UTC period, expect one delivery for the Grok Bot fixture's finished routine and one for the OpenAI budget threshold, with no additional entries on the repeat. The OpenAI demo threshold is half the first positive measured total for the past seven closed UTC days and stays fixed for that period. An ambiguous send is not automatically retried

### Grok Bot Enterprise OTLP

The fixture stays simulated. For a future approved Enterprise test, set a dedicated `LENS_EXTERNAL_USAGE_GROK_TOKEN` to disable fixture replay and enable ingest. Use `/lens/external-usage/grok` as the destination base path (with HTTPS at the ingress) and send the token as an Authorization bearer header. The exporter appends `/v1/logs` and `/v1/metrics`. Lens expects OTLP/HTTP binary protobuf. Enable `model_usage` and `grok_bot_agent_actions` only. See [Transport and scope](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#transport-and-scope) and [Families](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#families)

- [Cost usage](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#cursorcostusage): Lens sums positive USD deltas with `cursor.api.status=success`, excluding provisional aborted deltas and points whose status is missing or uncertain. Without qualifying points the total is unknown. The estimate is partial, not an invoice, and a BYOK metric excludes provider spend. Metrics have no Bot or usage-event ID. The team-level Grok Bot report includes the current UTC day as well as the past seven closed days
- [Common log attributes](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#common-log-attributes) and [Identity and joins](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#identity-and-joins): Lens deduplicates logs by `cursor.event.id`, groups on `cursor.team.id`, and preserves `cursor.conversation.id` and `cursor.grok_bot.turn.id` as Bot and turn correlation keys. [API corrections](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#cursorapicorrection) remove matching requests and errors by `cursor.usage_event.id` within a team, in either arrival order. Corrections carry no amount and cannot revise an aggregate cost delta. Use the billing-items export for invoice reconciliation
- [Tool results](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#cursorgrok_bottool_result): the heatmap counts builtin tool result events by `cursor.tool.name`, team and UTC day. It does not infer task purpose or cover MCP calls. [Routine runs](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#cursorgrok_botroutine_run): the routine outcome sends one local notification per event ID. `success` follows the vendor definition and can include a turn paused for the user
- [Conversation content](https://docs.grok.com/build/agents-window/enterprise/opentelemetry-export/wire#conversation-content) is discarded. The prototype stores only allowlisted identifiers, numeric values and coded metadata, never prompts, responses, tool arguments, shell text, URLs or other free text

The Dots fixture illustrates documented daily `DOTS` activity counts, not a validated vendor wire schema. The [Dots admin guide](https://learn.chatgpt.com/docs/enterprise/dots-admin-guide#monitor-usage) documents Analytics and Compliance APIs, not an OTLP export for native Dots. xAI reports an authenticated probe rather than measured spend. No source combines subscription usage with API charges
