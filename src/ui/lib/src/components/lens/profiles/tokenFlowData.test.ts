import { describe, expect, it } from "vitest";
import type { ProfilesFlow } from "./schemas";
import { classifierChoice, cleanWorkTypes, DEFAULT_WORK_TYPES, flowChartHeight, flowGraph, flowHighlight, flowRows, selectableWorkType, workTypesError } from "./tokenFlowData";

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
  it.each(["model", "work type"])("adds height when the %s column has many nodes", (column) => {
    const graph = flowGraph(flow(Array.from({ length: 12 }, (_, index) =>
      column === "model"
        ? path("task:coding", `group:model-${index}`, "completed", 100, 1)
        : path(`task:work-${index}`, "group:model", "completed", 100, 1),
    )));
    expect(flowChartHeight(graph.nodes)).toBe(420);
  });

  it("links total to work type to model to outcome by input plus output tokens, largest first", () => {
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
    expect(graph.nodes.map((node) => `${node.kind} ${node.name} ${node.value}`)).toEqual([
      "total Total tokens 1100",
      "profile Coding 1000",
      "profile Admin work 100",
      "model large 800",
      "model small 300",
      "outcome Completed 1000",
      "outcome Errored 100",
    ]);
    expect(graph.links.map(named).toSorted()).toEqual(
      [
        "Total tokens > Coding: 1000",
        "Total tokens > Admin work: 100",
        "Coding > large: 800",
        "Coding > small: 200",
        "Admin work > small: 100",
        "large > Completed: 700",
        "large > Errored: 100",
        "small > Completed: 200",
        "small > Completed: 100",
      ].toSorted(),
    );
  });

  it("leaves out paths without tokens so no empty node is drawn", () => {
    const graph = flowGraph(flow([path("task:coding", "group:large", "completed", 10, 0), path("task:admin", "group:small", "errored", 0, 0)]));

    expect(graph.nodes.map((node) => node.name)).toEqual(["Total tokens", "Coding", "large", "Completed"]);
  });

  it("uses spend for widths and sorting in Cost mode, excluding unknown cost", () => {
    const graph = flowGraph(flow([
      { ...path("task:coding", "group:large", "completed", 500, 10), spend_usd: 2 },
      { ...path("task:admin", "group:small", "errored", 2, 0), spend_usd: 6 },
      path("task:coding", "group:unpriced", "completed", 5000, 1),
    ]), "cost");
    expect(graph.total).toBe(8);
    expect(graph.nodes.map((node) => [node.name, node.value])).toEqual([
      ["Total cost", 8], ["Admin work", 6], ["Coding", 2], ["small", 6], ["large", 2], ["Errored", 6], ["Completed", 2],
    ]);
    expect(graph.links.map(({ value }) => value)).toEqual([6, 2, 6, 2, 6, 2]);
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
    expect(names(node("Errored"))).toEqual({ nodes: ["Coding", "Errored", "Total tokens", "large"], links: ["Coding > large", "Total tokens > Coding", "large > Errored"] });
    expect(names(node("Admin work"))).toEqual({ nodes: ["Admin work", "Completed", "Total tokens", "small"], links: ["Admin work > small", "Total tokens > Admin work", "small > Completed"] });
  });

  it("lights only the paths that cross a hovered link", () => {
    const index = graph.links.findIndex((link) => graph.nodes[link.source].name === "large" && graph.nodes[link.target].name === "Completed");
    expect(names({ type: "link", index })).toEqual({ nodes: ["Coding", "Completed", "Total tokens", "large"], links: ["Coding > large", "Total tokens > Coding", "large > Completed"] });
  });

  it("scopes a work type band to its model, but a work type node to all its models", () => {
    const index = graph.links.findIndex((link) => graph.nodes[link.source].name === "Coding" && graph.nodes[link.target].name === "large");
    expect(selectableWorkType(graph, { type: "link", index })).toEqual({ id: "task:coding", model: "group:large" });
    expect(selectableWorkType(graph, node("Admin work"))).toEqual({ id: "task:admin" });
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
