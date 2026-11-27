import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { chatInTerminal } from "../../src/agent/cli.ts";
import { createAgent, roundForModel, tidyNumbers } from "../../src/agent/index.ts";
import type { AgentBackend } from "../../src/agent/index.ts";
import { createOpenAIClient } from "../../src/agent/openai.ts";
import type { AssistantMessage, ChatMessage } from "../../src/agent/openai.ts";
import { DRAFT_REMINDER, DRAFT_REMINDER_EN, DRAFT_REMINDER_KO, detectLanguage, writesChinese } from "../../src/agent/prompt.ts";
import { createReviewer } from "../../src/agent/review.ts";
import { createReviewRoutes } from "../../src/api/review.ts";
import { HIDDEN } from "../../src/agent/redact.ts";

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
    backtestAutoGap: unexpected, getOpportunities: unexpected,
    proposeAutoGapChange: unexpected, proposeLimitChange: unexpected, getAiReview: unexpected, safetyCheck: unexpected,
    draftRebalance: unexpected,
    ...overrides,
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
  // The per-turn language hint is always the final message, right after the newest tool result.
  assert.equal(request.messages.at(-1)?.role, "system");
  const message = request.messages.at(-2);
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

test("chat requires an explicit cancel word in the latest user message before dispatch", async () => {
  const ids: string[] = [];
  const backend = fakeBackend({ cancelOrder: async id => { ids.push(id); return { status: "cancelled" }; } });
  const api = model((_request, i) => i % 2 === 0 ? call("cancel", "cancel_order", { order_id: "order-1" }) : reply("OK"));
  const agent = createAgent({ backend, fetch: api.fetch });
  for (const [text, allowed] of [
    ["Can you list my orders?", false], ["CANCEL order-1", true], ["Show uncancelled orders", false],
    ["取消订单", true], ["撤销订单", true], ["撤单", true], ["주문 취소", true], ["Show that order", false],
  ] as const) {
    const before = ids.length;
    await agent.chat("same-session", text);
    const data = lastToolResult(api.requests.at(-1)!).data;
    if (allowed) assert.equal(data.status, "cancelled");
    else assert.match(data.error, /confirm/);
    assert.equal(ids.length, before + Number(allowed));
  }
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
  assert.match(api.requests[0].messages.at(-1)?.content ?? "", /^The user wrote this message in English/);
  assert.match(api.requests[1].messages.at(-1)?.content ?? "", /^The user wrote this message in English/);
  assert.equal(drafted.language, "en");
  assert.ok(drafted.reply.includes(DRAFT_REMINDER_EN));
  assert.ok(!drafted.reply.includes(DRAFT_REMINDER));

  const secretApi = model(() => reply("Please never share it."));
  const secretAgent = createAgent({ backend: fakeBackend(), fetch: secretApi.fetch });
  const warned = await secretAgent.chat("en-secret", `my words are ${SEED}`);
  assert.match(warned.reply, /^This looks like a secret credential\./);
  assert.ok(!warned.reply.includes("abandon"));
  assert.ok(writesChinese("起草买单") && !writesChinese("buy ETH [敏感信息已隐藏]"));
});

