import { describe, expect, it } from "vitest";
import type { ProfilesFlow } from "./schemas";
import { classifierChoice, cleanWorkTypes, DEFAULT_WORK_TYPES, flowGraph, flowHighlight, flowRows, workTypesError } from "./tokenFlowData";

const path = (profile_id: string, column_key: string, outcome: "completed" | "errored", input_tokens: number, output_tokens: number) => ({
  profile_id,
  column_key,
  outcome,
  request_count: 1,
  input_tokens,
  output_tokens,
});

const flow = (paths: ProfilesFlow["paths"]): ProfilesFlow => ({
  window: { agent: "assistant", start_ms: 0, end_ms: 1 },
  coverage: { runs_listed: 3, runs_resolved: 3, truncated: false },
  profiles: [
    { profile_id: "task:coding", name: "Coding", source: "enhanced", required_capabilities: null },
    { profile_id: "task:admin", name: "Admin work", source: "enhanced", required_capabilities: null },
  ],
  models: [],
  paths,
  pending_runs: 0,
});

describe("flowGraph", () => {
  it("links each outcome to its models and each model to its work types by input plus output tokens, largest first", () => {
    const graph = flowGraph(
      flow([
        path("task:coding", "group:large", "completed", 600, 100),
        path("task:coding", "group:large", "errored", 80, 20),
        path("task:coding", "group:small", "completed", 150, 50),
        path("task:admin", "group:small", "completed", 90, 10),
      ]),
    );

    const named = (link: { source: number; target: number; value: number }) =>
      `${graph.nodes[link.source].name} > ${graph.nodes[link.target].name}: ${link.value}`;
    expect(graph.total).toBe(1100);
    expect(graph.nodes.map((node) => `${node.kind} ${node.name} ${node.tokens}`)).toEqual([
      "outcome Completed 1000",
      "outcome Errored 100",
      "model large 800",
      "model small 300",
      "profile Coding 1000",
      "profile Admin work 100",
    ]);
    expect(graph.links.map(named).toSorted()).toEqual(
      [
        "large > Coding: 800",
        "small > Coding: 200",
        "small > Admin work: 100",
        "Completed > large: 700",
        "Errored > large: 100",
        "Completed > small: 300",
      ].toSorted(),
    );
  });

  it("leaves out paths without tokens so no empty node is drawn", () => {
    const graph = flowGraph(flow([path("task:coding", "group:large", "completed", 10, 0), path("task:admin", "group:small", "errored", 0, 0)]));

    expect(graph.nodes.map((node) => node.name)).toEqual(["Completed", "large", "Coding"]);
  });
});

describe("flowHighlight", () => {
  const data = flow([
    path("task:coding", "group:large", "completed", 600, 100),
    path("task:coding", "group:large", "errored", 80, 20),
    path("task:admin", "group:small", "completed", 90, 10),
  ]);
  const graph = flowGraph(data);
  const names = (hover: Parameters<typeof flowHighlight>[2]) => {
    const lit = flowHighlight(data, graph, hover);
    return {
      nodes: [...lit.nodes].map((at) => graph.nodes[at].name).toSorted(),
      links: [...lit.links].map((at) => `${graph.nodes[graph.links[at].source].name} > ${graph.nodes[graph.links[at].target].name}`).toSorted(),
    };
  };
  const node = (name: string) => ({ type: "node" as const, index: graph.nodes.findIndex((item) => item.name === name) });

  it("lights every path through a hovered node and nothing else", () => {
    expect(names(node("Errored"))).toEqual({ nodes: ["Coding", "Errored", "large"], links: ["Errored > large", "large > Coding"] });
    expect(names(node("Admin work"))).toEqual({ nodes: ["Admin work", "Completed", "small"], links: ["Completed > small", "small > Admin work"] });
  });

  it("lights only the paths that cross a hovered link", () => {
    const index = graph.links.findIndex((link) => graph.nodes[link.source].name === "Completed" && graph.nodes[link.target].name === "large");
    expect(names({ type: "link", index })).toEqual({ nodes: ["Coding", "Completed", "large"], links: ["Completed > large", "large > Coding"] });
  });
});

describe("flowRows", () => {
  it("ranks work types by token share and reports the errored part of each", () => {
    const rows = flowRows(
      flow([
        path("task:admin", "group:small", "completed", 90, 10),
        path("task:coding", "group:large", "completed", 600, 100),
        path("task:coding", "group:large", "errored", 150, 50),
      ]),
    );

    expect(rows).toEqual([
      { profileId: "task:coding", name: "Coding", requests: 2, inputTokens: 750, outputTokens: 150, erroredTokens: 200, share: 0.9 },
      { profileId: "task:admin", name: "Admin work", requests: 1, inputTokens: 90, outputTokens: 10, erroredTokens: 0, share: 0.1 },
    ]);
  });
});

describe("work type setup", () => {
  it.each([
    { name: "defaults", items: DEFAULT_WORK_TYPES, error: null },
    { name: "nothing filled in", items: [{ name: " ", description: "" }], error: "Add at least one work type" },
    { name: "missing description", items: [{ name: "Coding", description: " " }], error: "Give every work type a name and a description" },
    {
      name: "same name in another case",
      items: [
        { name: "Coding", description: "a" },
        { name: " coding ", description: "b" },
      ],
      error: "Work type names must be unique",
    },
  ])("validates $name", ({ items, error }) => {
    expect(workTypesError(items)).toBe(error);
  });

  it("sends trimmed work types without the blank rows", () => {
    expect(cleanWorkTypes([{ name: " Coding ", description: " New code " }, { name: "", description: "" }])).toEqual([
      { name: "Coding", description: "New code" },
    ]);
  });

  it.each([
    { name: "the gateway default when it is offered", options: ["a", "b"], preferred: "b", chosen: "b" },
    { name: "the first offered model otherwise", options: ["a", "b"], preferred: "gone", chosen: "a" },
    { name: "nothing when no model is offered", options: [], preferred: "b", chosen: "" },
  ])("picks $name", ({ options, preferred, chosen }) => {
    expect(classifierChoice(options, preferred)).toBe(chosen);
  });
});
