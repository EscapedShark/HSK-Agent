import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { ContractOptions } from "../../src/api/contract.ts";
import { createServer } from "../../src/api/server.ts";
import { ASSETS, POOLS } from "../../src/config.ts";

const executor = `0x${"11".repeat(20)}`;
const owner = `0x${"ab".repeat(20)}`;
const operator = `0x${"cd".repeat(20)}`;
const oracle = `0x${"ef".repeat(20)}`;
const limit = 900719925474099312345n;
const block = "0x1234";

function words(...values: (bigint | string)[]) {
  return "0x" + values.map((value) => BigInt.asUintN(256, BigInt(value)).toString(16).padStart(64, "0")).join("");
}

async function fixture(t: TestContext, contents: string, options: ContractOptions) {
  const dir = await mkdtemp(join(tmpdir(), "hsk-contract-api-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envPath = join(dir, ".env");
  await writeFile(envPath, contents);
  const server = createServer({ contract: { env: {}, envPath, ...options } });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return (method = "GET") => fetch(`http://127.0.0.1:${addr.port}/api/contract`, { method });
}

test("GET /api/contract returns null without contacting RPC when EXECUTOR_ADDRESS is unset", async (t) => {
  let requests = 0;
  const call = await fixture(t, "EXECUTOR_ADDRESS= # deploy first", {
    transport: async () => { requests++; throw new Error("unexpected RPC read"); },
  });
  const reply = await call();
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { address: null });
  const wrongMethod = await call("POST");
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "GET");
  assert.equal(requests, 0);
});

test("GET /api/contract decodes contract state in one block and preserves large caps", async (t) => {
  type RpcRequest = { id: number; method: string; params: [{ to: string; data: string }, string] };
  const calls: RpcRequest[] = [];
  const expectedPools = ASSETS.map((symbol, index) => ({
    address: POOLS[symbol].address,
    symbol,
    enabled: index !== 1,
    asset: POOLS[symbol].token0.address.toLowerCase(),
    assetDecimals: POOLS[symbol].token0.decimals,
    assetIsToken0: index !== 2,
    maxAssetIn: String(limit),
    maxUsdtIn: "100000000",
    oracle,
    maxOracleAge: 86400,
    maxOracleDevBps: 300,
    twapWindow: 600,
    maxTwapDevTicks: 300,
  }));
  const rpcUrl = "https://offline.invalid";
  const responses = new Map([
    ["0x8da5cb5b", words(owner)],
    ["0x570ca735", words(operator)],
    ["0x5c975abb", words(1n)],
    ["0x68cf5391", words(50n)],
    ["0x8af974d7", words(limit)],
    ...expectedPools.map((pool) => [
      `0xa4063dbc${words(pool.address).slice(2)}`,
      words(BigInt(pool.enabled), pool.asset, BigInt(pool.assetDecimals), BigInt(pool.assetIsToken0), limit,
        BigInt(pool.maxUsdtIn), pool.oracle, BigInt(pool.maxOracleAge), BigInt(pool.maxOracleDevBps),
        BigInt(pool.twapWindow), BigInt(pool.maxTwapDevTicks)),
    ] as const),
  ]);
  const call = await fixture(t, `EXECUTOR_ADDRESS='${executor}' # deployed\nHSK_RPC_URL=${rpcUrl}`, {
    transport: async (url, init) => {
      assert.equal(url, rpcUrl);
      const payload = JSON.parse(String(init.body)) as RpcRequest | RpcRequest[];
      if (!Array.isArray(payload)) {
        assert.equal(payload.method, "eth_blockNumber");
        return Response.json({ jsonrpc: "2.0", id: payload.id, result: block });
      }
      calls.push(...payload);
      return Response.json(payload.toReversed().map(({ id, method, params: [{ to, data }, tag] }) => {
        assert.equal(method, "eth_call");
        assert.equal(to, executor);
        assert.equal(tag, block);
        assert.ok(responses.has(data), data);
        return { jsonrpc: "2.0", id, result: responses.get(data) };
      }));
    },
  });

  const reply = await call();
  const result = await reply.json();
  assert.equal(reply.status, 200, JSON.stringify(result));
  assert.deepEqual(result, {
    address: executor,
    chainId: "0xb1",
    owner,
    operator,
    paused: true,
    dailyLimits: { maxSwapsPerDay: "50", maxNotionalUsdtPerDay: String(limit) },
    pools: expectedPools,
  });
  assert.deepEqual(calls.map(({ params }) => params[0].data), [...responses.keys()]);
});

test("GET /api/contract uses the HSK Testnet RPC and reads no preconfigured pools", async (t) => {
  const call = await fixture(t, `EXECUTOR_ADDRESS=${executor}\nHSK_CHAIN_ID=0x85`, {
    transport: async (url, init) => {
      assert.equal(url, "https://testnet.hsk.xyz");
      const payload = JSON.parse(String(init.body));
      if (!Array.isArray(payload)) return Response.json({ jsonrpc: "2.0", id: payload.id, result: block });
      assert.equal(payload.length, 5);
      return Response.json(payload.map(({ id }: { id: number }, index) => ({
        jsonrpc: "2.0", id, result: words([owner, operator, 0n, 50n, 1_000_000_000n][index]),
      })));
    },
  });
  const reply = await call();
  assert.equal(reply.status, 200);
  const result = await reply.json();
  assert.equal(result.chainId, "0x85");
  assert.equal(result.paused, false);
  assert.deepEqual(result.pools, []);
});
