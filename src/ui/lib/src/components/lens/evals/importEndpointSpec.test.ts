import { describe, expect, it } from "vitest";
import { importEndpointSpec } from "./importEndpointSpec";

const string = { type: "string" };
const body = (schema: object) => ({
  content: { "application/json": { schema } },
});
const object = (properties: object) => ({ type: "object", properties });
const post = {
  summary: "Support",
  requestBody: body(object({ input: string })),
  responses: { 200: body(string) },
};
const source = (operation: object, extra: object = {}) =>
  JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Example", version: "1" },
    paths: { "/invoke": { post: operation } },
    ...extra,
  });

describe("importEndpointSpec", () => {
  it("reads Swagger YAML, body and response references, server base path and escaped field names", () => {
    const ops = importEndpointSpec(`swagger: '2.0'
info: {title: Support, version: '1'}
host: agent.example.com
schemes: [https]
basePath: /support
consumes: [application/json]
produces: [application/json]
paths:
  /invoke:
    post:
      operationId: answer
      parameters:
        - {in: body, name: ticket, schema: {$ref: '#/definitions/Ticket'}}
      responses:
        '200': {description: OK, schema: {$ref: '#/definitions/Reply'}}
definitions:
  Ticket:
    type: object
    properties:
      request_id: {type: string}
      'ticket/question': {type: string}
  Reply:
    type: object
    properties:
      answer: {type: array, items: {type: string}}
`);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      name: "answer",
      url: "https://agent.example.com/support/invoke",
      mapping: {
        input_pointer: "/ticket~1question",
        output_pointer: "/answer/0",
        include_request_id: true,
      },
    });
  });

  it("uses the operation's server variables and accepts a whole JSON string response", () => {
    const op = {
      ...post,
      servers: [
        {
          url: "https://{region}.example.com",
          variables: { region: { default: "west" } },
        },
      ],
    };
    const [result] = importEndpointSpec(
      source(op, { servers: [{ url: "https://default.example.com" }] }),
    );
    expect(result.url).toBe("https://west.example.com/invoke");
    expect(result.outputs).toEqual([""]);
    expect(result.wholeResponse).toBe(true);
    expect(result.mapping).toEqual({
      input_pointer: "/input",
      output_pointer: "",
      include_request_id: false,
    });
  });

  it("accepts an unquoted YAML Swagger 2.0 version", () => {
    const [result] = importEndpointSpec(`swagger: 2.0
info: {title: Support, version: '1'}
host: agent.example.com
schemes: [https]
paths:
  /invoke:
    post:
      consumes: [application/json]
      produces: [application/json]
      parameters:
        - {in: body, name: body, schema: {type: object, properties: {input: {type: string}}}}
      responses:
        '200': {description: OK, schema: {type: string}}
`);
    expect(result).toMatchObject({
      url: "https://agent.example.com/invoke",
      mapping: { input_pointer: "/input", output_pointer: "" },
    });
  });

  it("does not treat an ambiguous reply that may also be a string as the whole response", () => {
    const reply = { oneOf: [string, object({ answer: string, summary: string })] };
    const [result] = importEndpointSpec(
      source({ ...post, responses: { 200: body(reply) } }),
    );
    expect(result.outputs).toEqual(["", "/answer", "/summary"]);
    expect(result.wholeResponse).toBe(false);
    expect(result.mapping.output_pointer).toBe("");
  });

  it("keeps ambiguous options for review and asks for the URL when the spec has a relative server", () => {
    const op = {
      ...post,
      requestBody: body(object({ prompt: string, query: string })),
      servers: [{ url: "/api" }],
    };
    const [result] = importEndpointSpec(source(op));
    expect(result.url).toBe("");
    expect(result.inputs).toEqual(["/prompt", "/query"]);
    expect(result.mapping.input_pointer).toBe("");
  });

  it("rejects unsupported versions, invalid files, unresolved references and asynchronous-only operations", () => {
    for (const invalid of [
      "hello",
      '{"openapi":"4.0.0"}',
      "openapi: [",
      source({ ...post, responses: { 202: body(string) } }),
      source({ ...post, requestBody: body({ type: "array", items: string }) }),
      source({
        ...post,
        requestBody: { $ref: "#/components/requestBodies/Missing" },
      }),
    ]) {
      expect(() => importEndpointSpec(invalid)).toThrow();
    }
  });
});
