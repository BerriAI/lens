import { createApiClient } from "../lib/http/client";
import { hostedApiRoot } from "../lib/http/resolveApiBase";
import type { GatewayFrameAuth } from "./gatewayFrame";

type SignalGuardrail = {
  id: string;
  question: string;
  model: string;
  threshold: number;
};

export type ExportSignalGuardrail = (signal: SignalGuardrail) => Promise<string>;

export function gatewayGuardrailExporter(
  page: Pick<Location, "origin" | "pathname"> | undefined,
  auth: GatewayFrameAuth | null,
  userRole: string | undefined,
): ExportSignalGuardrail | undefined {
  if (!page || !auth || userRole !== "proxy_admin") return undefined;
  const lensRoot = hostedApiRoot(page.pathname);
  if (!lensRoot?.endsWith("/lens")) return undefined;

  const api = createApiClient({
    getBaseUrl: () => page.origin + lensRoot.slice(0, -"/lens".length),
    getAuthHeaderName: () => auth.headerName,
    getCredentials: () => "omit",
  });

  return async ({ id, question, model, threshold }) => {
    const guardrailName = `lens-${id}`;
    const created = await api.post<{ guardrail_id?: string; guardrail_name?: string }>("/guardrails", {
      accessToken: auth.accessToken,
      redirect: "error",
      body: {
        guardrail: {
          guardrail_name: guardrailName,
          litellm_params: {
            guardrail: "decision_model",
            mode: "pre_call",
            decision_model: model,
            default_on: false,
            checks: [{ name: id, instructions: question, threshold, action: "block" }],
          },
        },
      },
    });
    if (!created?.guardrail_id || created.guardrail_name !== guardrailName) {
      throw new Error("LiteLLM did not confirm that the guardrail was created");
    }
    return guardrailName;
  };
}
