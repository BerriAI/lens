import { afterEach, describe, expect, it, vi } from "vitest";
import { gatewaySignalGuardrails } from "./gatewayGuardrails";

const origin = "https://gateway.example";
const auth = { type: "auth" as const, accessToken: "test-token", headerName: "X-Gateway-Key" };
const signal = { id: "payment_request", question: "Does the user ask for payment?", model: "decisions", threshold: 0.89 };

afterEach(() => vi.unstubAllGlobals());

describe("Gateway guardrail export", () => {
  it.each([
    { prefix: "", skipSystemMessages: true, failOpen: false },
    { prefix: "/proxy", skipSystemMessages: false, failOpen: true },
    { prefix: "", skipSystemMessages: false, failOpen: false },
    { prefix: "/proxy", skipSystemMessages: true, failOpen: true },
  ])(
    "exports approved options under $prefix: skip system $skipSystemMessages, fail open $failOpen",
    async ({ prefix, skipSystemMessages, failOpen }) => {
      const gateway = gatewaySignalGuardrails(
        { origin, pathname: `${prefix}/lens/ui/` },
        auth,
        "proxy_admin",
      );
      const network = vi.fn<typeof fetch>(async () =>
        Response.json({ guardrail_id: "created-id", guardrail_name: "lens-payment_request" }),
      );
      vi.stubGlobal("fetch", network);

      await expect(gateway?.create({ ...signal, skipSystemMessages, failOpen })).resolves.toBe(
        "lens-payment_request",
      );
      const [url, init] = network.mock.calls[0];
      expect(url).toBe(`${origin}${prefix}/guardrails`);
      expect(init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
      expect(new Headers(init?.headers).get(auth.headerName)).toBe("Bearer test-token");
      expect(JSON.parse(String(init?.body))).toEqual({
        guardrail: {
          guardrail_name: "lens-payment_request",
          litellm_params: {
            guardrail: "decision_model",
            decision_model: signal.model,
            mode: "pre_call",
            default_on: false,
            skip_system_message_in_guardrail: skipSystemMessages,
            unreachable_fallback: failOpen ? "fail_open" : "fail_closed",
            checks: [
              {
                name: signal.id,
                instructions: signal.question,
                threshold: signal.threshold,
                action: "block",
              },
            ],
          },
        },
      });
    },
  );

  it.each([
    ["/ui/", auth, "proxy_admin"],
    ["/lens/ui/", null, "proxy_admin"],
    ["/lens/ui/", auth, "proxy_admin_viewer"],
  ] as const)("does not grant export capability from %s without an embedded admin session", (pathname, frame, role) => {
    expect(gatewaySignalGuardrails({ origin, pathname }, frame, role)).toBeUndefined();
  });

  it("authenticates both model eligibility requests against the same Gateway prefix", async () => {
    const gateway = gatewaySignalGuardrails({ origin, pathname: "/proxy/lens/ui/" }, auth, "proxy_admin");
    const network = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith("/model_group/info")
        ? Response.json({ data: [{ model_group: "decisions", mode: "evaluation", providers: ["typesafe"] }] })
        : Response.json({ decision_model_providers: ["typesafe"] }),
    );
    vi.stubGlobal("fetch", network);
    const { signal: abort } = new AbortController();

    await expect(gateway?.listDecisionModels(abort)).resolves.toEqual(new Set(["decisions"]));
    expect(network.mock.calls.map(([url]) => url)).toEqual([
      `${origin}/proxy/guardrails/ui/add_guardrail_settings`,
      `${origin}/proxy/model_group/info`,
    ]);
    for (const [, init] of network.mock.calls) {
      expect(init).toMatchObject({ method: "GET", credentials: "omit", redirect: "error", signal: abort });
      expect(new Headers(init?.headers).get(auth.headerName)).toBe("Bearer test-token");
    }
  });
});
