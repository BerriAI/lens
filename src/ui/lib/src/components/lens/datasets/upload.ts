import type { BuildSource } from "./types";

export function datasetFileSource(text: string): BuildSource {
  const cases = text.split(/\r\n|\n|\r/).flatMap((line, index) => {
    if (!line.trim()) return [];
    let row: unknown;
    try {
      row = JSON.parse(line.trim());
    } catch {
      throw new Error(`Line ${index + 1} must contain one JSON object`);
    }
    if (row === null || typeof row !== "object" || Array.isArray(row))
      throw new Error(`Line ${index + 1} must contain one JSON object`);
    if ("expected" in row && typeof row.expected !== "string")
      throw new Error(`Line ${index + 1} needs a text expected answer`);
    if ("messages" in row && Array.isArray(row.messages) && row.messages.length)
      return [JSON.stringify(row)];
    if ("input" in row && typeof row.input === "string" && row.input.trim())
      return [
        JSON.stringify({
          messages: [{ role: "user", content: row.input }],
          expected: "expected" in row ? row.expected : "",
        }),
      ];
    throw new Error(
      `Line ${index + 1} needs an input string or a messages array`,
    );
  });
  if (!cases.length)
    throw new Error("Choose a file with at least one test case");
  const jsonl = cases
    .join("\n")
    .replace(
      /[\u0085\u2028\u2029]/gu,
      (separator) =>
        `\\u${separator.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  return { kind: "text", text: jsonl };
}
