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

Sign in as a local Lens admin. Choose **External usage prototype** in the workspace header or under **Connectors** in developer view, then click **Sync usage**. Repeat **Sync usage** for the same UTC period. The receiver should log one event per activated threshold, with no additional entries on the repeat. The OpenAI demo threshold is half the first positive measured total for the past seven closed UTC days, fixed for that period even if the vendor revises costs. The Grok Bot demo threshold is $1. Neither changes vendor budget settings. A failed or interrupted send stays unconfirmed or claimed and is not automatically resent: only the receiver can establish whether an interrupted delivery arrived

Grok Bot billing and tool activity are simulated. The Dots fixture illustrates documented daily `DOTS` activity counts, not a validated vendor wire schema. xAI reports an authenticated probe rather than measured spend. Only the OpenAI costs connector imports real spend. No source combines subscription usage units with API charges, and no connector imports prompts or responses
