import { z } from "zod";
import { createApiClient } from "../lib/http/client";
import { hostedApiRoot } from "../lib/http/resolveApiBase";
import type { GatewayFrameAuth } from "./gatewayFrame";

type SignalGuardrail = {
  id: string;
  question: string;
  model: string;
  threshold: number;
  skipSystemMessages: boolean;
  failOpen: boolean;
};

export type SignalGuardrails = {
  listDecisionModels: (signal: AbortSignal) => Promise<ReadonlySet<string>>;
  create: (signal: SignalGuardrail) => Promise<string>;
};

const decisionSettings = z.object({ decision_model_providers: z.array(z.string()) });
const modelGroups = z.object({
  data: z.array(
    z.object({ model_group: z.string(), mode: z.string().nullish(), providers: z.array(z.string()).nullish() }),
  ),
});

export function gatewaySignalGuardrails(
  page: Pick<Location, "origin" | "pathname"> | undefined,
  auth: GatewayFrameAuth | null,
  userRole: string | undefined,
): SignalGuardrails | undefined {
  if (!page || !auth || userRole !== "proxy_admin") return undefined;
  const lensRoot = hostedApiRoot(page.pathname);
  if (!lensRoot?.endsWith("/lens")) return undefined;

  const api = createApiClient({
    getBaseUrl: () => page.origin + lensRoot.slice(0, -"/lens".length),
    getAuthHeaderName: () => auth.headerName,
    getAuthToken: () => auth.accessToken,
    getCredentials: () => "omit",
  });

  return {
    async listDecisionModels(signal) {
      const options = { signal, redirect: "error" as const };
      const [settings, groups] = await Promise.all([
        api.get<unknown>("/guardrails/ui/add_guardrail_settings", options),
        api.get<unknown>("/model_group/info", options),
      ]);
      const providers = new Set(decisionSettings.parse(settings).decision_model_providers);
      return new Set(
        modelGroups.parse(groups).data
          .filter(({ mode }) => mode === "decisions" || mode === "evaluation")
          .filter((group) => group.providers?.some((provider) => providers.has(provider)))
          .map((group) => group.model_group),
      );
    },
    async create({ id, question, model, threshold, skipSystemMessages, failOpen }) {
      const guardrailName = `lens-${id}`;
      const created = await api.post<{ guardrail_id?: string; guardrail_name?: string }>("/guardrails", {
        redirect: "error",
        body: {
          guardrail: {
            guardrail_name: guardrailName,
            litellm_params: {
              guardrail: "decision_model",
              mode: "pre_call",
              decision_model: model,
              default_on: false,
              skip_system_message_in_guardrail: skipSystemMessages,
              unreachable_fallback: failOpen ? "fail_open" : "fail_closed",
              checks: [{ name: id, instructions: question, threshold, action: "block" }],
            },
          },
        },
      });
      if (typeof created?.guardrail_id !== "string" || !created.guardrail_id.trim()) {
        throw new Error("LiteLLM did not confirm that the guardrail was created");
      }
      return (typeof created.guardrail_name === "string" && created.guardrail_name) || guardrailName;
    },
  };
}
