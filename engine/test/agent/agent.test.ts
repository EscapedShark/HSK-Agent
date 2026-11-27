import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { chatInTerminal } from "../../src/agent/cli.ts";
import { createAgent } from "../../src/agent/index.ts";
import type { AgentBackend } from "../../src/agent/index.ts";
import { createOpenAIClient } from "../../src/agent/openai.ts";
import type { AssistantMessage, ChatMessage } from "../../src/agent/openai.ts";
import { DRAFT_REMINDER, DRAFT_REMINDER_EN, writesChinese } from "../../src/agent/prompt.ts";

const API_KEY = "test-only-key-for-hsk-agent";
const BASE_URL = "https://fake.local/v1";
const SEED = "abandon ability able about above absent absorb abstract absurd abuse access accident";
const PRIVATE_KEY = `0x${"1e".repeat(32)}`;
// Never read the real key in the repository's .env from tests.
process.env.HSK_ENV_FILE = join(tmpdir(), "hsk-test-no-such-env-file");
process.env.OPENAI_API_KEY = API_KEY;
process.env.OPENAI_BASE_URL = BASE_URL;
process.env.OPENAI_MODEL = "fake-model";

function fakeBackend(overrides: Partial<AgentBackend> = {}): AgentBackend {
  const unexpected = async (): Promise<never> => assert.fail("unexpected backend call");
  return {
    getMarket: unexpected, estimateWait: unexpected, draftOrder: unexpected, listOrders: unexpected,
    cancelOrder: unexpected, getReport: unexpected, getScoreboard: unexpected, getAutoGap: unexpected,
    proposeAutoGapChange: unexpected, proposeLimitChange: unexpected, safetyCheck: unexpected, ...overrides,
  };
}

type Request = { model: string; messages: ChatMessage[]; tool_choice: string; parallel_tool_calls: boolean; store: boolean };

