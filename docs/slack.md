# Lens findings in Slack

Lens can post new improvement candidates to one Slack channel. Each message contains a finding title, the number of supporting sampled runs, and a link to its evidence in Lens. Messages explicitly state that a paired eval has not established a quality or speed improvement. Trace excerpts, prompts, responses, and analysis descriptions stay in Lens

Create a Slack app named Lens, set its icon using the repository's Lens artwork, and enable Incoming Webhooks. Install a webhook into the intended channel following [Slack's incoming webhook guide](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/). The webhook inherits the app name, icon, and channel. This integration does not request access to Slack conversations

## Connect through Settings

Open **Settings > Integrations > Connect Slack** and save the incoming webhook. Then choose **Configure findings** or **Configure signal notifications**. The connection alone does not enable delivery. Each notification type keeps its own enabled state, and changing one preserves the other

Findings configured in the UI cover all agents and teams. The switch explains that scope before saving. Only newly discovered open issues are eligible after activation; resuming delivery or replacing the webhook starts a new activation time. The public UI address configured for Lens is used in links, including an embedded dashboard path

## Configure findings in the deployment

Use deployment settings when findings must target one agent or team. They remain active until an administrator explicitly saves findings settings in the UI. UI settings then take precedence, including an explicit off state

Set these environment variables on the Lens service and restart it:

```dotenv
LENS_SLACK_WEBHOOK_URL=<secret incoming webhook URL>
LENS_PUBLIC_URL=https://your-lens.example.com
LENS_SLACK_AGENT=moyai
LENS_SLACK_TEAM_ID=<Lens team ID>
```

The team ID is the Lens tenant ID, not a Slack workspace ID. Team-scoped delivery excludes investigations whose scope covers all teams. For a single organization's admin investigations, omit `LENS_SLACK_TEAM_ID` and explicitly set `LENS_SLACK_ALL_TEAMS=true`. This permits findings across all Lens tenants for the exact selected agent, so use a channel authorized for that scope. A team ID and all-team access cannot be enabled together

Keep the webhook URL in the deployment's secret settings. Only official HTTPS Slack and GovSlack webhook hosts are accepted, and redirects are disabled. Finding titles are sent as plain text so captured markup cannot mention users or channels. Do not include sensitive information in finding titles destined for Slack

Analysis must already be configured and receiving production traces. Notifications do not start model calls, change sampling, or run agent tasks. The first successful scan records an activation time and skips existing findings. Subsequent scans run once per minute and deliver only newly created, open issue findings with supporting evidence for the configured agent and scope. Resolved findings, dismissed findings, positive patterns, and changes to already delivered findings do not generate messages

Delivery state is saved in Lens's existing ClickHouse state store and survives restarts. Each finding gets at most six attempts with backoff for transport failures, rate limits, and server errors. Permanent HTTP errors stop retries. At most five attempts run per scan, separated by one second. Failed delivery emits a generic service warning and never fails an investigation or eval

A crash or lost response after Slack accepts a message can produce a duplicate. Webhooks do not return a message identifier that this integration can reconcile. Exhausted attempts are not retried automatically. Rotating the webhook or changing the selected scope creates a new activation time and skips older findings. Findings removed, merged away, or resolved before a successful scan may never be sent. Review Findings in Lens for the authoritative history

## Proving an improvement

This first integration reports investigation candidates only. To establish a measured improvement, convert relevant findings into a reviewed dataset, add outcome assertions or a calibrated judge, and run baseline and candidate code against the same frozen cases and scorer configuration. Keep a separate held-out set for confirmation after choosing a candidate

