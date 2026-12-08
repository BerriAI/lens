import { z } from "zod";
import { ApiError, createApiClient } from "../lib/http/client";
import { hostedApiRoot } from "../lib/http/resolveApiBase";
import type { GatewayFrameAuth } from "./gatewayFrame";

export const ENTERPRISE_URL = "https://www.litellm.ai/enterprise";

// Dollars per token as the gateway prices each model group it serves.
export type ModelPrice = { input: number; output: number; cached: number };
export type AutorouterModel = {
  model_name: string;
  litellm_params: { complexity_router_config: Record<string, unknown> } & Record<string, unknown>;
  model_info: { team_id?: string };
};
// `license` means the gateway's plan, not the config, is what refuses the router.
export type AutorouterRefusal = { reason: "license" | "invalid"; message: string };

export type GatewayAutorouters = {
  models: (signal: AbortSignal) => Promise<ReadonlyMap<string, ModelPrice | null>>;
  check: (model: AutorouterModel, signal?: AbortSignal) => Promise<AutorouterRefusal | null>;
  create: (model: AutorouterModel) => Promise<string>;
};

const cost = z.number().nullish();
const deployments = z.object({
  data: z.array(
    z.object({
      model_name: z.string(),
      model_info: z
        .object({ input_cost_per_token: cost, output_cost_per_token: cost, cache_read_input_token_cost: cost })
        .nullish(),
    }),
  ),
});
const verdict = z.object({ valid: z.boolean().optional(), error: z.string().nullish() });

export function gatewayAutorouters(
  page: Pick<Location, "origin" | "pathname"> | undefined,
  auth: GatewayFrameAuth | null,
): GatewayAutorouters | undefined {
  if (!page || !auth) return undefined;
  const lensRoot = hostedApiRoot(page.pathname);
  if (!lensRoot?.endsWith("/lens")) return undefined;

  const api = createApiClient({
    getBaseUrl: () => page.origin + lensRoot.slice(0, -"/lens".length),
    getAuthHeaderName: () => auth.headerName,
    getAuthToken: () => auth.accessToken,
    getCredentials: () => "omit",
  });
  const dryRun = (model: AutorouterModel) => ({
    team_id: model.model_info.team_id,
    complexity_router_config: model.litellm_params.complexity_router_config,
  });

  return {
    async models(signal) {
      const listed = await api.get<unknown>("/model/info", { signal, redirect: "error" });
      const served = new Map<string, ModelPrice | null>();
      deployments.parse(listed).data.forEach(({ model_name, model_info }) => {
        const input = model_info?.input_cost_per_token;
        const output = model_info?.output_cost_per_token;
        if (served.get(model_name)) return;
        served.set(
          model_name,
          typeof input === "number" && typeof output === "number"
            ? { input, output, cached: model_info?.cache_read_input_token_cost ?? input }
            : null,
        );
      });
      return served;
    },
    async check(model, signal) {
      const options = { signal, redirect: "error" as const, body: dryRun(model) };
      const config = verdict.parse(await api.post<unknown>("/auto_router/validate_complexity_router_config", options));
      if (config.error) return { reason: "invalid", message: config.error };
      const allowed = verdict.parse(await api.post<unknown>("/auto_router/availability", options));
      return allowed.error ? { reason: "license", message: allowed.error } : null;
    },
    async create(model) {
      const created = await api.post<{ model_name?: string; model_id?: string }>("/model/new", {
        redirect: "error",
        body: model,
      });
      if (typeof created?.model_id !== "string" || !created.model_id.trim()) {
        throw new Error("LiteLLM did not confirm that the autorouter was created");
      }
      return model.model_name;
    },
  };
}

export const isLicenseRefusal = (error: unknown) =>
  error instanceof ApiError && error.status === 403 && /license/i.test(error.message);
