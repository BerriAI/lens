import type { Prompt } from "./prompts";

const hour = 3_600_000;

export function demoPrompts(now: number): Prompt[] {
  return [
    {
      name: "support/triage",
      tags: ["support"],
      versions: [
        {
          version: 1,
          body: {
            type: "chat",
            messages: [
              { role: "system", content: "You triage support tickets for {{product}}.\nReply with one label: bug, billing, or question." },
              { role: "user", content: "{{ticket}}" },
            ],
          },
          config: '{\n  "model": "gpt-6-luna",\n  "temperature": 0\n}',
          labels: [],
          message: "First version",
          author: "Alex Morgan",
          created: now - 240 * hour,
          traces: 1840,
        },
        {
          version: 2,
          body: {
            type: "chat",
            messages: [
              {
                role: "system",
                content:
                  "You triage support tickets for {{product}}.\nReply with one label: bug, billing, feature_request, or question.\nIf the customer is on the {{plan}} plan, add priority: high.",
              },
              { role: "user", content: "{{ticket}}" },
            ],
          },
          config: '{\n  "model": "gpt-6-luna",\n  "temperature": 0\n}',
          labels: ["production"],
          message: "Add feature_request label and plan priority",
          author: "Alex Morgan",
          created: now - 72 * hour,
          traces: 12906,
        },
        {
          version: 3,
          body: {
            type: "chat",
            messages: [
              {
                role: "system",
                content:
                  "You triage support tickets for {{product}}.\nReply with JSON: {\"label\": bug | billing | feature_request | question, \"priority\": low | high}.\nIf the customer is on the {{plan}} plan, set priority to high.",
              },
              { role: "user", content: "{{ticket}}" },
            ],
          },
          config: '{\n  "model": "gpt-6-luna",\n  "temperature": 0,\n  "response_format": { "type": "json_object" }\n}',
          labels: ["latest", "staging"],
          message: "Return JSON so the router can parse it",
          author: "Priya Shah",
          created: now - 5 * hour,
          traces: 312,
        },
      ],
    },
    {
      name: "support/reply-draft",
      tags: ["support"],
      versions: [
        {
          version: 1,
          body: {
            type: "chat",
            messages: [
              { role: "system", content: "Draft a reply in a {{tone}} tone. Cite the docs page when you use one." },
              { role: "user", content: "Ticket: {{ticket}}\n\nRelevant docs:\n{{docs}}" },
            ],
          },
          config: '{\n  "model": "claude-opus-5",\n  "max_tokens": 800\n}',
          labels: ["latest", "production"],
          message: "First version",
          author: "Priya Shah",
          created: now - 30 * hour,
          traces: 4410,
        },
      ],
    },
    {
      name: "research/summarize-sources",
      tags: ["research"],
      versions: [
        {
          version: 1,
          body: { type: "text", text: "Summarize the sources below in {{length}} bullet points for {{audience}}.\n\n{{sources}}" },
          config: '{\n  "model": "gpt-6-luna"\n}',
          labels: ["production"],
          message: "First version",
          author: "Sam Lee",
          created: now - 400 * hour,
          traces: 9122,
        },
        {
          version: 2,
          body: {
            type: "text",
            text: "Summarize the sources below in {{length}} bullet points for {{audience}}.\nQuote the source title after each bullet.\n\n{{sources}}",
          },
          config: '{\n  "model": "gpt-6-luna"\n}',
          labels: ["latest"],
          message: "Ask for source titles",
          author: "Sam Lee",
          created: now - 20 * hour,
          traces: 87,
        },
      ],
    },
    {
      name: "coding/review-diff",
      tags: ["coding"],
      versions: [
        {
          version: 1,
          body: {
            type: "chat",
            messages: [
              { role: "system", content: "Review the diff for bugs. Follow the rules in {{style_guide}}." },
              { role: "user", content: "{{diff}}" },
            ],
          },
          config: '{\n  "model": "claude-opus-5",\n  "temperature": 0.2\n}',
          labels: ["latest", "production"],
          message: "First version",
          author: "Alex Morgan",
          created: now - 96 * hour,
          traces: 2675,
        },
      ],
    },
  ];
}