function model(respond: (request: Request, index: number) => AssistantMessage | Response) {
  const requests: Request[] = [];
  const transport: typeof fetch = async (url, init) => {
    assert.equal(url, `${BASE_URL}/chat/completions`);
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${API_KEY}`);
    const request = JSON.parse(init?.body as string) as Request;
    const index = requests.push(request) - 1;
    const response = respond(request, index);
    return response instanceof Response ? response : Response.json({ choices: [{ message: response }] });
  };
  return { requests, fetch: transport };
}

function reply(content: string): AssistantMessage { return { role: "assistant", content }; }

function call(id: string, name: string, args: object | string, content: string | null = null): AssistantMessage {
  return { role: "assistant", content, tool_calls: [{
    id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  }] };
}

function lastToolResult(request: Request) {
  const message = request.messages.at(-1);
  assert.equal(message?.role, "tool");
  return { id: message.tool_call_id, data: JSON.parse(message.content) };
}

test("validated tool arguments reach the backend and each result feeds the next OpenAI request", async () => {
  const calls: unknown[] = [];
  const backend = fakeBackend({
    getMarket: async asset => { calls.push(asset); return { refMid: 2400 }; },
    estimateWait: async args => { calls.push(args); return { probability: 0.75, medianWaitMs: 1_800_000 }; },
  });
  const estimateArgs = { asset: "WETH", side: "buy", edge_bps: 25, horizon_hours: 12 };
  const api = model((request, index) => {
    assert.equal(request.model, "fake-model");
    assert.equal(request.store, false);
    assert.equal(request.parallel_tool_calls, false);
    if (index === 0) return call("call_market", "get_market", { asset: "WETH" });
    if (index === 1) {
      assert.deepEqual(lastToolResult(request), { id: "call_market", data: { refMid: 2400 } });
      return call("call_wait", "estimate_wait", estimateArgs);
    }
    assert.deepEqual(lastToolResult(request), { id: "call_wait", data: { probability: 0.75, medianWaitMs: 1_800_000 } });
    return reply("历史达标概率为 75%，未来等待时间仍有不确定性。");
  });
  const agent = createAgent({ backend, fetch: api.fetch });
  assert.match((await agent.chat("market", "看看行情和等待概率")).reply, /75%/);
  assert.deepEqual(calls, ["WETH", estimateArgs]);
  assert.equal(api.requests.length, 3);
});

test("the default cap executes at most six calls and requests a tool-free final answer", async () => {
  let calls = 0;
  const backend = fakeBackend({ listOrders: async () => { calls++; return []; } });
  const api = model((_request, index) => call(`call_${index}`, "list_orders", {}));
  const agent = createAgent({ backend, fetch: api.fetch });
  assert.match((await agent.chat("cap", "循环调用")).reply, /达到上限/);
  assert.equal(calls, 6);
  assert.equal(api.requests.length, 7);
  assert.equal(api.requests.at(-1)?.tool_choice, "none");
  assert.equal(lastToolResult(api.requests.at(-1)!).id, "call_5");
});

test("draft and strategy proposal artifacts stay inactive, including when the final API call fails", async () => {
  const draft = { id: "draft-123", summary: "WETH 买单草稿", status: "draft" };
  const proposal = { asset: "WETH", applied: false, changes: { enabled: true } };
  let drafts = 0;
  const backend = fakeBackend({
    draftOrder: async args => { assert.equal(args.amount_usdt, 50); drafts++; return draft; },
    proposeAutoGapChange: async args => { assert.equal(args.enabled, true); return proposal; },
  });
  const api = model((_request, index) => {
    if (index === 0) return call("call_draft", "draft_order", { kind: "smart", asset: "WETH", side: "buy", amount_usdt: 50 });
    if (index === 1) return call("call_proposal", "propose_autogap_change", { asset: "WETH", enabled: true });
    return Response.json({ error: API_KEY }, { status: 503 });
  });
  const agent = createAgent({ backend, fetch: api.fetch });
  const result = await agent.chat("draft", "拟一份买单和策略设置");
  assert.equal(drafts, 1);
  assert.ok(result.reply.includes(DRAFT_REMINDER));
  assert.match(result.reply, /暂时不可用/);
  assert.deepEqual(result.artifacts, [{ kind: "order_draft", data: draft }, { kind: "autogap_proposal", data: proposal }]);
});

test("English messages get the English draft reminder and secret notice", async () => {
  const draft = { id: "draft-en", summary: "draft", status: "draft" };
  const backend = fakeBackend({ draftOrder: async () => draft });
  const api = model((_request, index) => {
    if (index === 0) return call("call_draft", "draft_order", { kind: "smart", asset: "WETH", side: "buy", amount_usdt: 50 });
    return reply("Drafted a 50 USDT WETH buy.");
  });
  const agent = createAgent({ backend, fetch: api.fetch });
  const drafted = await agent.chat("en", "Buy 50 USDT of ETH within a day");
  assert.match(api.requests[0].messages.at(-2)?.content ?? "", /^The user wrote this message in English/);
  assert.ok(drafted.reply.includes(DRAFT_REMINDER_EN));
  assert.ok(!drafted.reply.includes(DRAFT_REMINDER));

  const secretApi = model(() => reply("Please never share it."));
  const secretAgent = createAgent({ backend: fakeBackend(), fetch: secretApi.fetch });
  const warned = await secretAgent.chat("en-secret", `my words are ${SEED}`);
  assert.match(warned.reply, /^This looks like a secret credential\./);
  assert.ok(!warned.reply.includes("abandon"));
  assert.ok(writesChinese("起草买单") && !writesChinese("buy ETH [敏感信息已隐藏]"));
});

test("unknown tools, malformed JSON and overflowing optional numbers reach no backend method", async () => {
  let drafts = 0;
  const backend = fakeBackend({ draftOrder: async () => { drafts++; return {}; } });
  const api = model((request, index) => {
    if (index === 0) return call("unknown", "confirm_order", { order_id: "draft-123" });
    if (index === 1) {
      assert.match(lastToolResult(request).data.error, /未知或未授权/);
      return call("invalid", "list_orders", '{"x":');
    }
    if (index === 2) {
      assert.match(lastToolResult(request).data.error, /有效的 JSON/);
      return call("overflow", "draft_order", '{"kind":"smart","asset":"WETH","side":"buy","amount_usdt":50,"max_premium_pct":1e400}');
    }
    assert.match(lastToolResult(request).data.error, /max_premium_pct/);
    return reply("工具输入无效。");
  });
  const agent = createAgent({ backend, fetch: api.fetch });
  assert.match((await agent.chat("invalid", "运行这些工具")).reply, /工具输入无效/);
  assert.equal(drafts, 0);
});

test("session memory keeps whole turns, isolates sessions and serializes messages in one session", async () => {
  const api = model((_request, index) => reply(`回复 ${index}`));
  const agent = createAgent({ backend: fakeBackend(), fetch: api.fetch });
  async function send(index: number) { await agent.chat("primary", `消息 ${index}`); }
  await Promise.all([send(0), send(1)]);
  const conversation = (index: number) => api.requests[index].messages.slice(1).filter(message => message.role !== "system")
    .map(message => message.content);
  assert.deepEqual(conversation(1), ["消息 0", "回复 0", "消息 1"]);
  // The per-turn language hint sits just before the current user message and is not kept in memory.
  assert.deepEqual(api.requests[1].messages.slice(-2).map(message => message.role), ["system", "user"]);
  assert.equal(api.requests[1].messages.filter(message => message.role === "system").length, 2);
  for (let index = 2; index < 21; index++) await send(index);
  await agent.chat("other", "另一会话");
  await send(21);
  assert.deepEqual(conversation(21), ["另一会话"]);
  const recent = api.requests[22].messages.filter(message => message.role === "user");
  assert.equal(recent.length, 21);
  assert.equal(recent[0].content, "消息 1");
  assert.equal(recent.at(-1)?.content, "消息 21");
});

test("both directions redact credentials in requests, tool results, memory and terminal output", async () => {
  const rawArguments = `{"order_id":"${PRIVATE_KEY.replace('0', '\\u0030')}"}`;
  let cancellationAttempts = 0;
  const backend = fakeBackend({
    listOrders: async () => ({ nested: [{ secret: SEED.replaceAll(" ", "\n") }], seedArray: SEED.split(" "), key: API_KEY }),
    cancelOrder: async () => { cancellationAttempts++; return {}; },
  });
  const api = model((request, index) => {
    const body = JSON.stringify(request);
    for (const value of [SEED, PRIVATE_KEY, API_KEY, "abandon\\nability"]) assert.equal(body.includes(value), false);
    if (index === 0) return call("call_list", "list_orders", {}, `凭证 ${PRIVATE_KEY}`);
    if (index === 1) {
      assert.match(lastToolResult(request).data.nested[0].secret, /敏感信息已隐藏/);
      assert.match(lastToolResult(request).data.seedArray, /敏感信息已隐藏/);
      return call("call_cancel", "cancel_order", rawArguments);
    }
    if (index === 2) {
      assert.match(lastToolResult(request).data.error, /疑似敏感凭证/);
      return reply(`这里是 ${SEED} 及 ${API_KEY}`);
    }
    return reply("后续回复。");
  });
  const agent = createAgent({ backend, fetch: api.fetch });
  let stdout = "";
  const output = new Writable({ write(chunk, _encoding, done) { stdout += chunk; done(); } });
  await chatInTerminal(agent, {
    input: Readable.from([`助记词：${SEED} 私钥：${PRIVATE_KEY} 密钥：${API_KEY}\n后续消息\n/exit\n`]), output,
  });
  assert.equal(cancellationAttempts, 0);
  assert.equal(api.requests.length, 4);
  assert.match(stdout, /将资金转到新钱包/);
  assert.match(stdout, /敏感信息已隐藏/);
  assert.match(stdout, /后续回复/);
  for (const value of [SEED, PRIVATE_KEY, API_KEY]) assert.equal(stdout.includes(value), false);
});

test("transport failures and API error bodies never surface the API key in errors", async () => {
  const failures: [typeof fetch, RegExp][] = [
    [async () => { throw new Error(API_KEY, { cause: API_KEY }); }, /暂时不可用/],
    [async () => Response.json({ error: { message: API_KEY } }, { status: 401 }), /鉴权失败/],
    [async () => Response.json({ error: { message: API_KEY } }, { status: 429 }), /配额不足/],
    [async () => new Response(`not json ${API_KEY}`), /暂时不可用/],
    [async () => Response.json({ choices: [{ message: { secret: API_KEY } }] }), /暂时不可用/],
  ];
  for (const [fetch, expected] of failures) {
    const client = createOpenAIClient({ fetch });
    await assert.rejects(client.complete([], true), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, expected);
      assert.equal(error.stack?.includes(API_KEY), false);
      assert.equal(error.cause, undefined);
      return true;
    });
    const agent = createAgent({ backend: fakeBackend(), fetch });
    assert.match((await agent.chat("error", "你好")).reply, expected);
  }
});

test("OpenAI timeout includes a stalled response body and aborts the injected transport", async () => {
  let signal: AbortSignal | null | undefined;
  const fetch: typeof globalThis.fetch = async (_, init) => {
    signal = init?.signal;
    return new Response(new ReadableStream());
  };
  const agent = createAgent({ backend: fakeBackend(), fetch, timeoutMs: 10 });
  assert.match((await agent.chat("timeout", "你好")).reply, /超时/);
  assert.equal(signal?.aborted, true);
});
