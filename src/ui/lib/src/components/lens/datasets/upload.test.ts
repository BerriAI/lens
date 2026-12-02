import { describe, expect, it } from "vitest";
import { datasetFileSource } from "./upload";

describe("datasetFileSource", () => {
  it("imports input and expected answers alongside complete Lens exports", () => {
    const exported = {
      messages: [{ role: "user", content: "Track order" }],
      reply: "Shipped",
      expected: "Give status",
      source: { trace_id: "original" },
    };
    const text =
      '\uFEFF{"input":"Cancel order","expected":"Confirm cancellation"}\r\n\r\n' +
      JSON.stringify(exported);
    expect(datasetFileSource(text)).toEqual({
      kind: "text",
      text: [
        JSON.stringify({
          messages: [{ role: "user", content: "Cancel order" }],
          expected: "Confirm cancellation",
        }),
        JSON.stringify(exported),
      ].join("\n"),
    });
  });

  it.each([
    [" ", "at least one test case"],
    ['{"input":"a"}\n\nnot-json', "Line 3"],
    ['{"input":"a"}\n{}', "Line 2"],
    ['{"input":"a","expected":42}', "text expected answer"],
  ])("rejects the complete file on invalid input", (text, message) => {
    expect(() => datasetFileSource(text)).toThrow(message);
  });
});
