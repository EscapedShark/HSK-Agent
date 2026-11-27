import { loadOpenAIConfig } from "./env.ts";
import { redactSecrets } from "./redact.ts";
import { withTimeout } from "./timeout.ts";
import { TOOL_DEFINITIONS } from "./tools.ts";

export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type AssistantMessage = { role: "assistant"; content: string | null; tool_calls?: ToolCall[] };
export type ChatMessage = AssistantMessage
  | { role: "system" | "user"; content: string }
  | { role: "tool"; tool_call_id: string; content: string };

export const OPENAI_UNAVAILABLE = "对话服务暂时不可用，请稍后再试。";

export class OpenAIError extends Error {}

function httpError(status: number) {
  if (status === 401 || status === 403) return new OpenAIError("对话服务鉴权失败，请检查服务端配置。");
  if (status === 429) return new OpenAIError("对话服务请求过多或配额不足，请稍后再试。");
  return new OpenAIError(OPENAI_UNAVAILABLE);
}

function parseMessage(payload: unknown): AssistantMessage {
  const data = payload as { choices?: { message?: Record<string, unknown> }[] } | null;
  const message = data?.choices?.[0]?.message;
  if (message?.role !== "assistant") throw new OpenAIError(OPENAI_UNAVAILABLE);

  let toolCalls: ToolCall[] | undefined;
  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(message.tool_calls)) throw new OpenAIError(OPENAI_UNAVAILABLE);
    toolCalls = message.tool_calls.map(call => {
      if (call?.type !== "function" || typeof call.id !== "string"
        || typeof call.function?.name !== "string" || typeof call.function?.arguments !== "string") {
        throw new OpenAIError(OPENAI_UNAVAILABLE);
      }
      return { id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } };
    });
  }
  const content = typeof message.content === "string" ? message.content
    : typeof message.refusal === "string" ? message.refusal : null;
  if (!content?.trim() && !toolCalls?.length) throw new OpenAIError(OPENAI_UNAVAILABLE);
  return { role: "assistant", content, ...(toolCalls?.length ? { tool_calls: toolCalls } : {}) };
}

export function createOpenAIClient({ fetch: transport = globalThis.fetch, timeoutMs = 30_000 }: {
  fetch?: typeof fetch;
  timeoutMs?: number;
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error("对话服务超时设置无效。");
  }
  const { apiKey, model, endpoint } = loadOpenAIConfig();
  return {
    redact: (text: string) => redactSecrets(text, apiKey),
    async complete(messages: readonly ChatMessage[], allowTools: boolean): Promise<AssistantMessage> {
      try {
        return await withTimeout(timeoutMs, async signal => {
          let response: Response;
          try {
            response = await transport(endpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
              body: JSON.stringify({
                model, messages, tools: TOOL_DEFINITIONS, parallel_tool_calls: false,
                tool_choice: allowTools ? "auto" : "none", store: false,
              }),
              redirect: "error", signal,
            });
          } catch {
            throw new OpenAIError(OPENAI_UNAVAILABLE);
          }
          if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            throw httpError(response.status);
          }
          // Untyped provider payloads and transport errors are never returned to callers.
          let payload: unknown;
          try {
            payload = await response.json();
          } catch {
            throw new OpenAIError(OPENAI_UNAVAILABLE);
          }
          return parseMessage(payload);
        }, () => new OpenAIError("对话服务请求超时，请稍后再试。"));
      } catch (error) {
        if (error instanceof OpenAIError) throw error;
        throw new OpenAIError(OPENAI_UNAVAILABLE);
      }
    },
  };
}
