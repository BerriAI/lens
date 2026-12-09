# Prompt Management

Use Lens to release prompt changes without redeploying an application. In Lens, choose **Developer** in the top bar, then open **Prompt Management**. Connect Lens to your LiteLLM gateway before creating a prompt.

## Create and test a prompt

Choose **New prompt**, enter a stable name such as `card-delivery`, and choose the team that owns your application's gateway key. A linked agent is optional.

Choose a gateway model and write the system prompt, for example: `Explain the delivery status for a {{card_tier}} card in one sentence.` Declare `card_tier` as an enum with values `gold` and `standard`. Variables also support string, integer, float, and boolean values. Supply required values with the declared types; an omitted optional variable renders as empty text.

Use the assistant to suggest changes to the current draft. It cannot save or publish. Choose **Try it**, enter values for the variables, and run the case. When a production version exists, compare its output with the draft.

## Review and release

Enter a version message and open **Review draft**. Inspect the changes, the variable contract, and the model checks. Supply a deployment reason and publish to the selected environment. If approval is enabled, request approval instead. A different authorized user approves the release.

Saved versions are immutable. Promoting or rolling back moves an environment label to a saved version and records the actor, version, and reason. After receiving traffic, the environment shows when the active revision was last seen.

## Use a prompt in application code

In the production prompt, choose **Use in code** for examples with the prompt name and typed inputs. For OpenAI-compatible chat completions through your gateway, set `LITELLM_PROXY_API_BASE` to the gateway URL without `/v1` and `LITELLM_PROXY_API_KEY` to a key in the prompt's team.

```python
import os

from openai import OpenAI

client = OpenAI(
    base_url=os.environ["LITELLM_PROXY_API_BASE"].rstrip("/") + "/v1",
    api_key=os.environ["LITELLM_PROXY_API_KEY"],
)
response = client.chat.completions.create(
    model="gpt-4.1-mini",
    messages=[{"role": "user", "content": "Where is my card?"}],
    extra_body={
        "metadata": {
            "lens_prompt": "card-delivery",
            "lens_prompt_variables": {"card_tier": "gold"},
        }
    },
)
print(response.choices[0].message.content)
```

Use a model alias from your gateway for the request's `model` field. LiteLLM resolves the named production revision for the authenticated team, validates the request variables, and applies the saved model, system prompt, parameters, and output schema. The key must have access to the saved model. With Lens tracing enabled, `lens.config.id` and `lens.config.version` identify the revision without adding prompt content for linkage.

To select staging, pin a version, or render outside the chat-completions path, fetch from the LiteLLM Python SDK instead:

```python
import litellm

config = litellm.get_agent_config(name="card-delivery", label="staging")
kwargs = config.completion_kwargs("system", card_tier="gold")
```

Pass those arguments to your model call, with your application's user message appended to `kwargs["messages"]`. SDK reads cache for five seconds; use `refresh=True` to force a new fetch.

## Gateway cache

Set `LENS_PROMPT_REDIS_URL` on both Lens and the gateway to the same private Redis database to enable gateway caching. The gateway checks a Redis generation marker, then looks for the resolved revision in memory and Redis. A cached revision is fresh for five seconds. Concurrent cache misses for the same prompt in one gateway worker share the fetch.

Lens updates the marker when a release or rollback moves an environment label. Once the marker updates, the next request on any connected gateway worker resolves against the new generation. If the marker write fails, fresh entries expire within five seconds. If Lens becomes unreachable or returns a server error, a previously fetched revision for the current generation can be served for up to 60 seconds from its fetch. Authorization failures and missing prompts do not use this fallback. Without Redis or when the marker cannot be read, the gateway reads Lens directly.

For regulated deployments, leave detailed debug disabled and configure [message redaction](https://docs.litellm.ai/docs/proxy/logging#redact-messages-response-content). Prompt linkage does not change which messages the gateway normally logs.
