import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/http/client";
import { gatewayAutorouters, isLicenseRefusal, type AutorouterModel } from "./gatewayAutorouters";

const origin = "https://gateway.example";
const auth = { type: "auth" as const, accessToken: "test-token", headerName: "X-Gateway-Key" };
const config = { classifier_type: "oss_classifier", fallback_tier: "other" };
const router = (team?: string): AutorouterModel => ({
  model_name: "lens-engineering",
  litellm_params: { model: "auto_router/complexity_router", complexity_router_config: config },
  model_info: team ? { team_id: team } : {},
});
const gateway = (prefix = "") => gatewayAutorouters({ origin, pathname: `${prefix}/lens/ui/` }, auth)!;
const respond = (...bodies: unknown[]) => {
  const network = vi.fn<typeof fetch>();
  bodies.forEach((body) => network.mockResolvedValueOnce(Response.json(body)));
  vi.stubGlobal("fetch", network);
  return network;
};
const sent = (network: ReturnType<typeof respond>, call: number) => {
  const [url, init] = network.mock.calls[call];
  return { url, body: JSON.parse(String(init?.body)), header: new Headers(init?.headers).get(auth.headerName) };
};

afterEach(() => vi.unstubAllGlobals());

describe("Gateway autorouter export", () => {
  it.each([
    { prefix: "", team: "Engineering" },
    { prefix: "/proxy", team: undefined },
  ])("creates the router as the signed-in user under '$prefix' for team $team", async ({ prefix, team }) => {
    const network = respond({ model_id: "created-id" });
    await expect(gateway(prefix).create(router(team))).resolves.toBe("lens-engineering");
    expect(sent(network, 0)).toEqual({ url: `${origin}${prefix}/model/new`, body: router(team), header: "Bearer test-token" });
    expect(network.mock.calls[0][1]).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
  });

  it("does not report a router the gateway did not confirm", async () => {
    respond({});
    await expect(gateway().create(router())).rejects.toThrow("did not confirm");
  });

  it.each([
    { name: "allowed", replies: [{ valid: true, error: null }, { allowances: [], error: null }], refusal: null, calls: 2 },
    {
      name: "over the license limit",
      replies: [{ valid: true }, { allowances: [], error: "At most 1 auto-router(s) can be registered" }],
      refusal: { reason: "license", message: "At most 1 auto-router(s) can be registered" },
      calls: 2,
    },
    {
      name: "rejected config",
      replies: [{ valid: false, error: "tier_definitions takes 2 to 8 tiers" }],
      refusal: { reason: "invalid", message: "tier_definitions takes 2 to 8 tiers" },
      calls: 1,
    },
  ])("checks a router before creating it: $name", async ({ replies, refusal, calls }) => {
    const network = respond(...replies);
    await expect(gateway().check(router("Engineering"))).resolves.toEqual(refusal);
    expect(network).toHaveBeenCalledTimes(calls);
    expect(sent(network, 0)).toMatchObject({
      url: `${origin}/auto_router/validate_complexity_router_config`,
      body: { team_id: "Engineering", complexity_router_config: config },
    });
  });

  it("reads the models the gateway serves with their prices", async () => {
    respond({
      data: [
        { model_name: "claude-haiku-latest", model_info: { input_cost_per_token: 1e-7, output_cost_per_token: 5e-7, cache_read_input_token_cost: 1e-8 } },
        { model_name: "claude-haiku-latest", model_info: { input_cost_per_token: 9, output_cost_per_token: 9 } },
        { model_name: "no-cache-price", model_info: { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 } },
        { model_name: "unpriced", model_info: {} },
      ],
    });
    const models = await gateway().models(new AbortController().signal);
    expect(Object.fromEntries(models)).toEqual({
      "claude-haiku-latest": { input: 1e-7, output: 5e-7, cached: 1e-8 },
      "no-cache-price": { input: 2e-6, output: 1e-5, cached: 2e-6 },
      unpriced: null,
    });
  });

  it.each([
    { pathname: "/lens/ui/", auth: null },
    { pathname: "/elsewhere/", auth },
  ])("is unavailable outside a signed-in gateway page: $pathname", ({ pathname, auth }) => {
    expect(gatewayAutorouters({ origin, pathname }, auth)).toBeUndefined();
  });

  it.each([
    { error: new ApiError("A LiteLLM license with the 'auto_router' feature lifts the limit.", 403, null), license: true },
    { error: new ApiError("Only proxy admins can add models", 403, null), license: false },
    { error: new Error("license"), license: false },
  ])("recognizes a license refusal: $error.message", ({ error, license }) => {
    expect(isLicenseRefusal(error)).toBe(license);
  });
});
