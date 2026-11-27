import { randomUUID } from "node:crypto";
import { createOpenAIClient, OpenAIError, OPENAI_UNAVAILABLE } from "./openai.ts";
import type { AssistantMessage, ChatMessage, ToolCall } from "./openai.ts";
import { SYSTEM_PROMPT, DRAFT_REMINDER, DRAFT_REMINDER_EN, draftReminderFor, languageHint, writesChinese } from "./prompt.ts";
import { dispatchTool, ToolInputError } from "./tools.ts";
import { AgentBackendError } from "./backend.ts";
import type { AgentBackend } from "./backend.ts";

export { HttpAgentBackend } from "./backend.ts";
export type { AgentBackend } from "./backend.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type Redact = (text: string) => { text: string; found: boolean };
export type AgentReply = {
  reply: string;
  artifacts: { kind: "order_draft" | "autogap_proposal"; data: JsonValue }[];
};

const MAX_MEMORY_TURNS = 20;
const TOOL_LIMIT = "工具查询已达到上限，请缩小问题范围后再试。";
const SECRET_NOTICE = "检测到疑似敏感凭证。请按钱包已泄露处理，将资金转到新钱包。如涉及 API 密钥，请立即撤销并更换。";
const SECRET_NOTICE_EN = "This looks like a secret credential. Treat the wallet as compromised and move its funds to a new wallet. If it is an API key, revoke and replace it now.";

// Redact decoded strings so JSON escapes cannot conceal a secret in arguments or results.
function redactJson(value: JsonValue, redact: Redact): JsonValue {
  if (typeof value === "string") return redact(value).text;
  if (Array.isArray(value)) {
    if (value.length >= 12 && value.every(item => typeof item === "string" && /^\p{L}[\p{L}\p{M}]*$/u.test(item))) {
      const joined = redact(value.join(" "));
      if (joined.found) return joined.text;
    }
    return value.map(item => redactJson(item, redact));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key).text, redactJson(item, redact)]));
  }
  return value;
}

function prepareCall(call: ToolCall, redact: Redact) {
  const name = redact(call.function.name);
  const id = redact(call.id);
  let argumentsJson = "{}";
  let containsSecret = name.found;
  const inspect = (text: string) => {
    const result = redact(text);
    containsSecret ||= result.found;
    return result;
  };
  try {
    const parsed = JSON.parse(call.function.arguments) as JsonValue;
    argumentsJson = JSON.stringify(redactJson(parsed, inspect));
  } catch {
    // Let the dispatcher reject malformed JSON without reflecting the raw input.
  }
  const safeCall: ToolCall = {
    type: "function",
    id: !id.found && /^[A-Za-z0-9_-]{1,128}$/.test(call.id) ? call.id : `call_${randomUUID()}`,
    function: {
      name: !name.found && /^[A-Za-z0-9_-]{1,64}$/.test(call.function.name) ? call.function.name : "invalid_tool",
      arguments: argumentsJson,
    },
  };
  return { safeCall, containsSecret, rawArguments: call.function.arguments };
}

export function createAgent({ backend, fetch, timeoutMs, maxToolIterations = 6 }: {
  backend: AgentBackend;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxToolIterations?: number;
}) {
  if (!Number.isSafeInteger(maxToolIterations) || maxToolIterations < 1) throw new Error("工具迭代上限无效。");
  const client = createOpenAIClient({ fetch, timeoutMs });
  const sessions = new Map<string, ChatMessage[][]>();
  const pending = new Map<string, Promise<AgentReply>>();

  async function runTurn(sessionId: string, input: ReturnType<Redact>): Promise<AgentReply> {
    const prior = sessions.get(sessionId) ?? [];
    const context: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }, ...prior.flat()];
    const turn: ChatMessage[] = [{ role: "user", content: input.text }];
    const artifacts: AgentReply["artifacts"] = [];
    const usedIds = new Set<string>();
    let remaining = maxToolIterations;

    function finish(reply: string): AgentReply {
      if (artifacts.some(item => item.kind === "order_draft")
        && !reply.includes(DRAFT_REMINDER) && !reply.includes(DRAFT_REMINDER_EN)) {
        reply = `${reply}\n\n${draftReminderFor(input.text)}`;
      }
      if (input.found) reply = `${writesChinese(input.text) ? SECRET_NOTICE : SECRET_NOTICE_EN}\n\n${reply}`;
      turn.push({ role: "assistant", content: reply });
      sessions.set(sessionId, [...prior, turn].slice(-MAX_MEMORY_TURNS));
      return { reply, artifacts };
    }

    while (true) {
      let message: AssistantMessage;
      try {
        message = await client.complete([...context, { role: "system", content: languageHint(input.text) }, ...turn], remaining > 0);
      } catch (error) {
        return finish(error instanceof OpenAIError ? error.message : OPENAI_UNAVAILABLE);
      }
      const content = message.content === null ? null : client.redact(message.content).text;
      const calls = message.tool_calls ?? [];
      if (!calls.length) return finish(content ?? OPENAI_UNAVAILABLE);
      if (calls.length > remaining) return finish(TOOL_LIMIT);
      const ids = new Set(calls.map(call => call.id));
      if (ids.size !== calls.length || calls.some(call => usedIds.has(call.id))) return finish(OPENAI_UNAVAILABLE);
      for (const id of ids) usedIds.add(id);
      remaining -= calls.length;

      const prepared = calls.map(call => prepareCall(call, client.redact));
      turn.push({ role: "assistant", content, tool_calls: prepared.map(call => call.safeCall) });
      for (const { safeCall, containsSecret, rawArguments } of prepared) {
        const { name } = safeCall.function;
        let result: JsonValue;
        try {
          if (containsSecret) throw new ToolInputError("工具参数包含疑似敏感凭证，已拒绝。");
          const data = await dispatchTool(backend, name, rawArguments);
          const serialized = JSON.stringify(data, (_, value) => typeof value === "bigint" ? String(value) : value) ?? "null";
          result = redactJson(JSON.parse(serialized) as JsonValue, client.redact);
          if (name === "draft_order") artifacts.push({ kind: "order_draft", data: result });
          if (name === "propose_autogap_change") artifacts.push({ kind: "autogap_proposal", data: result });
        } catch (error) {
          result = { error: error instanceof ToolInputError || error instanceof AgentBackendError ? client.redact(error.message).text
            : "本地工具暂时无法完成该操作，请检查引擎状态后再试。" };
        }
        turn.push({ role: "tool", tool_call_id: safeCall.id, content: JSON.stringify(result) });
      }
    }
  }

  return {
    chat(sessionId: string, text: string): Promise<AgentReply> {
      const input = client.redact(text);
      const previous = pending.get(sessionId)?.catch(() => {}) ?? Promise.resolve();
      const next = previous.then(() => runTurn(sessionId, input));
      pending.set(sessionId, next);
      return next.finally(() => {
        if (pending.get(sessionId) === next) pending.delete(sessionId);
      });
    },
  };
}
