import { randomUUID } from "node:crypto";
import { createOpenAIClient, OpenAIError } from "./openai.ts";
import type { AssistantMessage, ChatMessage, OpenAIErrorCode, ToolCall } from "./openai.ts";
import {
  SYSTEM_PROMPT, detectLanguage, draftReminderFor, isDraftReminder, languageHint, replyLanguageFromUi,
} from "./prompt.ts";
import type { ReplyLanguage } from "./prompt.ts";
import { dispatchTool, ToolInputError } from "./tools.ts";
import { AgentBackendError } from "./backend.ts";
import type { AgentBackend } from "./backend.ts";

export { HttpAgentBackend } from "./backend.ts";
export type { AgentBackend } from "./backend.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type Redact = (text: string) => { text: string; found: boolean };
export type ArtifactKind = "order_draft" | "autogap_proposal" | "limit_proposal" | "rebalance_plan";
export type AgentReply = {
  reply: string;
  language: ReplyLanguage;
  artifacts: { kind: ArtifactKind; data: JsonValue }[];
};
export type ChatOptions = { language?: string };

const MAX_MEMORY_TURNS = 20;
const ARTIFACT_TOOLS: Partial<Record<string, ArtifactKind>> = {
  draft_order: "order_draft", propose_autogap_change: "autogap_proposal", propose_limit_change: "limit_proposal",
  draft_rebalance: "rebalance_plan",
};

const MESSAGES: Record<"toolLimit" | "secret" | OpenAIErrorCode, Record<ReplyLanguage, string>> = {
  toolLimit: {
    zh: "工具查询已达到上限，请缩小问题范围后再试。",
    en: "The assistant reached its tool limit. Ask a narrower question and try again.",
    ko: "도구 호출 한도에 도달했습니다. 질문 범위를 좁혀 다시 시도해 주세요.",
  },
  secret: {
    zh: "检测到疑似敏感凭证。请按钱包已泄露处理，将资金转到新钱包。如涉及 API 密钥，请立即撤销并更换。",
    en: "This looks like a secret credential. Treat the wallet as compromised and move its funds to a new wallet. If it is an API key, revoke and replace it now.",
    ko: "민감한 자격 증명으로 보입니다. 지갑이 유출된 것으로 보고 자금을 새 지갑으로 옮기세요. API 키라면 즉시 폐기하고 교체하세요.",
  },
  unavailable: {
    zh: "对话服务暂时不可用，请稍后再试。",
    en: "Chat is temporarily unavailable. Try again later.",
    ko: "채팅 서비스를 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도해 주세요.",
  },
  auth: {
    zh: "对话服务鉴权失败，请检查服务端配置。",
    en: "The chat service rejected the API key. Check the server configuration.",
    ko: "채팅 서비스 인증에 실패했습니다. 서버 설정을 확인해 주세요.",
  },
  quota: {
    zh: "对话服务请求过多或配额不足，请稍后再试。",
    en: "The chat service is rate-limited or out of quota. Try again later.",
    ko: "요청이 너무 많거나 사용 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.",
  },
  timeout: {
    zh: "对话服务请求超时，请稍后再试。",
    en: "The chat service timed out. Try again later.",
    ko: "채팅 서비스 응답 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.",
  },
};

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

/** Fractional numbers are cut to six significant digits before the model sees them, so replies do not repeat
 * float noise such as 1.6445396999490498. Integers (timestamps, raw amounts, bps) are unchanged. */
export function roundForModel(value: JsonValue): JsonValue {
  if (typeof value === "number") return Number.isInteger(value) || !Number.isFinite(value) ? value : Number(value.toPrecision(6));
  if (Array.isArray(value)) return value.map(roundForModel);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, roundForModel(item)]));
  }
  return value;
}

/** Rounds by unit, judged from the key, so the model repeats tidy numbers: USDT to cents, bps and hours to one
 * decimal, percentages to two, shares to three. Other fractions keep six significant digits. */
