import { describe, expect, it } from "vitest";
import { harnessLabel, liveMoney, livePercent } from "./liveOutcomes";

describe("live outcomes formatting", () => {
  it("keeps cents visible for small agent spend", () => {
    expect(liveMoney(0.0093631)).toBe("$0.0094");
    expect(liveMoney(12.5)).toBe("$12.50");
    expect(liveMoney(1234.4)).toBe("$1,234");
    expect(liveMoney(null)).toBe("n/a");
  });
  it("rounds the linked share and handles zero spend", () => {
    expect(livePercent(0.06698626, 0.06949575)).toBe("96%");
    expect(livePercent(1, 0)).toBe("0%");
  });
  it("names harnesses the way people know them", () => {
    expect(harnessLabel("claude-code")).toBe("Claude Code");
    expect(harnessLabel("codex")).toBe("Codex");
    expect(harnessLabel("moyai:codex")).toBe("Moyai (codex)");
    expect(harnessLabel("opencode")).toBe("opencode");
  });
});
