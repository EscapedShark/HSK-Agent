import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { createAgent, HttpAgentBackend } from "./index.ts";
import type { AgentReply } from "./index.ts";

export async function chatInTerminal(agent: { chat: (sessionId: string, text: string) => Promise<AgentReply> }, {
  input = process.stdin,
  output = process.stdout,
}: {
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  output?: NodeJS.WritableStream;
} = {}) {
  // A TTY in raw mode lets readline handle editing without echoing sensitive input.
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const lines = createInterface({ input, output: silent, terminal: Boolean(input.isTTY), historySize: 0, crlfDelay: Infinity });
  const prompt = () => { if (input.isTTY) output.write("你 > "); };
  if (input.isTTY) output.write("HSKSwap 对话。输入一行消息并回车，输入 /exit 退出。输入内容不会回显。\n");
  try {
    prompt();
    for await (const line of lines) {
      const text = line.trim();
      if (text === "/exit") break;
      if (text) {
        const { reply } = await agent.chat("terminal", text);
        output.write(`助手 > ${reply}\n`);
      }
      prompt();
    }
  } finally {
    lines.close();
    silent.end();
  }
}

if (import.meta.main) {
  let agent: ReturnType<typeof createAgent> | undefined;
  try {
    agent = createAgent({ backend: new HttpAgentBackend() });
  } catch (error) {
    // Both constructors use fixed, localized configuration errors.
    process.stderr.write(`${error instanceof Error ? error.message : "无法启动对话。"}\n`);
    process.exitCode = 1;
  }
  if (agent) {
    try {
      await chatInTerminal(agent);
    } catch {
      process.stderr.write("终端对话已中断。\n");
      process.exitCode = 1;
    }
  }
}
