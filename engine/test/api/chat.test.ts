import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { RunnerApi } from "../../src/api/runner.ts";
import { createServer } from "../../src/api/server.ts";
import { openStateStore } from "../../src/store/index.ts";

// Never read the real key in the repository's .env from tests.
process.env.HSK_ENV_FILE = join(tmpdir(), "hsk-test-no-such-env-file");

const FIXTURE_KEY = "fixture-credential-for-test-only";
const PAYLOAD = { sessionId: "dashboard-test", message: "起草买入 100 USDT 的 WETH 订单。" };

function setTestKey(t: TestContext, key: string) {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = key;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
}

async function fixture(t: TestContext, options: Parameters<typeof createServer>[0] = {}) {
  const server = createServer(options);
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const headers = { "Content-Type": "application/json", "X-HSK-Local": "1", Origin: origin };
  function post(path: string, body: unknown, requestHeaders: Record<string, string> = headers) {
    return fetch(origin + path, {
      method: "POST", headers: requestHeaders, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
  }
  return { headers, origin, post };
}

test("chat returns 503 and local setup guidance without an API key", async t => {
  setTestKey(t, "");
  const { post } = await fixture(t, { createChatAgent: () => assert.fail("agent created without credentials") });
  const response = await post("/api/agent/chat", PAYLOAD);
  assert.equal(response.status, 503);
  const data = await response.json();
  assert.equal(data.error, "OPENAI_API_KEY not set");
  assert.match(data.guidance, /请在仓库根目录的 \.env 中设置 OPENAI_API_KEY/);
});

test("chat uses the local POST guard and requires a JSON object with message and session", async t => {
  setTestKey(t, FIXTURE_KEY);
  const { headers, post } = await fixture(t, { createChatAgent: () => assert.fail("invalid request reached the agent") });
  for (const [requestHeaders, status] of [
    [{ "Content-Type": "application/json" }, 403],
    [{ ...headers, Origin: "https://example.com" }, 403],
    [{ ...headers, "Content-Type": "text/plain" }, 415],
    [headers, 400],
  ] as const) {
    const response = await post("/api/agent/chat", { ...PAYLOAD, message: "" }, requestHeaders);
    assert.equal(response.status, status);
    assert.equal(typeof (await response.json()).error, "string");
  }
});

test("chat passes the agent reply and shared runner draft to the dashboard for explicit confirmation", async t => {
  setTestKey(t, FIXTURE_KEY);
  const logDir = await mkdtemp(join(tmpdir(), "hsk-chat-"));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  const now = () => Date.parse("2026-11-26T12:00:00Z");
  const store = await openStateStore({ dir: join(logDir, "state"), nowMs: now() });
  const runner: RunnerApi = {
    mode: "shadow", store, riskLimits: { dailyLossLimitUsdt: 25 },
    getMarket: () => ({}), withState: callback => callback(),
    captureArrival: async () => ({ arrivalReference: null, immediateQuote: null }),
  };
  let agentInstances = 0;
  const { post, origin } = await fixture(t, { logDir, now, runner, createChatAgent: ({ backend }) => {
    agentInstances++;
    return {
      async chat(sessionId, message) {
        assert.equal(sessionId, PAYLOAD.sessionId);
        assert.equal(message, PAYLOAD.message);
        const draft = await backend.draftOrder({
          kind: "smart", asset: "WETH", side: "buy", amount_usdt: 100, deadline_hours: 1,
        }) as { id: string; amountInRaw: string; amountUsdt: number };
        return { reply: "已起草。", artifacts: [{ kind: "order_draft", data: draft }] };
      },
    };
  } });
  const response = await post("/api/agent/chat", PAYLOAD);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/);
  const { reply, artifacts: [artifact] } = await response.json();
  assert.equal(reply, "已起草。");
  assert.equal(artifact.kind, "order_draft");
  assert.equal(artifact.data.amountUsdt, 100);
  assert.equal(artifact.data.amountInRaw, "100000000");
  assert.deepEqual(Object.keys(store.state.orders), []);
  const drafts = () => fetch(origin + "/api/orders/drafts").then(response => response.json());
  const [pending] = await drafts();
  assert.equal(pending.id, artifact.data.id);
  assert.equal(pending.source, "chat");
  const confirmed = await post(`/api/orders/${artifact.data.id}/confirm`, { confirm: true });
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json()).status, "active");
  assert.equal(store.state.orders[artifact.data.id].status, "active");
  assert.deepEqual(await drafts(), []);
  assert.equal((await post(`/api/orders/${artifact.data.id}/cancel`, { draftOnly: true })).status, 409);
  assert.equal(store.state.orders[artifact.data.id].status, "active");
  assert.equal((await post("/api/agent/chat", PAYLOAD)).status, 200);
  assert.equal(agentInstances, 1);
});

