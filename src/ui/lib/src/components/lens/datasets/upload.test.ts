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

  it.each(["\u0085", "\u2028", "\u2029"])(
    "preserves both cases when their text contains a dataset line separator (%j)",
    (separator) => {
      const input = `First${separator}second`;
      const expected = `One${separator}two`;
      const exported = {
        messages: [{ role: "user", content: input }],
        expected,
      };
      const written = { input: "Another question", expected };
      const source = datasetFileSource(
        [JSON.stringify(exported), JSON.stringify(written)].join("\n"),
      );
      if (source.kind !== "text") throw new Error("Expected a text source");
      const lines = source.text.split(/[\n\u0085\u2028\u2029]/u);
      expect(lines).toHaveLength(2);
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        exported,
        { messages: [{ role: "user", content: written.input }], expected },
      ]);
    },
  );

  it.each([
    [" ", "at least one test case"],
    ['{"input":"a"}\n\nnot-json', "Line 3"],
    ['{"input":"a"}\n{}', "Line 2"],
    ['{"input":"a","expected":42}', "text expected answer"],
  ])("rejects the complete file on invalid input", (text, message) => {
    expect(() => datasetFileSource(text)).toThrow(message);
  });
});