export function tidyNumbers(value: JsonValue, key = ""): JsonValue {
  if (typeof value === "number" && Number.isFinite(value) && !Number.isInteger(value)) {
    // With 1-USDT radar quotes, rounding to cents or tenths of a bp can erase a route's profit or loss.
    if ((key === "netUsdt" && Math.abs(value) < 0.01)
      || ((key === "netBps" || key === "netEdgeBps") && Math.abs(value) < 0.1)) {
      return Number(value.toPrecision(3));
    }
    const digits = /usdt$/i.test(key) ? 2 : /(bps|hours|minutes)$/i.test(key) ? 1 : /pct$/i.test(key) ? 2
      : /^share/i.test(key) ? 3 : null;
    return digits === null ? Number(value.toPrecision(6)) : Number(value.toFixed(digits));
  }
  if (Array.isArray(value)) return value.map(item => tidyNumbers(item, key));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, tidyNumbers(item, name)]));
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

  async function runTurn(sessionId: string, input: ReturnType<Redact>, uiLanguage?: ReplyLanguage): Promise<AgentReply> {
    const prior = sessions.get(sessionId) ?? [];
    const language = detectLanguage(input.text, uiLanguage);
    const context: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }, ...prior.flat()];
    const hint: ChatMessage = { role: "system", content: languageHint(language) };
    const turn: ChatMessage[] = [{ role: "user", content: input.text }];
    const artifacts: AgentReply["artifacts"] = [];
    const usedIds = new Set<string>();
    let remaining = maxToolIterations;

    function finish(reply: string): AgentReply {
      if (artifacts.some(item => item.kind === "order_draft" || item.kind === "rebalance_plan") && !isDraftReminder(reply)) {
        reply = `${reply}\n\n${draftReminderFor(language)}`;
      }
      if (input.found) reply = `${MESSAGES.secret[language]}\n\n${reply}`;
      reply = client.redact(reply).text;
      turn.push({ role: "assistant", content: reply });
      sessions.set(sessionId, [...prior, turn].slice(-MAX_MEMORY_TURNS));
      return { reply, language, artifacts };
    }

    while (true) {
      let message: AssistantMessage;
      try {
        // The language hint goes last, after any tool results, where the model weighs it most.
        message = await client.complete([...context, ...turn, hint], remaining > 0);
      } catch (error) {
        return finish(MESSAGES[error instanceof OpenAIError ? error.code : "unavailable"][language]);
      }
      const calls = message.tool_calls ?? [];
      if (!calls.length) return finish(message.content ?? MESSAGES.unavailable[language]);
      if (calls.length > remaining) return finish(MESSAGES.toolLimit[language]);
      const ids = new Set(calls.map(call => call.id));
      if (ids.size !== calls.length || calls.some(call => usedIds.has(call.id))) return finish(MESSAGES.unavailable[language]);
      for (const id of ids) usedIds.add(id);
      remaining -= calls.length;

      const prepared = calls.map(call => prepareCall(call, client.redact));
      const content = message.content === null ? null : client.redact(message.content).text;
      turn.push({ role: "assistant", content, tool_calls: prepared.map(call => call.safeCall) });
      for (const { safeCall, containsSecret, rawArguments } of prepared) {
        const { name } = safeCall.function;
        let result: JsonValue;
        try {
          if (containsSecret) throw new ToolInputError("工具参数包含疑似敏感凭证，已拒绝。");
          if (name === "cancel_order" && !/\bcancel\b|取消|撤销|撤单|취소/i.test(input.text)) {
            throw new ToolInputError("Ask the user to confirm the cancellation with an explicit cancel word.");
          }
          const data = await dispatchTool(backend, name, rawArguments);
          const serialized = JSON.stringify(data, (_, value) => typeof value === "bigint" ? String(value) : value) ?? "null";
          result = redactJson(JSON.parse(serialized) as JsonValue, client.redact);
          const kind = ARTIFACT_TOOLS[name];
          if (kind) artifacts.push({ kind, data: result });
        } catch (error) {
          result = { error: error instanceof ToolInputError || error instanceof AgentBackendError ? client.redact(error.message).text
            : "本地工具暂时无法完成该操作，请检查引擎状态后再试。" };
        }
        turn.push({ role: "tool", tool_call_id: safeCall.id, content: JSON.stringify(tidyNumbers(roundForModel(result))) });
      }
    }
  }

  return {
    chat(sessionId: string, text: string, options: ChatOptions = {}): Promise<AgentReply> {
      const input = client.redact(text);
      const uiLanguage = replyLanguageFromUi(options.language);
      const previous = pending.get(sessionId)?.catch(() => {}) ?? Promise.resolve();
      const next = previous.then(() => runTurn(sessionId, input, uiLanguage));
      pending.set(sessionId, next);
      return next.finally(() => {
        if (pending.get(sessionId) === next) pending.delete(sessionId);
      });
    },
  };
}
