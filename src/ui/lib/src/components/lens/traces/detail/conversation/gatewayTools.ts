import type { Span, SpanDetail, TraceToolCall } from "../../types";
import type { ConversationItem } from "./conversation";

export function pairGatewayTools(
  items: ConversationItem[],
  details: ReadonlyMap<string, SpanDetail>,
  equalArgs: (a: unknown, b: unknown) => boolean,
  branch: (span: Span) => string | undefined,
): ConversationItem[] {
  const gateway = (item: ConversationItem) =>
    item.span.type === "llm" && details.get(item.span.span_id)?.attributes["lens.capture.source"] === "gateway";
  if (!items.some(gateway)) return items;
  const calls = new Map<string, { call: TraceToolCall; time: number; branch: string | undefined }>();
  const results = new Map<string, { content: string; time: number }>();
  for (const item of items.filter(gateway)) {
    for (const message of item.messages) {
      if (message.role === "tool" && message.tool_call_id && !results.has(message.tool_call_id)) {
        results.set(message.tool_call_id, { content: message.content, time: item.span.start_offset_ms });
      }
      for (const call of message.tool_calls ?? []) {
        if (call.id && !calls.has(call.id)) {
          calls.set(call.id, { call, time: item.span.start_offset_ms, branch: branch(item.span) });
        }
      }
    }
  }
  const native = new Set<string>();
  for (const item of items) {
    if (item.span.type !== "tool" || !item.toolCall) continue;
    const attrs = details.get(item.span.span_id)?.attributes;
    const id = attrs?.["gen_ai.tool.call.id"] || attrs?.["tool_use_id"] || attrs?.["tool.id"] || attrs?.["call_id"];
    if (id) {
      native.add(id);
      continue;
    }
    const time = item.span.start_offset_ms;
    const nativeBranch = branch(item.span);
    const matches = [...calls].filter(
      ([id, issued]) =>
        issued.branch === nativeBranch &&
        issued.call.name === item.toolCall?.name &&
        issued.time <= time &&
        time <= (results.get(id)?.time ?? Infinity) &&
        equalArgs(issued.call.args, item.toolCall.args),
    );
    if (matches.length === 1) native.add(matches[0][0]);
  }
  return items.map((item) =>
    !gateway(item)
      ? item
      : {
          ...item,
          gatewayModel: true,
          messages: item.messages.flatMap((message) => {
            const id = message.tool_call_id;
            if (message.role === "tool" && id && (calls.has(id) || native.has(id))) return [];
            if (!message.tool_calls?.length) return [message];
            return [
              {
                ...message,
                tool_calls: message.tool_calls.flatMap((call) => {
                  if (!call.id) return [call];
                  if (native.has(call.id) || calls.get(call.id)?.call !== call) return [];
                  return [{ ...call, client: { result: results.get(call.id)?.content } }];
                }),
              },
            ];
          }),
        },
  );
}
