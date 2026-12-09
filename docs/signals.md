# Configure signals

A signal flags a condition in a trace. You configure it once for both Developer and Internal views. A rule compares a recorded value, such as duration or tool calls, with a condition. A model signal asks a question about trace content, such as whether a tool response contains a prompt injection. Model signals also appear in **Traces**

Open **Signals** in either view to see each signal and its matches. In demo data, select the match beside **Prompt injection** and open the trace to see the tool response that triggered it. Lens evaluates enabled signals across eligible agents in the workspace. To inspect matches for one agent, open **Traces** in Developer view and select the agent. This filters the trace list. Evaluation and Slack delivery keep their workspace scope. Model signal counts cover the latest 500 results for the current questions and judge, using the current match conditions. Failed or partial evaluations do not establish that a trace is clear. Admin viewers can read activity, and proxy administrators can change rules, model signals and Slack delivery

Signals and Slack work in standalone Lens. An optional Gateway can provide traces and judge models. A Signal about a provider error or fallback can only match if the relevant attempt is present in the captured trace. An uncaptured or still-running request is not ruled out by an empty dashboard

Signals read every page and preserve each step's full captured content. The evaluation provider's context window still applies; a provider failure is recorded as a failed attempt

Signals use a Decisions API evaluation model by default. A chat model configured for analysis can judge traces instead, which helps when traces are longer than your evaluation model accepts. See [Use a chat model as the judge](#use-a-chat-model-as-the-judge)

For optional help from your coding agent, copy the [provider setup prompt](setup-with-agent.md#enable-investigations-signals-or-eval-judging) and specify signals

## Add a rule

In **Signals > Configure signals > Rules**, choose **Add rule**, then **Run duration** or **Model error**. For a duration rule, enter a whole number of minutes. Choose **Save rules**. Rules use recorded timing and error status, require no evaluation model, and make no inference requests

Run duration and model error rules apply to runs started after the rule was enabled, across all agents and teams. Duration means the elapsed time between the first span and the latest received span's end, not the sum of individual call durations. Lens raises an alert only when that duration is greater than the threshold. Model errors require an error status on a model span; tool errors do not trigger that rule

Lens checks received telemetry periodically. Streaming spans can reveal a long run before it finishes. If the integration sends spans only on completion, the alert arrives after that telemetry is received. A silent run with no new spans cannot establish that the duration threshold was exceeded

Each rule raises one alert per run. The dashboard combines rule alerts with model signals. Open an alert to see its measured duration or error, then choose **Open trace** to inspect the relevant span. Disabling a rule stops new matches and keeps its alert history. Changing a duration threshold applies the new threshold to new runs

Enabled duration and model error rules also use your existing **Slack notifications** connection. You can configure Slack with rules alone; no model is required. Rule counts include the latest 500 rule alerts detected in the last 24 hours, separately from the latest 500 model evaluation results

For a tool-call, step-error or token threshold, select **Multiple step errors** or **Tool-heavy run** under **Add rule**, choose a field and minimum, then **Save signal**. Its match count uses the selected users and date range. Select **View traces** to inspect those matches

## Connect a LiteLLM gateway

Set these environment variables on the Lens service and restart it:

```dotenv
LENS_GATEWAY_API_BASE=https://your-gateway.example.com
LENS_GATEWAY_API_KEY=<gateway-virtual-key>
```

Lens fetches the models accessible to this key from the gateway's `/model_group/info` endpoint. Open **Settings**, check the gateway connection, and refresh its models whenever the gateway configuration changes. The key stays on the server

In **Signals > Configure signals > Model signals**, choose a discovered model under **Evaluation model** and save your questions. Models reported with `mode: decisions` or the legacy `mode: evaluation` appear in this selector; Lens sends their requests through the gateway's `/v1/decisions` endpoint using the exact model alias. Ordinary chat models are available for analysis when the gateway supplies valid pricing and output-token limits

Discovered analysis models start each call with an output allowance of 16,384 tokens (or their smaller supported limit) and raise it only after a cut-off response, while retaining their full context capacity for input checks and budget accounting

An unsuccessful refresh shows the connection error and keeps the last usable models. Lens then retries on its own, starting after 2 seconds and backing off to once a minute, until the gateway returns usable models. A successful refresh replaces the discovered list. Explicit `LENS_ANALYSIS_MODELS` and `LENS_EVALUATION_MODELS` remain available and take precedence over a discovered alias with the same name

These API connection variables are separate from `LENS_GATEWAY_URL`, which tells Lens which analysis endpoint is the gateway. Signal calls name the agent `lens-signals` in their `User-Agent`, and Lens does not run signals on traces from that agent

## Add an evaluation provider

Supply a TypeSafe API key as `TYPESAFE_API_KEY` to the Lens service, then set:

```sh
export LENS_EVALUATION_MODELS='[{"name":"signals","model":"typesafe/jev-latest","provider":"typesafe","api_key_env":"TYPESAFE_API_KEY"}]'
```

For the bundled Compose deployment, add the settings to `deploy/lens/.env`, without `export`:

```dotenv
TYPESAFE_API_KEY=<your-provider-key>
LENS_EVALUATION_MODELS='[{"name":"signals","model":"typesafe/jev-latest","provider":"typesafe","api_key_env":"TYPESAFE_API_KEY"}]'
```

Replace `<your-provider-key>` with the key from your provider account. Keep the environment file private. Apply the change from the repository root:

```sh
docker compose -f deploy/lens/compose.yaml up -d --wait
```

Open **Signals > Configure signals > Model signals**, choose `signals`, select the questions to evaluate and save. Run your agent and open its trace to check the resulting flags. Provider calls can incur charges and include captured trace content

Expand a signal to set its evaluation model. Leave the model unset to use the one under **Defaults for signals**. For a custom signal, choose an answer type:

- **Yes/No** checks whether one condition applies. It flags a run at or above its match threshold, which defaults to 95% for new configurations. Built-in signals use this type
- **Choice** picks one of 2–20 options. Check **Alert when answer is** next to any option that should flag a run. In the API, `answer.alert_on` lists those options
- **Score** rates the run against 2–10 ordered levels. The first level is 0. Lens weights each level index by its probability, so a five-level score can be 3.2 out of 4. Set either or both inclusive alert bounds in `answer.alert_on` using `min` and `max`. For example, `{"max": 1}` flags scores at or below 1

Choice options and score levels must be unique after trimming and contain 1–80 characters each. Leaving all choice options unchecked or both score bounds blank means no alerts. Traces still show the recorded answers, with matching answers highlighted. Check known matching and non-matching traces with your judge before enabling Slack delivery

Saved-signal filters in reports and investigations, quoted evidence, and exporting a signal as a LiteLLM guardrail are yes/no only. Profiles filters use flags and can include all three types

Lens evaluates signals that share a model together. Selecting different models sends the trace to each of those models and can increase provider costs. Changing a threshold, alert options, or score bounds updates flags from saved answers without sending the trace again

Saved questions and thresholds do not change on upgrade. To adopt a revised built-in question, remove the previous question, select the built-in again, and save. When writing a custom question, ask for one observable condition and say which near misses to exclude

![Manual signal editor with a sample refund question and the default match threshold](screenshots/signal-tuning/manual-editor.png)

Click a signal in the trace list or run header to open the step containing its supporting text. Lens highlights the exact captured passage as a **Flagged excerpt**, so you can inspect what the classifier used to locate the issue

Evidence selection starts alongside yes/no classification in the same Decisions request. Lens keeps the yes/no score and adds a separate question over identified passages, including a no-evidence option. That evidence question contains at most 255 options. For more than 254 passages, Lens asks the model to choose a range, then narrows only the selected ranges until it identifies individual passages. Later passages remain selectable. Large traces can require additional model calls, sharing the original 60-second inference deadline. If a later evidence lookup fails, Lens keeps the completed scores and any passages already found. Lens accepts only passages from the trace content supplied to the model

Signals inspect bounded excerpts, so a highlighted passage is a location to investigate rather than proof of a root cause. Captured text can differ from rendered Markdown or JSON; Lens shows the original excerpt without inventing line numbers for the formatted output. Older classifications and results without a usable passage show an evidence-unavailable message

## Tune a signal from your traces

Open **Tune from traces** in **Signals > Configure signals > Model signals**. Name the signal, set its answer type and select **Choose traces**. You can also tune an existing signal from its editor. Tuning uses a configured chat model to write the question and an evaluation or chat model to judge it

For example, name a Yes/No signal *Customer requests a refund*. Label a request to reverse a charge **Yes** and a question about the refund policy **No**. Review one trace at a time or use **Select traces** to label a group together. For Choice and Score signals, each trace card shows every configured option or level in order. Pick one to advance, or choose **Undo** to change your last label

Long messages show the beginning and end of the recorded preview. Select **Show more** to read the rest of that preview or **Open trace** to inspect the captured steps

![A sample support trace with Refund request, Policy question and Refund status as the three choices](screenshots/signal-tuning/choices.png)

Choose **Tune signal**. The writer receives the labeled examples. The judge evaluates each proposed question against the captured traces without their labels. Lens tries up to three questions, fits a Yes/No cutoff within the supported range, and shows the best result. An unverified trace has no usable judgment. Open a disagreement to inspect the original trace, or choose **Try fresh traces** to test the same question and cutoff on new examples

![Tuning results for four sample traces, with the fitted cutoff and the generated refund question](screenshots/signal-tuning/results.png)

Choose **Save signal** to apply the tested question and match settings. To turn a saved Yes/No signal into a request guardrail, open its editor in the Gateway dashboard and choose **Export as guardrail**. Export requires a supported Decisions model. You can test the guardrail in the Gateway before attaching it to traffic

## Use a chat model as the judge

Decisions models are fast and cheap, but their input window is small for long, tool-heavy runs. When a trace does not fit, Lens first drops evidence selection and then shortens steps, so the part that shows the failure can be cut. A long-context chat model reads the whole trace instead

Any model available for analysis can be the judge. Configure it as described in [Configure analysis models](analysis.md), then choose it in **Signals > Configure signals > Model signals**. Chat models are listed after the System 1 models and are marked **Chat judge**. Chat judges support the same answer types and alert conditions

Lens sends the judge the same labeled trace content and questions in one request and asks for every score and supporting excerpt at once. It accepts only scores between 0 and 1 and excerpts that were part of the request. A trace that is still too long for the chat model is reduced the same way as for a Decisions model, and the result is marked partial. A reply Lens cannot use, such as one cut off at the output limit, fails that trace until the trace or the signal configuration changes, so a long trace is not sent again every half hour

Choosing a chat model is a cost decision. Every trace is sent in full to that model, so a 250,000 token trace costs 250,000 input tokens per classification, and a trace is classified again when it grows. Signals have no spending limit of their own. Pick a model whose input price suits your trace volume and use the spending controls of your provider or gateway key. A chat judge gets up to four minutes per trace instead of one

A chat score is the model's own estimate. It is not calibrated like a Decisions score, so check a few flagged and unflagged traces before relying on a threshold

## Use a compatible connection

Lens also accepts `perplexity`, `openrouter`, `cloudflare`, `strands_decider`, and `decisions_compatible` provider configurations. Use a model that supports the provider's Decisions API. Cloudflare and Strands require `api_base`; compatible connections need the base URL reachable from Lens

For a compatible Decisions service:

```sh
export LENS_EVALUATION_MODELS='[{"name":"signals","model":"your-evaluation-model","provider":"decisions_compatible","api_base":"https://evaluations.example.com/v1","api_key_env":"EVALUATION_API_KEY"}]'
```

Replace the model and API base with those from your service, and supply `EVALUATION_API_KEY` through your secret configuration. Do not configure an ordinary chat-completions endpoint as a Decisions endpoint. To judge with a chat model, add it as an analysis model instead

## Send alerts to Slack

Enable and save a rule, or save your model and questions under **Model signals**, then choose **Slack notifications**. An administrator can connect one Slack channel. All enabled rules are included; choose which model signals to include

Create an incoming webhook in your [Slack app settings](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/): enable **Incoming Webhooks**, choose **Add New Webhook to Workspace**, and select the channel. Paste the resulting URL into **Slack webhook URL** in Lens. The URL contains a secret; keep it out of source control and shared messages

Select the signals, choose **Send test alert**, and check the Slack channel. A successful test does not enable alerts. Choose **Save alert settings** with **Enable Slack notifications** checked to start receiving matches

Alert links open the standalone Lens UI at `/ui/` on `LENS_PUBLIC_URL` by default. To open Lens inside the Gateway instead, set `LENS_SIGNAL_ALERTS_UI_URL` on the Lens service to the full page URL, for example `https://gateway.example.com/ui/lens/`, and restart Lens. This changes alert links only; recipients still need permission to view the trace

Model alerts use each signal's match conditions across all agents and teams. Each message includes the alert, its measured result or model answer, and a link to the trace, without captured prompts or responses. Inspect the trace to confirm a detection. A prompt injection signal reports a model judgment after classification; it does not block the original request

Only traces started after alerts are enabled are eligible. Lens records each signal and trace once, so later trace updates do not normally repeat an alert. Changing the webhook or re-enabling alerts starts a new activation window and skips queued alerts from the previous window. Uncheck **Enable Slack notifications** and save to pause delivery while keeping the connection

Lens retries rate limits and server failures up to six attempts. Timeouts and interrupted delivery are marked unconfirmed instead of being blindly resent, so check the channel when that status appears. A message accepted before a server failure can still be repeated on retry. An in-flight message may finish after alerts are paused. The latest delivery status appears under alert settings

The webhook is encrypted in Lens storage and is never returned by the settings API. After rotating `LENS_ADMIN_TOKEN`, re-enter the webhook because the stored connection uses that token to derive its encryption key. Slack incoming webhooks, including GovSlack, are supported. Grafana and Splunk destinations are not implemented

## Resolve setup problems

If the model does not appear, confirm that the Lens process received `LENS_EVALUATION_MODELS` and its named credential, then restart it and refresh Settings. An invalid deployment configuration fails at startup rather than silently disabling evaluation

If Lens cannot load signal settings, check the service and ClickHouse logs. A failed settings request does not establish that the evaluation model is missing

If a trace is unflagged, inspect the configured questions and alert conditions, confirm that the trace has captured content, and check the service logs for provider failures. An unflagged trace is not proof that every question was successfully evaluated

Provider outages, rate limits, and timeouts pause new work for the same signal configuration across workers. The pause starts at one minute and doubles after repeated failures, up to 30 minutes; a longer provider `Retry-After` is honored. Requests already in flight can finish, and a successful recovery resets the pause. Invalid-request and request-size refusals (HTTP 400, 413, or 422) are not retried for an unchanged trace and configuration. Those refusals and incomplete model answers do not start a shared pause. Correct the request or change the signal configuration before retrying permanently refused traces. Authentication and endpoint failures use the shared cooldown so workers can recover after their provider configuration is repaired
