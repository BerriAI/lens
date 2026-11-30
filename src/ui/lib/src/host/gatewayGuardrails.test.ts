import { afterEach, describe, expect, it, vi } from "vitest";
import { gatewayGuardrailExporter } from "./gatewayGuardrails";

const origin = "https://gateway.example";
const auth = { type: "auth" as const, accessToken: "test-token", headerName: "X-Gateway-Key" };
const signal = { id: "payment_request", question: "Does the user ask for payment?", model: "decisions", threshold: 0.89 };

afterEach(() => vi.unstubAllGlobals());

describe("Gateway guardrail export", () => {
  it.each(["", "/proxy"])("creates an opt-in pre-call guardrail under the Gateway prefix %j", async (prefix) => {
    const create = gatewayGuardrailExporter({ origin, pathname: `${prefix}/lens/ui/` }, auth, "proxy_admin");
    const network = vi.fn<typeof fetch>(async () =>
      Response.json({ guardrail_id: "created-id", guardrail_name: "lens-payment_request" }),
    );
    vi.stubGlobal("fetch", network);

    await expect(create?.(signal)).resolves.toBe("lens-payment_request");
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
          checks: [{ name: signal.id, instructions: signal.question, threshold: signal.threshold, action: "block" }],
        },
      },
    });
  });

  it.each([
    ["/ui/", auth, "proxy_admin"],
    ["/lens/ui/", null, "proxy_admin"],
    ["/lens/ui/", auth, "proxy_admin_viewer"],
  ] as const)("does not grant export capability from %s without an embedded admin session", (pathname, frame, role) => {
    expect(gatewayGuardrailExporter({ origin, pathname }, frame, role)).toBeUndefined();
  });
});