test("a key changed in .env takes effect on the next message without restarting", async t => {
  setTestKey(t, "");
  const dir = await mkdtemp(join(tmpdir(), "hsk-chat-env-"));
  const envFile = join(dir, ".env");
  const previous = process.env.HSK_ENV_FILE;
  process.env.HSK_ENV_FILE = envFile;
  t.after(async () => {
    process.env.HSK_ENV_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  });
  let agentInstances = 0;
  const { post } = await fixture(t, { createChatAgent: () => {
    agentInstances++;
    return { async chat() { return { reply: "好的。", artifacts: [] }; } };
  } });
  assert.equal((await post("/api/agent/chat", PAYLOAD)).status, 503);
  await writeFile(envFile, "OPENAI_API_KEY=first-fixture-key\n");
  assert.equal((await post("/api/agent/chat", PAYLOAD)).status, 200);
  assert.equal((await post("/api/agent/chat", PAYLOAD)).status, 200);
  assert.equal(agentInstances, 1);
  await writeFile(envFile, "OPENAI_API_KEY=second-fixture-key\n");
  assert.equal((await post("/api/agent/chat", PAYLOAD)).status, 200);
  assert.equal(agentInstances, 2);
});

test("chat redacts mnemonic strings, nested word lists and the configured key in the returned JSON", async t => {
  setTestKey(t, FIXTURE_KEY);
  const words = [...Array<string>(11).fill("abandon"), "about"];
  const phrase = words.join(" ");
  const { post } = await fixture(t, { createChatAgent: () => ({
    async chat() {
      return { reply: `恢复短语：${phrase}，API 凭证 ${FIXTURE_KEY}`, artifacts: [{
        kind: "order_draft", data: { id: "test-draft", toolNote: phrase, words, credential: FIXTURE_KEY },
      }] };
    },
  }) });
  const response = await post("/api/agent/chat", PAYLOAD);
  assert.equal(response.status, 200);
  const payload = await response.text();
  assert.ok(!payload.includes("abandon") && !payload.includes(FIXTURE_KEY));
  const { reply, artifacts: [artifact] } = JSON.parse(payload);
  assert.match(reply, /\[敏感信息已隐藏\]/);
  assert.deepEqual(artifact.data, {
    id: "test-draft", toolNote: "[敏感信息已隐藏]", words: "[敏感信息已隐藏]", credential: "[敏感信息已隐藏]",
  });
});

test("standalone chat uses the same listener with an ephemeral port", async t => {
  setTestKey(t, FIXTURE_KEY);
  const { post } = await fixture(t, { createChatAgent: ({ backend }) => ({
    async chat() {
      await assert.rejects(backend.listOrders(), /本地引擎尚未提供此功能/);
      return { reply: "订单接口需要启动 runner。", artifacts: [] };
    },
  }) });
  const response = await post("/api/agent/chat", PAYLOAD);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reply: "订单接口需要启动 runner。", artifacts: [] });
});

test("the dashboard serves only the public mnemonic wordlist from the agent directory", async t => {
  const { origin } = await fixture(t);
  const words = await fetch(`${origin}/bip39-english.txt`);
  assert.equal(words.status, 200);
  assert.match(words.headers.get("content-type") ?? "", /^text\/plain\b/);
  assert.equal((await words.text()).match(/^[a-z]+$/gm)?.length, 2048);
  assert.equal((await fetch(`${origin}/src/agent/bip39-english.txt`)).status, 404);
});
