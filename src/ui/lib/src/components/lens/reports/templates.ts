import type { ReportTemplate } from "./types";

export interface ReportPreset {
  id: string;
  title: string;
  audience: string;
  template: ReportTemplate;
  question: string;
  instructions: string;
}

export const REPORT_PRESETS: readonly ReportPreset[] = [
  {
    id: "cost",
    title: "Cost efficiency",
    audience: "Coding agents",
    template: "cost",
    question: "How can we make our coding agents more cost-efficient?",
    instructions:
      "Compare recorded spend with the engineering work being done. Examine repeated repository exploration, failed commands, oversized tool output, growing context, and avoidable model turns. Look for routine work that could use a lighter model, but require an evaluation before recommending a switch. Prioritize concrete changes that reduce unnecessary work while preserving quality. Separate measured costs from estimated impact and explain missing telemetry.",
  },
  {
    id: "workflows",
    title: "Engineering workflows",
    audience: "Coding agents",
    template: "questions",
    question: "Which coding workflows should we improve or turn into shared tools?",
    instructions:
      "Group the observed work into useful engineering tasks such as implementation, debugging, testing, code review, and understanding a codebase. Look for repeated setup, repository explanations, and corrections across sessions. Identify opportunities for a shared instruction, script, or skill, with specific examples. Compare resource use only where measured data supports it. Do not infer developer productivity, team-wide frequency, or shipped changes from a small sample.",
  },
  {
    id: "resolution",
    title: "Resolution quality",
    audience: "Support agents",
    template: "custom",
    question: "What should we fix first to help our support agents resolve requests?",
    instructions:
      "Examine the customer's goal, the steps the agent took, and the visible outcome. Look for repeated troubleshooting, unresolved requests, misleading answers, and unnecessary or missing escalations. Separate a successful resolution from a polite final response. Compare representative successful and unsuccessful conversations, cite the evidence, and recommend specific changes to guidance, tools, or escalation rules.",
  },
  {
    id: "knowledge",
    title: "Knowledge gaps",
    audience: "Support agents",
    template: "custom",
    question: "Which knowledge gaps should we fix for our support agents?",
    instructions:
      "Look for recurring questions that the agent cannot answer, failed retrieval, outdated or conflicting guidance, and answers that require a human correction. Distinguish missing documentation from a retrieval or tool problem. Suggest concrete documentation or product improvements, backed by conversations. Never claim an answer is incorrect unless the traces contain evidence to establish that.",
  },
  {
    id: "tools",
    title: "Tool reliability",
    audience: "Tool-using agents",
    template: "custom",
    question: "Which tool failures should we fix first?",
    instructions:
      "Inspect tool errors, repeated calls, permission failures, unusable results, and workarounds. Distinguish a recovered error from a failed task. Group examples only when their evidence supports a shared cause. Explain which tool interaction should change and how to verify the improvement. State where tool content or timing is unavailable; do not turn inferred retries into measured waste.",
  },
  {
    id: "misuse",
    title: "Unexpected usage",
    audience: "Any agent",
    template: "misuse",
    question: "Where do our agents need clearer usage boundaries?",
    instructions:
      "Look for unrelated requests, attempts to bypass restrictions, and instructions from tool output that redirect the agent. Distinguish legitimate troubleshooting from misuse. Do not invent company policies or infer a person's intent. Describe the observed behavior, the agent's response, and checks the team could validate on past sessions.",
  },
];

export const CUSTOM_REPORT: ReportPreset = {
  id: "custom",
  title: "Custom report",
  audience: "Any agent",
  template: "custom",
  question: "",
  instructions: "",
};
