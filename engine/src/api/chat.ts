import { createAgent } from "../agent/index.ts";
import type { AgentBackend } from "../agent/index.ts";
import { readDotEnv } from "../agent/env.ts";
import { OpenAIError } from "../agent/openai.ts";
import { redactSecrets } from "../agent/redact.ts";
import { RequestError } from "./request.ts";

export type ChatAgentFactory = (options: { backend: AgentBackend }) => Pick<ReturnType<typeof createAgent>, "chat">;

function redactJson(value: unknown, apiKey: string): unknown {
  if (typeof value === "string") return redactSecrets(value, apiKey).text;
  if (Array.isArray(value)) {
    if (value.length >= 12 && value.every(item => typeof item === "string" && /^\p{L}[\p{L}\p{M}]*$/u.test(item))) {
      const joined = redactSecrets(value.join(" "), apiKey);
      if (joined.found) return joined.text;
    }
    return value.map(item => redactJson(item, apiKey));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      redactSecrets(key, apiKey).text, redactJson(item, apiKey),
    ]));
  }
  return value;
}

export function createChatRoute(backend: AgentBackend, createChatAgent: ChatAgentFactory = createAgent) {
  let active: { agent: ReturnType<ChatAgentFactory>; apiKey: string } | undefined;
  return async function chat(body: Record<string, unknown>) {
    let apiKey: string | undefined;
    try {
      // Read on every request, so a key added or changed in .env works without restarting the engine.
      // The project's .env wins over the process environment (a stale machine-wide key was found).
      apiKey = readDotEnv().OPENAI_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
    } catch {
      throw new RequestError(503, "无法读取对话配置，请检查仓库根目录的 .env。");
    }
    if (!apiKey) {
      return { status: 503, body: {
        error: "OPENAI_API_KEY not set",
        guidance: "请在仓库根目录的 .env 中设置 OPENAI_API_KEY，保存后直接重试，无需重启引擎。",
      } };
    }
    const { sessionId, message, language } = body;
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 128) {
      throw new RequestError(400, "sessionId 必须是 1 到 128 个字符的非空字符串。");
    }
    if (typeof message !== "string" || !message.trim()) {
      throw new RequestError(400, "message 必须是非空字符串。");
    }
    let current: NonNullable<typeof active>;
    try {
      // A changed key gets a new agent; conversation memory is kept while the key stays the same.
      current = active?.apiKey === apiKey ? active : { agent: createChatAgent({ backend }), apiKey };
    } catch {
      throw new RequestError(503, "无法启动对话服务，请检查仓库根目录的 .env。");
    }
    active = current;
    try {
      // The dashboard language only decides replies to messages without letters, such as "50".
      const options = typeof language === "string" && language.length <= 16 ? { language } : {};
      return { status: 200, body: redactJson(await current.agent.chat(sessionId, message, options), current.apiKey) };
    } catch (error) {
      // OpenAIError messages are fixed, localized strings (auth, quota, timeout), safe to show.
      throw new RequestError(500, error instanceof OpenAIError ? error.message : "对话服务暂时不可用，请稍后再试。");
    }
  };
}