test("Korean messages get Korean hints, reminders and errors; numberless messages follow the dashboard language", async () => {
  const draft = { id: "draft-ko", summary: "draft", status: "draft", amountUsdt: 50.123456789 };
  const backend = fakeBackend({ draftOrder: async () => draft });
  const api = model((_request, index) => {
    if (index === 0) return call("call_draft", "draft_order", { kind: "smart", asset: "WETH", side: "buy", amount_usdt: 50 });
    return reply("WETH 50 USDT 매수 초안을 만들었습니다.");
  });
  const agent = createAgent({ backend, fetch: api.fetch });
  const drafted = await agent.chat("ko", "하루 안에 ETH 50 USDT 매수해 줘");
  assert.equal(drafted.language, "ko");
  assert.match(api.requests[1].messages.at(-1)?.content ?? "", /한국어로만 답하세요/);
  assert.ok(drafted.reply.includes(DRAFT_REMINDER_KO));
  // The model sees numbers rounded by unit; the dashboard card keeps the exact draft.
  assert.equal(lastToolResult(api.requests[1]).data.amountUsdt, 50.12);
  assert.deepEqual(tidyNumbers({ pnlUsdt: 1.6445, edgeBps: -245.634, heldHours: 3.0453, sharePositive: 0.62551, price: 60753.7234 }),
    { pnlUsdt: 1.64, edgeBps: -245.6, heldHours: 3, sharePositive: 0.626, price: 60753.7 });
  assert.deepEqual(drafted.artifacts, [{ kind: "order_draft", data: draft }]);

  const failing = createAgent({ backend: fakeBackend(), fetch: async () => Response.json({}, { status: 429 }) });
  assert.match((await failing.chat("ko-error", "안녕하세요")).reply, /사용 한도/);
  const numbers = model(() => reply("ok"));
  await createAgent({ backend: fakeBackend(), fetch: numbers.fetch }).chat("ko-number", "50", { language: "ko" });
  assert.match(numbers.requests[0].messages.at(-1)?.content ?? "", /한국어/);
  assert.equal(detectLanguage("buy ETH [敏感信息已隐藏]"), "en");
  assert.equal(detectLanguage("ETH 사줘"), "ko");
  assert.equal(detectLanguage("买 ETH"), "zh");
  assert.equal(detectLanguage("100", "zh"), "zh");
  assert.deepEqual(roundForModel({ a: 1.6445396999490498, b: 1795745261936, c: [0.000123456789], d: "1.23456789" }),
    { a: 1.64454, b: 1795745261936, c: [0.000123457], d: "1.23456789" });
});

test("limit proposals come back as owner-signature artifacts", async () => {
  const proposal = { applied: false, requiresOwnerSignature: true, functions: ["setDailyLimits"], changes: { maxSwapsPerDay: 5 } };
  const backend = fakeBackend({ proposeLimitChange: async () => proposal });
  const api = model((_request, index) => index === 0
    ? call("call_limit", "propose_limit_change", { max_swaps_per_day: 5 }) : reply("Proposed 5 swaps a day."));
  const result = await createAgent({ backend, fetch: api.fetch }).chat("limits", "Limit trading to 5 swaps a day");
  assert.deepEqual(result.artifacts, [{ kind: "limit_proposal", data: proposal }]);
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
  // The per-turn language hint follows the current user message and is not kept in memory.
  assert.deepEqual(api.requests[1].messages.slice(-2).map(message => message.role), ["user", "system"]);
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

test("a successful structured review redacts echoed credentials before responding and persisting", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hsk-review-redact-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const echoed = { en: `Echo ${API_KEY}`, zh: API_KEY, ko: API_KEY };
  const api = model(() => reply(JSON.stringify({ headline: echoed, riskLevel: "watch", observations: [echoed],
    proposals: [{ asset: "WETH", reason: echoed, changes: { enabled: false } }] })));
  const reviewer = createReviewer({ dir, createCompleter: () => createOpenAIClient({ fetch: api.fetch }) });
  reviewer.attach({ probe: () => ({ nowMs: 0, fillCount: 0, assets: {} }), snapshot: async () => ({ evidence: "shadow" }),
    settings: () => null, withState: work => work(), applyLocked: async () => assert.fail("unexpected apply") });
  const response = await createReviewRoutes(reviewer)("/api/agent/reviews/run")!.run({}) as Awaited<ReturnType<typeof reviewer.latest>>;
  const review = response.review;
  assert.ok(review);
  for (const value of [review.headline, review.observations[0], review.proposals[0].reason]) {
    assert.deepEqual(value, { en: `Echo ${HIDDEN}`, zh: HIDDEN, ko: HIDDEN });
  }
  const log = await readFile(join(dir, "reviews.jsonl"), "utf8");
  assert.ok(!log.includes(API_KEY));
  assert.deepEqual(JSON.parse(log).review, review);
  await writeFile(join(dir, "reviews.jsonl"), log.replaceAll(HIDDEN, API_KEY));
  const restarted = createReviewer({ dir, createCompleter: () => createOpenAIClient({ fetch: api.fetch }) });
  assert.deepEqual((await restarted.latest()).review, review);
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