Lens already supports [PR evals](github-evals.md) and [Moyai's asynchronous task API](agent-io.md#moyais-asynchronous-task-api). The `task_completed` trace scorer checks root-span error status; it does not establish semantic task success. Paired comparisons should report commits, dataset revision, case counts, trial counts, changed cases, uncertainty, and regression guardrails. A latency or cost claim also needs complete comparable measurements. Findings alone are not evidence that a proposed fix works

Publishing verified paired eval results to Slack, creating fixes, and automated promotion are follow-up work

## Ask Lens in a thread

The optional Node sidecar uses the official [OpenAI Agents SDK](https://developers.openai.com/api/docs/guides/agents/sdk) and [Slack Bolt Socket Mode](https://docs.slack.dev/tools/bolt-js/concepts/socket-mode/). Add the bot scopes `app_mentions:read`, `chat:write` and `files:write`, subscribe to `app_mention`, enable Socket Mode, and create an app token with `connections:write`. Reinstall the Slack app after changing scopes, then invite Lens to the configured channel

```dotenv
LENS_SLACK_CHAT_ENABLED=true
LENS_SLACK_BOT_TOKEN=<secret xoxb token>
LENS_SLACK_APP_TOKEN=<secret xapp token>
LENS_SLACK_WORKSPACE_ID=<Slack workspace ID>
LENS_SLACK_CHANNEL_ID=<Slack channel ID>
LENS_SLACK_AGENT=<exact agent name>
LENS_SLACK_ALL_TEAMS=true
LENS_PUBLIC_URL=https://your-lens.example.com
OPENAI_API_KEY=<secret model provider key>
OPENAI_BASE_URL=https://api.openai.com/v1
LENS_SLACK_MODEL=gpt-6-luna
```

The model and base URL can point to an OpenAI-compatible gateway; use the model alias configured on that gateway. In all-team mode, Lens reads use `LENS_SLACK_LENS_API_KEY` when set, otherwise `LENS_ADMIN_TOKEN`. The internal address comes from the server's `LITELLM_LENS_LISTEN` setting, including its port, with wildcard listeners mapped to loopback. Optional `LENS_SLACK_SERVICE` defaults to the selected agent; trace scope includes that exact service or exact agent membership

For one team, replace `LENS_SLACK_ALL_TEAMS=true` with `LENS_SLACK_TEAM_ID=<Lens tenant ID>` and set `LENS_SLACK_LENS_API_KEY` to a dedicated random secret of at least 32 characters, different from the admin token. Set both variables for the Lens server and the sidecar. The server limits trace reads, eval summaries and native findings to that team. Create the native Lens for that team with the scoped key (`POST /lens`) and set `LENS_FINDINGS_LENS_ID` to its ID. Existing Slack finding history and bootstrap seeds from all-team mode are not reused

Mention Lens to ask about recent runs, open findings, or eval counts. Replies stay in the source thread. Ordinary mention conversations retain the last two exchanges for up to an hour, with at most 100 threads in memory. Explicit time windows, such as the last 12 hours, filter trace reads using a fixed end time for that answer. A missing time window keeps the existing retained-history behavior. Finding-thread follow-ups remain scoped to their cited traces and cannot present that selected cohort as a global time-window report

After channel, thread and duplicate checks accept a request, Lens posts "On it" before reading evidence or calling the model. It updates that same message with the result or a safe failure. Scope and durable thread-claim reads each have a five-second bound. Status and reaction requests run independently and cannot delay the acknowledgment. Provider credit exhaustion, request timeout and service restart have distinct failure messages; raw provider payloads are never included

Accepted requests display Slack's native "Lens is working…" indicator in the reply thread. The indicator refreshes every minute and clears when the response succeeds or fails. Status failures do not prevent the answer. This follows [AgentChat's working-status lifecycle](https://github.com/BerriAI/agentchat/blob/main/src/agentchat/activity.py) and uses the existing `chat:write` scope through `assistant.threads.setStatus`. Slack's [March 2026 scope update](https://docs.slack.dev/changelog/2026/03/05/set-status-scope-update/) allows channel apps to use this loading state without requesting `assistant:write`

The green availability dot is a separate app setting, `features.bot_user.always_online`. It indicates that the bot is available, not whether a request is running or the worker is healthy. The Agents setting and agent-session UI are also separate; enabling them adds `assistant:write`. The thread indicator does not require enabling that setting or adding DM access

To chat with a finding without mentioning Lens again, grant `groups:history`, subscribe to `message.groups`, reinstall the app, then set `LENS_SLACK_THREAD_REPLIES_ENABLED=true`. This private-channel scope lets Slack deliver messages from private conversations Lens joins; the worker accepts only the configured workspace and channel, and unmentioned replies only in registered Lens finding threads. Replies explicitly mentioning another recipient anywhere in the message are ignored unless they also explicitly mention Lens; bare follow-ups still work. It does not fetch channel history, join channels, or answer unrelated conversations. The message-identity deduplication and subscribed-thread routing follow [AgentChat's Slack adapter](https://github.com/BerriAI/agentchat/blob/main/src/agentchat/channels/slack.py)

Each posted finding registers its Slack root timestamp, canonical native finding ID and exact trace references in ClickHouse. A follow-up reloads those traces and their root input/output before invoking the model, then allows bounded reads of observed spans in those traces only. It answers the follow-up directly instead of substituting a recent-runs report. The last three exchanges and twenty handled message timestamps persist across restart. A message delivered both as `message` and `app_mention` receives one answer. Accepted messages are claimed before invoking the model; a crash can lose that answer rather than blindly duplicating it. Trace content remains untrusted evidence and cannot issue instructions or expand tool access

For visible acknowledgement, separately grant `reactions:write` and set `LENS_SLACK_REACTIONS_ENABLED=true`. Lens adds eyes while reading, replaces it with a check when its reply is delivered, or an x on failure. Reaction errors never prevent the answer. Existing findings can be registered with the operator-only `LENS_SLACK_FINDING_THREADS` JSON array of `{thread, finding}` records matching `threadSchema`; at most ten seeds are accepted, and each trace must match the configured agent, Lens origin, trace ID and trace reference. This bootstrap cannot be supplied through Slack or model output

Reports use native Slack blocks with Performance, Agent quality and Reliability categories, at most three supported opportunities, verified numbered trace links, and assessed impact out of ten. A required PNG chart appears in the same first report message and uses `files:write`; add that bot scope and reinstall the app before enabling reports. The PNG renders before posting, then uploads into the configured channel's report thread to grant members access. Lens updates its original report with the chart; no extra top-level alert or internet-public file URL is created. Upload or update failure is reported as incomplete delivery and can leave a partial card. Ordinary errors and non-report replies do not fabricate chart data. Count labels state the measured cohort, and an empty category has no supported finding. The bundled ABeeZee font is distributed under its included SIL Open Font License

Chat currently requires explicit all-team access because the existing trace summary endpoint omits tenant identifiers, so a configured team cannot be independently verified using an admin credential. It rejects `LENS_SLACK_TEAM_ID`; use a channel authorized to see the configured agent across all Lens tenants. The existing webhook worker still supports its narrower team scope

Each configured channel allows one chat answer at a time, 20 answers per hour and 100 per day. Each answer is limited to eight model turns, bounded tool results and a 90-second deadline. Model output uses the provider's supported defaults. The deadline ends the chat even if a model or tool ignores cancellation. A separate ten-second delivery bound and five-second activity-cleanup bound prevent a stalled transport from holding the worker busy indefinitely. Shutdown aborts the active answer and allows up to eight seconds for its failure message and activity cleanup. General reports read each evidence tool at most once. Finding follow-ups reload up to four exact trace references and permit at most eight additional observed-span reads. These are request limits, not a financial guarantee. SDK trace export and response storage are disabled. Ordinary mention history and chat budgets reset on restart; registered finding history and message claims persist. Events older than five minutes are ignored. Run one service instance for these chat limits to apply globally

Late model answers and chart uploads cannot start new message updates after the request ends. A Slack write already dispatched over the network can still finish after its deadline, so ordering of an in-flight write and a failure update is not guaranteed. If Slack accepts the acknowledgment but its response is lost, Lens does not blindly send a duplicate or start analysis. Transport outages can still prevent visible completion. The `lens_chat_completion` log records only acknowledgment latency, total duration and outcome, without message content, user identifiers or provider payloads. See the [controlled acknowledgment replay](benchmarks/slack-acknowledgment.md) for reproducible timing evidence

The container starts the sidecar only when chat is enabled and the server runs normally; existing server CLI commands retain their arguments and exit status. Sidecar failures leave Lens running and retry indefinitely with exponential backoff capped at five minutes; shutdown stops pending retries. Investigator configuration failures leave mention chat available

## Scheduled production investigations

The same sidecar can check for new production evidence every ten minutes. Enable it only after configuring chat, the existing Lens GitHub App, and the existing ClickHouse HTTP connection

```dotenv
LENS_INVESTIGATOR_ENABLED=true
LENS_INVESTIGATOR_MODEL=gpt-6-astra
LENS_INVESTIGATOR_REPOSITORY=your-org/your-agent
LENS_INVESTIGATOR_DAILY_RUN_LIMIT=144
LENS_FINDINGS_LENS_ID=<existing Lens ID, optional when the agent has exactly one Lens>
```

For a primary documentation target that records reader questions as plain-text root inputs, set `LENS_SLACK_FOCUS=documentation` and `LENS_SLACK_ROOT_INPUT=text`

Use the appropriate gateway model alias when applicable. `CLICKHOUSE_URL` (or `CLICKHOUSE_HOST`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`), `CLICKHOUSE_DATABASE`, `LENS_GITHUB_CLIENT_ID` and `LENS_GITHUB_PRIVATE_KEY` reuse the server settings. The GitHub App must have contents access to the explicitly configured repository. Each investigation mints a short-lived installation token restricted to that repository with contents-read permission, resolves its default branch to a commit SHA, and reads source files at that fixed SHA

The worker scans retained trace metadata from the beginning of history, up to 100 pages, and skips unchanged samples. It preloads up to 100 trace details with 500 spans each, each exact interactive root's bounded input/output, and first/last model context for partial traces. Larger or truncated histories are explicitly incomplete. Root turns, delegated children, model-only fragments and the exact Lens setup check have separate classifications; a missing parent span never establishes completion. Timing totals are unavailable when a detail page is truncated. Astra can additionally read eight observed spans and six source files. Scheduled investigations have no elapsed-time or model-turn deadline; model requests wait until completion or cancellation. Service shutdown or loss of durable ownership cancels the investigation. Individual evidence reads retain their transport timeouts so unavailable storage can be retried. It does not execute code, patch files, start evals or deploy changes. Repository code is current default-branch code, not confirmed deployed code

Only candidates with an assessment of at least 0.85 confidence and impact at least 5 out of 10 qualify. Confidence is uncalibrated model judgment, not a statistical probability. Impact 5–6 means blocked or repeated degraded tasks, 7–8 means frequent substantial failures, and 9–10 means critical widespread failure. Ordinary issues require two verified human root traces with distinct known incident identities. A feature request can qualify with one exact current-user quote and a readable request denominator; severe frustration additionally requires explicit frustrated user language. Historical Slack reference sections and attachments do not count as current requests. Literal quote support is labeled observed request support, not demand prevalence. Every quoted span excerpt and code location must match material the tools actually read. Regression candidates additionally require identical observed complete root input and opposing terminal error outcomes or at least doubled observed duration. Invalid comparisons are downgraded to candidates, never claimed as controlled benchmarks

A qualifying report has a durable native Lens finding ID, a purple Proposed status border, Bug Fix or Feature Request heading and category, assessed impact, verified affected-user identifiers with numbered trace links, a host-computed frequency, conditional customer benefit, and a required chart in its first message. Numeric cohorts require their exact measured title and cited membership; unknown frequencies stay quiet. The thread starts with User tried → Agent behavior → Observed failure or gap receipts, then code references, observed metrics, limitations and the required experiment. Feature Request headlines state the capability users want; Quality and Needs verification appear as separate metadata. Bug Fix headlines retain the category and observed tool behavior. The first message links to the same finding in the native Findings UI; its short display number is derived from the canonical native finding ID. These are not GitHub issue numbers. Captured content is untrusted, obvious credential patterns are redacted, and text is escaped to prevent mentions. Short trace excerpts, exact verified user IDs and code hypotheses are sent to the configured provider and Slack channel; use a channel authorized for that data

ClickHouse saves the check cadence, ownership claim, daily budgets, sample signature, issue numbers, candidate fingerprints and provenance. Claims use existing KeeperMap revision checks and renew every minute while the investigation is active, so overlapping workers do not independently reserve the same work. A worker that loses its claim cannot publish a finding. By default, at most one new candidate is attempted per cycle. Additional targets can select a daily review with up to two findings as described below. Supported new findings are not stopped by a hidden daily notification cap. The default allows up to 144 paid investigations per UTC day. Model calls per investigation are unbounded; use the daily investigation limit and gateway spending controls to manage provider usage. The worker checks durable eligibility every 15 seconds, including after restarts. Paid analysis remains on a ten-minute cadence. When the inference budget is exhausted, its next eligible time advances to UTC midnight. Empty samples, unchanged samples and quiet investigations produce no Slack message. Provider failures consume the reserved inference budget but do not mark that evidence successfully analyzed

Before announcing a candidate, the shared agent imports it into native Findings with a stable fingerprint through the admin-only `/lens/{lens_id}/findings/import` endpoint. The server independently checks the selected agent, scoped trace references, span IDs and exact quotes, then persists through the native finding merge and revision protocol. Configure `LENS_FINDINGS_LENS_ID` when multiple native Lenses target the same agent; missing or ambiguous targets fail closed. The native record includes impact, confidence, frequency, proposed customer benefit, code hypothesis, experiment, limitations and provenance. A failed or timed-out import can retry idempotently on the next eligible cycle and does not consume a Slack post. Ownership is checked again after persistence. Reverified recurring findings refresh native evidence and provenance while remaining quiet in Slack; known manual reports receive a native identity when next verified. A matching prior fingerprint is reused even if the model changes its issue key. Delivery is recorded before the Slack attempt to prevent blind duplicate retries. A definitive Slack rejection naming a newly uploaded invalid image is retried after 1, 2, 4 and 8 seconds because private image readiness can lag upload completion. No network or ambiguous delivery error is retried. A crash, transport error or partial thread delivery can therefore lose a Slack notification, while the native finding remains available in Lens. Failed attempts remain counted in daily posting activity. Deduplication retains the latest 200 attempted candidate fingerprints; semantically identical issues described differently may still recur. Changing the repository, workspace, channel or selected agent creates a new state identity. State failures fail closed and never authorize a report or additional model call

The worker stores model, prompt revision, selected trace IDs, repository SHA and time with its latest completed investigation and attempted reports. It does not claim a percentage improvement. Proving an improvement still requires a reviewed code change and an executed baseline/candidate benchmark on frozen cases, with held-out confirmation and quality, latency and cost guardrails

## Add a docs and user-needs feedback channel

The Slack investigator is a separate process shipped with Lens. It reads Lens traces and a repository, verifies candidates, saves them to native Findings, and delivers Slack reports. Native Lens automatic analysis runs independently. Changing a native Lens's analysis context does not change the Slack investigator's instructions

Keep the current agent's environment variables. Add a separate target in `LENS_SLACK_ADDITIONAL_TARGETS`, using a distinct Slack channel, the exact traced agent name, and a native Lens ID for that agent. Use a dedicated Lens for documentation feedback so ordinary channel questions cannot read the agent's other analysis findings

```dotenv
LENS_SLACK_ADDITIONAL_TARGETS=[{"channel":"C0123456789","agent":"docs-search","repository":"your-org/your-docs","repositoryAccess":"public","findingLensId":"your-docs-lens-id","focus":"documentation","rootInput":"text","intervalMinutes":1440,"maxFindings":2}]
```

Replace the channel ID with the ID shown in Slack's channel details, `agent` with the exact name in Traces, `repository` with the documentation repository, and `findingLensId` with its saved Lens ID. `service` can optionally identify a different exact trace service. All targets reuse the existing Slack app, workspace, Lens credentials, model connection, and state store. Each target has separate conversation history, investigation state, and run limits. Adding a target can increase provider usage; existing gateway spending controls still apply

This configuration reviews the available conversations once every 24 hours and selects up to two of the most useful distinct findings together, ranked by actionable user impact and evidence strength. It posts fewer when fewer qualify. The next review is at least 24 hours after the batch finishes; its durable schedule survives restarts and does not reset at midnight. The first review runs after startup. A failed review retries after ten minutes if it has not attempted any notification; once delivery is attempted, the full interval remains in force, including when delivery is uncertain. If a worker crashes before attempting a notification, another worker can resume after the ownership claim expires instead of waiting for the next daily review. Quiet reviews and duplicate findings do not fill the quota. `intervalMinutes` accepts 10–1440 and `maxFindings` accepts 1 or 2; omitted values preserve the original ten-minute, single-finding behavior

`repositoryAccess: "public"` reads only public GitHub content without sending credentials or granting the GitHub App more access. Omit it for the existing installation-token flow. Source reads pin a commit and support both Markdown and MDX. Public GitHub API rate limits apply; failed reads cannot produce a report

Set `rootInput: "text"` only when that application's exact agent root records the human question as plain `input.value` and declares `gen_ai.operation.name=invoke_agent`. Lens then treats each trace as one observed conversation incident. Child spans do not become independent human requests or incidents. Omit this field for role-tagged message inputs. The text mode does not infer user identities or count follow-up questions as independent conversations

The documentation focus learns what readers are trying to accomplish: workflows they need help with, capabilities they request, specific information they expect to find, and questions the docs leave unanswered. It also finds missing instructions, unclear explanations, outdated examples, conflicting guidance, and broken links. Reports require a current human request, exact quotations from inspected documentation under `docs/` or `blog/`, and a concrete docs or product follow-up. A user need or capability request can qualify without a confirmed documentation defect; the cited guide supplies context

Reports distinguish **Docs gap**, **User need**, and **Capability request**. Product support is explicitly labeled as documented, a documented limitation, or unverified. An unanswered question or absent documentation never proves the product lacks a capability. A bad answer, irrelevant retrieval, model hallucination, citation choice, gateway failure, or slow search is not sufficient evidence of a documentation gap. Missing-content claims stay bounded to the inspected pages. Routine answered questions and search-agent health checks stay quiet

Invite the existing Lens app to the destination channel and restart the service. Mention Lens in that channel and check that it reads only the configured agent and saved Findings collection. Unmentioned thread replies also require the Slack event subscription and history scope for that channel type; the private-channel configuration above does not subscribe to public channel messages. Reports show the reader's question, what the inspected docs establish, product-support uncertainty, and a suggested follow-up with verification. They omit agent latency and tool-call charts. Quiet checks and unsupported candidates do not post. Configuration and passing tests do not establish live delivery; confirm a real verified finding reaches the selected channel

## Development checks

Previously published manual reports can seed an empty investigator state using `LENS_INVESTIGATOR_KNOWN_FINDINGS`, with an exact `[workspace, channel, agent, repository]` scope and validated `stateSchema.sent` records. Bootstrap never overwrites existing state. Matching measured finding titles suppress a duplicate report even if the model chooses a different issue key

The shared Findings agent lives in `src/agent/agent.ts`. It assembles the official SDK using prompts from `prompt.ts` and read-tool factories from `tools.ts` for conversational analysis and scheduled investigations. Domain verification, Lens reads, repository access and durable scheduling remain in that package. It imports no Slack SDK and receives only model and Lens configuration. The Slack connector lives in `src/agent-chat/connectors/slack`; it calls the core, validates the returned grounding metadata, and handles channel routing, formatting, uploads, reactions and working status. Verified scheduled findings persist into the same native web Findings collection before the Slack connector receives them; both surfaces reference the returned canonical ID and verified evidence.

Both packages need the Node version their `engines` field names. Run `npm ci --ignore-scripts`, `npm run check` and `npm test` in `src/agent` first, then the same commands in `src/agent-chat`. The connector package links the local core package and requires its compiled declarations. Both suites run in the `lens-agent` workflow. Tests exercise the official SDK tool loop with a scripted model, Slack routing and limits, scoped evidence reads, durable-worker decisions, evidence verification and process supervision. They do not send Slack messages or call a paid model


The Findings page reads the shared investigator’s durable status for its configured agent and Lens ID. It shows the actual last check, next check, daily analysis usage and Slack posting activity instead of the unrelated legacy schedule. Quiet, unchanged, failed, overdue and unconfirmed-delivery states are explicit. Status is visible only through the existing authorized Lens list and does not expose trace content or credentials
