import { dereference, normalize, upgrade } from "@scalar/openapi-parser";
import type { EndpointMapping } from "./agentEndpoints";

export type EndpointOperation = {
  path: string;
  name: string;
  url: string;
  inputs: string[];
  outputs: string[];
  wholeResponse: boolean;
  mapping: EndpointMapping;
};

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : {};
}

function jsonSchema(body: unknown, response = false): unknown {
  const content = fields(fields(body).content);
  const media =
    Object.keys(content).find(
      (key) => key.toLowerCase().split(";")[0].trim() === "application/json",
    ) ??
    Object.keys(content).find((key) => {
      const mime = key.toLowerCase().split(";")[0].trim();
      return (
        ["application/*", "*/*"].includes(mime) ||
        (response && mime.endsWith("+json"))
      );
    });
  return media ? fields(content[media]).schema : undefined;
}

function pointers(root: unknown, direction: "request" | "response"): string[] {
  const found = new Set<string>();
  const ancestors = new Set<object>();
  let remaining = 4096;
  function visit(value: unknown, path: string, depth: number) {
    const schema = fields(value);
    if (--remaining < 0 || depth > 30 || ancestors.has(schema)) return;
    if (
      direction === "request"
        ? schema.readOnly === true
        : schema.writeOnly === true
    )
      return;
    if (
      schema.type === "string" ||
      (Array.isArray(schema.type) && schema.type.includes("string"))
    )
      found.add(path);
    ancestors.add(schema);
    for (const [name, child] of Object.entries(fields(schema.properties))) {
      visit(
        child,
        path + "/" + name.replaceAll("~", "~0").replaceAll("/", "~1"),
        depth + 1,
      );
    }
    if (schema.items) visit(schema.items, path + "/0", depth + 1);
    for (const group of [schema.allOf, schema.oneOf, schema.anyOf]) {
      if (Array.isArray(group))
        for (const child of group) visit(child, path, depth + 1);
    }
    ancestors.delete(schema);
  }
  visit(root, "", 0);
  return [...found];
}

function deployment(servers: unknown, path: string): string {
  const server = fields(Array.isArray(servers) ? servers[0] : undefined);
  if (typeof server.url !== "string" || /[{}?#]/.test(path)) return "";
  const base = server.url.replace(/\{([^{}]+)\}/g, (match, key: string) => {
    const value = fields(fields(server.variables)[key]).default;
    return typeof value === "string" ? value : match;
  });
  if (/[{}]/.test(base) || !URL.canParse(base)) return "";
  const url = new URL(base);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    return "";
  return url.href.replace(/\/$/, "") + path;
}

export function importEndpointSpec(text: string): EndpointOperation[] {
  let parsed: Fields;
  try {
    parsed = fields(normalize(text));
  } catch {
    throw new Error("Check the JSON or YAML syntax and try again");
  }
  const source =
    parsed.swagger === 2 ? { ...parsed, swagger: "2.0" } : parsed;
  if (
    source.swagger !== "2.0" &&
    !(
      typeof source.openapi === "string" &&
      /^3\.[012]\.\d+$/.test(source.openapi)
    )
  ) {
    throw new Error(
      "Choose an OpenAPI 3 or Swagger 2 file in JSON or YAML format",
    );
  }
  const { specification } = upgrade(source);
  if (!specification) throw new Error("Could not read this API specification");
  const { schema, errors } = dereference(specification);
  if (errors?.length)
    throw new Error(
      "Include referenced schemas in the same file and check that each reference exists",
    );
  const doc = fields(schema);
  const operations = Object.entries(fields(doc.paths)).flatMap(
    ([path, item]) => {
      const route = fields(item);
      const post = fields(route.post);
      const responses = fields(post.responses);
      const input = jsonSchema(post.requestBody);
      const output = jsonSchema(
        responses["200"] ?? responses["2XX"] ?? responses.default,
        true,
      );
      if (
        !path.startsWith("/") ||
        path.startsWith("//") ||
        /[?#\\]/.test(path) ||
        !input ||
        !output
      )
        return [];
      const inputType = fields(input).type;
      if (
        inputType &&
        !(Array.isArray(inputType)
          ? inputType.includes("object")
          : inputType === "object")
      )
        return [];
      const requestFields = pointers(input, "request");
      const inputs = requestFields.filter(
        (pointer) => pointer !== "" && pointer !== "/request_id",
      );
      const outputs = pointers(output, "response");
      const name =
        typeof post.summary === "string" ? post.summary : post.operationId;
      return [
        {
          path,
          url: deployment(post.servers ?? route.servers ?? doc.servers, path),
          name: typeof name === "string" ? name.slice(0, 80) : "",
          inputs,
          outputs,
          wholeResponse: outputs.length === 1 && outputs[0] === "",
          mapping: {
            input_pointer: suggestedPointer(inputs, "/input"),
            output_pointer: suggestedPointer(outputs, "/output"),
            include_request_id: requestFields.includes("/request_id"),
          },
        },
      ];
    },
  );
  if (!operations.length)
    throw new Error(
      "No JSON POST operation with a request body and an HTTP 200 JSON reply was found",
    );
  return operations;
}

function suggestedPointer(choices: string[], conventional: string) {
  return choices.includes(conventional)
    ? conventional
    : choices.length === 1
      ? choices[0]
      : "";
}
