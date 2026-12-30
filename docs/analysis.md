# Configure analysis models

Lens can record and display traces before you configure a model. To run investigations, give the Lens server access to an analysis provider. Your agents keep their own model configuration

For optional help from your coding agent, copy the [provider setup prompt](setup-with-agent.md#enable-investigations-signals-or-eval-judging)

Investigations send selected trace content to the provider you choose. Each investigation has its own monthly spending limit. Provider credentials stay on the server and are never returned to the browser

## Connect a LiteLLM gateway

When an administrator first opens Lens inside LiteLLM, Lens automatically connects to that gateway for models. LiteLLM creates a dedicated virtual key with **All Proxy Models** access and sends the gateway address and key directly to Lens. The models appear without a Lens restart or a separate Settings step. The key includes models added to the gateway later. Refresh models in Lens Settings to discover them without replacing the key. The key permits model discovery, chat completions, embeddings and decisions, and can be managed or revoked under LiteLLM **Virtual Keys**

This follows deployment of Lens and configuration of its connection to LiteLLM. It does not deploy Lens or configure an agent's tracing. Automatic connection runs in the background. **Settings > Model gateway** is the single place to check the connection, see setup errors, retry, or refresh models. Traces remain usable when models are unavailable. An empty analysis model picker links to Settings. Read-only users and demo sessions do not create model keys

Both services must support this setup, and the gateway address must be reachable from Lens. LiteLLM uses its `PROXY_BASE_URL` when configured. Existing model gateway settings are preserved. Standalone Lens and older deployments can use the environment configuration below

The key follows LiteLLM's key-generation policy, including `default_key_generate_params` for `max_budget`, `budget_duration`, `rpm_limit` and `tpm_limit`. It has no user or team owner and does not inherit default identities or administrator privileges. Set usage defaults before connecting, or edit the dedicated key in **Virtual Keys**. You can restrict its model access there, and reconnecting preserves those restrictions. Existing connections keep their current key permissions. Reconnecting does not restore a deleted or rotated key. To replace a revoked key, configure a new gateway key in the Lens deployment below

Concurrent setup requests share a database lock for this connection. The gateway checks the active key, deletion records, and rotated aliases on the writer before provisioning. A retry reuses an existing key without updating its permissions. Management alerts redact the credential before sending it

Set the gateway URL and a gateway virtual key on the Lens service, then restart it:

```dotenv
LENS_GATEWAY_API_BASE=https://your-gateway.example.com
LENS_GATEWAY_API_KEY=<gateway-virtual-key>
```

For Compose, put these values in `deploy/lens/.env`. For hosted services, use the service's environment and secret settings. Keep the key limited to models Lens should use; Lens fetches only the models accessible to that key from `/model_group/info`

If the gateway's HTTPS certificate is signed by a private certificate authority, mount a PEM bundle that contains that authority into the Lens container and point `SSL_CERT_FILE` at it:

```dotenv
SSL_CERT_FILE=/certs/ca-bundle.pem
```

Lens verifies its connections to the gateway, to model providers and to ClickHouse against the certificates in that file and nothing else, so include every authority those connections need. The Lens image sets `SSL_CERT_FILE` to its system bundle, `/etc/ssl/certs/ca-certificates.crt`, which holds the public authorities. Append your authority to a copy of that file when Lens also has to reach public endpoints. A Lens binary started with `SSL_CERT_FILE` unset or empty uses its built-in public roots. Lens refuses to start when the file is missing or contains no certificate, and the error names the file

Open **Settings > LiteLLM gateway** to check the connection and refresh the model list without restarting Lens. Discovered chat models are available for analysis when their pricing and output-token limits are valid. Each call starts with an output allowance of 16,384 tokens, or the model's smaller supported limit. When a response is cut off at that allowance, Lens repeats the call with a larger one, up to the model's output limit. Discovered evaluation models are available separately for [Signals](signals.md#connect-a-litellm-gateway)

A failed refresh shows an error and keeps the previous usable models. Explicit `LENS_ANALYSIS_MODELS` deployments remain available and take precedence over discovered aliases with the same name. Changing the gateway key or URL requires a restart; the browser never receives the key

`LENS_GATEWAY_URL` is a separate optional setting that tells Lens which analysis endpoint is the gateway, so Lens attaches its internal metadata only to calls sent there. It does not provide model discovery or replace the gateway API key. Every model call Lens makes names the agent `lens-signals` in its `User-Agent`, and Lens does not analyze traces from that agent

## Add a provider

For the bundled Compose deployment, add the following settings to `deploy/lens/.env`. Other deployments supply the same environment variables through their secret configuration

The recommended OpenAI configuration uses the model name `analysis` in the dashboard. Replace `<your-provider-key>` with the key from your provider account and keep the file private:

```dotenv
OPENAI_API_KEY=<your-provider-key>
LENS_ANALYSIS_MODELS='[{"name":"analysis","model":"openai/gpt-6.1-sol","provider":"openai","api_key_env":"OPENAI_API_KEY","output_limits":{"max_tokens":16384}}]'
```

To use Anthropic instead, use its key and this configuration:

```dotenv
ANTHROPIC_API_KEY=<your-provider-key>
LENS_ANALYSIS_MODELS='[{"name":"analysis","model":"anthropic/claude-sonnet-5-5","provider":"anthropic","api_key_env":"ANTHROPIC_API_KEY","output_limits":{"max_tokens":16384}}]'
```

Use `api_key_env` to name the environment variable holding the credential. Do not put the key itself inside `LENS_ANALYSIS_MODELS`. The server rejects missing credentials and unknown configuration fields at startup

`output_limits.max_tokens` is the output allowance each call starts with, and it sets how much budget a call reserves. When a response is cut off at that allowance, Lens repeats the call with a larger one, up to `capacity.max_output_tokens` or the model's known output limit. Set `capacity.max_output_tokens` to the same value as `max_tokens` to keep a fixed cap

Apply the configuration from the repository root:

```sh
docker compose -f deploy/lens/compose.yaml up -d --wait
```

Open **Settings > Analysis** and select **Check configuration**. Your `analysis` model should appear, followed by **Analysis is configured** when the investigation worker is ready. This confirms configuration and worker readiness; your first analysis run verifies provider access

## Automatic analysis in Findings

Once an analysis model is connected, Lens creates an automatic analysis configuration for each agent discovered in production traces. The first run waits for 10 eligible traces from the last 24 hours. Traces settle for two minutes after receipt so incomplete runs are not analyzed immediately. Evaluation traffic and browser demo data do not create automatic analysis configurations

Open **Findings** to see received trace counts, waiting or running status, the last result, and the next scheduled time. Select **Settings** beside an agent to choose its model, edit what to look for, change its frequency or monthly budget, or pause analysis. Select **Run now** beside Settings to start an analysis immediately with the saved settings, including when automatic analysis is paused. The button is unavailable while a run is queued or running, or when its analysis connection or saved model is unavailable

Defaults are one analysis every 24 hours, up to 10 traces per run, and a $10 monthly budget per agent. After the first run, the existing scheduler reviews new activity in the saved lookback window. The interval begins after a run finishes. Existing agent configurations, including paused configurations, are preserved; a configuration covering all agents also prevents automatic duplicates

New automatic analyses use the first explicit `LENS_ANALYSIS_MODELS` deployment when configured, otherwise the first available discovered analysis model. Gateway discovery does not replace an agent's saved model selection

Open a finding and follow an evidence citation to the original trace. Existing analysis records and history are preserved. Saved investigation links open Findings

To receive new improvement candidates in Slack, configure the optional [Slack findings integration](slack.md)

Lens marks the stable start of each prompt and the latest turns for prompt caching. This applies to Anthropic models called directly and to Anthropic models served by a gateway under their standard names, such as `anthropic/claude-haiku-4-5`. OpenAI models cache automatically

Lens uses the charge returned by the provider or gateway when available. Otherwise, it calculates analysis cost from the returned token counts, including cache reads and writes. Gateway discovery uses cache prices from `/model/info` when the base prices match and the deployments agree. If a cache price is unavailable, Lens uses the full input rate for those tokens. Missing usage uses the reserved estimate. Reports label these fallbacks **Estimated analysis spend**, as well as calculations for an unsupported service tier. Budget reservations include known cache-write premiums and do not assume future cache hits

Lens asks providers that accept a JSON schema to enforce the response format, and reads each response as a stream so a load balancer in front of the provider sees data arriving while the model writes. A provider that rejects that request is asked again with a buffered JSON mode request, which keeps the cache markers. A gateway that rejects the cache markers is asked again without them and keeps the schema and the stream. When a gateway times out before a response starts, which happens when a reasoning model thinks for longer than the gateway waits, Lens asks again with `reasoning_effort` set to `low`. Lens keeps whichever form worked for that deployment until it restarts or the gateway model list is refreshed. Every quote in a finding is checked against the recorded span. A quote that differs from the recording only in whitespace, escaping, emphasis markers or an ellipsis is saved as the recorded text. A quote that cannot be found is returned to the model with the nearest recorded passage, and a result that still cannot be verified is discarded while the verified results are kept

When the analysis model refuses a request under its content policy, Lens stops that task and shows the provider's refusal explanation when available. It does not retry the refusal as a JSON formatting error or treat the trace as successfully assessed. Other selected traces continue, and the refused call's usage remains included in the run's cost

A run that finishes while some tasks failed is shown as **Partial**. Its verified findings are saved, and the failed traces are analyzed again on the next run

The spend estimate reserves budget before each provider call. Successful calls record their cost in the run history, including calls that finish while analysis is being cancelled. An exhausted budget stops new model calls; it does not stop trace ingestion

## Connect an OpenAI-compatible endpoint

Use this option for a compatible provider or an optional LiteLLM gateway. Set `LENS_MODEL_API_KEY` to its model credential and replace the example base URL with an address reachable from the Lens server:

```dotenv
LENS_MODEL_API_KEY=<your-model-credential>
LENS_ANALYSIS_MODELS='[{"name":"analysis","model":"my-analysis-model","provider":"openai_compatible","api_base":"https://models.example.com/v1","api_key_env":"LENS_MODEL_API_KEY","input_cost_per_token":0.000001,"output_cost_per_token":0.000002,"capacity":{"max_input_tokens":128000,"max_output_tokens":32768},"output_limits":{"max_tokens":16384}}]'
```

The example prices and token limits are placeholders. Replace them with your deployment's actual prices and supported limits. For known catalog models, omit those overrides to use Lens's bundled model metadata. The base URL ends at the API prefix, such as `/v1`, not `/chat/completions`. It is the model endpoint, separate from Lens's `/v1/traces` ingestion endpoint

Optional price fields in each deployment are `cache_read_input_token_cost`, `cache_creation_input_token_cost`, and `cache_creation_input_token_cost_above_1hr`, all in USD per token. Use the endpoint's published rates; explicit zero means free, while an omitted rate stays unknown unless matching catalog metadata supplies it. These fields preserve your configured input and output prices

## Resolve setup problems

| What you see | What to do |
| --- | --- |
| **Add an analysis provider** | Supply `LENS_ANALYSIS_MODELS` and its named credential to the Lens server, restart it, then select **Check configuration** |
| **Could not check analysis configuration** | Check that Lens is reachable and your session is valid, then retry. This does not mean the model configuration is missing |
| Models appear, but the worker is not ready | Check the Lens service logs and ClickHouse readiness, then retry |
| The run reports that the provider rejected the request | Check the provider key, access to the selected model, and any configured API base URL |
| The request exceeds the investigation budget | Increase the analysis budget or reduce the model's output allowance, then run it again |
| A task reports that the response reached the model output limit | Raise `capacity.max_output_tokens` for that deployment or choose a model with a larger output limit |
| The run reports that the provider request timed out | A proxy or load balancer between Lens and the provider closed the connection. Raise its idle timeout above the time your model needs before it starts answering, or choose a model that reasons less |
| The trace list is empty | Send a real run from your agent using a Lens tracing key. An analysis provider key does not authorize trace ingestion |

Changing a provider key requires updating its server-side secret and restarting Lens. Keep the existing admin token and ClickHouse configuration so sessions and saved work remain available
