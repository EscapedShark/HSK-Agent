import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { createServer } from "../../src/api/server.ts";
import { POOLS } from "../../src/config.ts";
import type { Asset } from "../../src/config.ts";
import { formatJsonl } from "../../src/monitor.ts";
import type { MonitorRecord, QuoteRecord } from "../../src/monitor.ts";

// Never read the real key in the repository's .env from tests.
process.env.HSK_ENV_FILE = join(tmpdir(), "hsk-test-no-such-env-file");

const nowMs = Date.parse("2026-11-26T00:00:20.000Z");

function record(asset: Asset, secondsAgo: number, gapBps: number | null): MonitorRecord {
  const refMid = gapBps === null ? null : 100 / (1 + gapBps / 10_000);
  function quote(effectivePrice: number): QuoteRecord {
    return {
      amountInRaw: "100000000",
      amountOutRaw: "100000000",
      sqrtPriceX96After: "79228162514264337593543950336",
      initializedTicksCrossed: "1",
      gasEstimate: "120000",
      effectivePrice,
    };
  }
  const quotes = [500, 100].map((sizeUsdt) => {
    const buyEdge = sizeUsdt === 100 ? 12 : -499;
    const sellEdge = sizeUsdt === 100 ? -15 : -498;
    return {
      sizeUsdt,
      buy: quote((refMid ?? 100) / (1 + buyEdge / 10_000)),
      sell: quote((refMid ?? 100) * (1 + sellEdge / 10_000)),
      buyEdgeBps: refMid === null ? null : buyEdge,
      sellEdgeBps: refMid === null ? null : sellEdge,
    };
  });
  return {
    timestamp: new Date(nowMs - secondsAgo * 1000).toISOString(),
    intervalMs: 5000,
    asset,
    block: "0x123",
    pool: POOLS[asset].address,
    sqrtPriceX96: "79228162514264337593543950336",
    poolTick: "0",
    liquidity: "1500000000000",
    poolMid: 100,
    refMid,
    disagreementBps: null,
    gapBps,
    quotes,
    oracle: null,
    usdtOracle: null,
    oracleDeviationBps: null,
    sources: [],
    flags: { noReference: gapBps === null, unreliableReference: false, rpcError: false, sourceErrors: [] },
    rpcErrors: [],
  };
}

type Reply = { status: number; contentType: string; allow?: string; body: string };

async function fixture(t: TestContext, now = () => nowMs) {
  const logDir = await mkdtemp(join(tmpdir(), "hsk-api-"));
  t.after(() => rm(logDir, { recursive: true, force: true }));

  const server = createServer({ logDir, now });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;

  // Pass the raw path through so the HTTP client does not normalize dot segments.
  function call(path: string, method = "GET") {
    return new Promise<Reply>((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port, method, path, agent: false }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          contentType: res.headers["content-type"] ?? "",
          allow: res.headers.allow,
          body,
        }));
      });
      req.setTimeout(5000, () => req.destroy(new Error("API request timed out")));
      req.on("error", reject);
      req.end();
    });
  }

  return { logDir, call };
}

function json(reply: Reply, status = 200) {
  assert.equal(reply.status, status, reply.body);
  assert.match(reply.contentType, /^application\/json\b/);
  return JSON.parse(reply.body);
}

test("market reads across UTC log files and marks records older than 30 seconds stale", async (t) => {
  const { logDir, call } = await fixture(t);
  const wbtc = record("WBTC", 31, 125);
  const whsk = record("WHSK", 30, -40);
  const weth = record("WETH", 5, 31);
  // A long UTF-8 record plus a torn write must force the backward reader across a block boundary.
  const rpcError = "测试".repeat(10_000);
  await writeFile(join(logDir, "2026-11-25.jsonl"), formatJsonl([wbtc, whsk, record("WETH", 25, 10)]));
  await writeFile(join(logDir, "2026-11-26.jsonl"),
    formatJsonl([record("WETH", 15, 22), { ...weth, rpcErrors: [rpcError] }]) + '{"timestamp":"' + "x".repeat(6000));
  await writeFile(join(logDir, "ignore-me.jsonl"), formatJsonl([record("WBTC", 1, 999)]));

  const result = json(await call("/api/market"));
  const { rpcErrors, ...latestWeth } = result.WETH;
  assert.ok(rpcErrors[0] === rpcError, "UTF-8 text is preserved across tail blocks");
  assert.deepEqual({ ...result, WETH: { ...latestWeth, rpcErrors: [] } }, {
    WHSK: { ...whsk, ageSeconds: 30, stale: false },
    WETH: { ...weth, ageSeconds: 5, stale: false },
    WBTC: { ...wbtc, ageSeconds: 31, stale: true },
  });
});

test("history streams the requested window for one asset and downsamples the 100-USDT series", async (t) => {
  const { logDir, call } = await fixture(t);
  const previousDay = [3601, 3600, 2700, 1800, 900].map((ago) => record("WETH", ago, 60));
  const today = [record("WETH", 20, 50), record("WETH", 15, null),
    record("WHSK", 10, 900), record("WETH", 10, -20), record("WETH", 5, -60)];
  await writeFile(join(logDir, "2026-11-25.jsonl"), formatJsonl(previousDay));
  await writeFile(join(logDir, "2026-11-26.jsonl"), formatJsonl(today) + '{"partial":');

  const url = "/api/history?asset=WETH&hours=1";
  const full = json(await call(url + "&maxPoints=50"));
  const expected = [...previousDay.slice(1), ...today.filter((entry) => entry.asset === "WETH")]
    .map((entry) => ({
      t: entry.timestamp,
      poolMid: entry.poolMid,
      refMid: entry.refMid,
      gapBps: entry.gapBps,
      buyEdgeBps: entry.refMid === null ? null : 12,
      sellEdgeBps: entry.refMid === null ? null : -15,
    }));
  assert.deepEqual(full, expected);

  const downsampled = json(await call(url + "&maxPoints=3"));
  assert.equal(downsampled.length, 3);
  assert.deepEqual(downsampled[0], full[0]);
  assert.deepEqual(downsampled.at(-1), full.at(-1));
  const sampledTimes = downsampled.map((point: { t: string }) => point.t);
  assert.deepEqual(sampledTimes, [...new Set(sampledTimes)].sort());
  for (const point of downsampled) assert.ok(full.some((entry: { t: string }) => entry.t === point.t));
  assert.deepEqual(json(await call("/api/history?asset=WBTC")), []);
});

test("history reuses a query result for 10 seconds", async (t) => {
  let current = nowMs;
  const { logDir, call } = await fixture(t, () => current);
  const path = join(logDir, "2026-11-26.jsonl");
  const first = record("WETH", 10, -25);
  const second = record("WETH", 5, 15);
  await writeFile(path, formatJsonl([first]));
  const url = "/api/history?asset=WETH&hours=2";
  const initial = json(await call(url));
  assert.equal(initial.length, 1);
  await appendFile(path, formatJsonl([second]));

  current += 5000;
  assert.deepEqual(json(await call(url)), initial);
  current += 6000;
  const refreshed = json(await call(url));
  assert.equal(refreshed.length, 2);
  assert.equal(refreshed.at(-1).t, second.timestamp);
});

test("summary uses UTC dates and reports skipped lines and per-asset statistics", async (t) => {
  const { logDir, call } = await fixture(t);
  await writeFile(join(logDir, "2026-11-25.jsonl"), formatJsonl([record("WETH", 25, 120)]));
  await writeFile(join(logDir, "2026-11-26.jsonl"),
    formatJsonl([record("WETH", 15, -40), record("WETH", 10, 80), record("WHSK", 5, 15)]) + 'garbage\n');

  const today = json(await call("/api/summary"));
  assert.deepEqual(today.files, ["2026-11-26.jsonl"]);
  assert.equal(today.skippedLines, 1);
  assert.equal(today.edgeSizeUsdt, 100);
  assert.equal(today.assets.WETH.samples, 2);
  assert.equal(today.assets.WETH.gap.p50, 60);
  assert.equal(today.assets.WETH.buyEdge.p50, 12);
  assert.equal(today.assets.WHSK.samples, 1);
  assert.equal(today.assets.WBTC.gap.p50, null);

  const twoDays = json(await call("/api/summary?days=2"));
  assert.deepEqual(twoDays.files, ["2026-11-25.jsonl", "2026-11-26.jsonl"]);
  assert.equal(twoDays.assets.WETH.samples, 3);
  assert.equal(twoDays.assets.WETH.gap.p50, 80);
});

test("health and the market are available with no logs", async (t) => {
  const { logDir, call } = await fixture(t);
  const health = json(await call("/api/health"));
  assert.equal(health.ok, true);
  assert.equal(health.logDir, logDir);
  assert.equal(typeof health.uptimeSeconds, "number");
  assert.ok(health.uptimeSeconds >= 0);
  assert.deepEqual(json(await call("/api/market")), {});
});

test("static files have matching content types and cannot escape the web directory", async (t) => {
  const { call } = await fixture(t);
  const index = await call("/");
  assert.equal(index.status, 200);
  assert.match(index.contentType, /^text\/html\b/);
  assert.match(index.body, /<title data-i18n="app.title">Nunchi<\/title>/);
  const styles = await call("/styles.css");
  assert.equal(styles.status, 200);
  assert.match(styles.contentType, /^text\/css\b/);
  for (const path of ["/app.js", "/lib.js"]) {
    const module = await call(path);
    assert.equal(module.status, 200);
    assert.match(module.contentType, /^(?:text|application)\/javascript\b/);
  }

  for (const path of ["/../package.json", "/%2e%2e/package.json", "/..%5cpackage.json", "/%2e%2e%2fREADME.md"]) {
    const response = await call(path);
    assert.ok([400, 403, 404].includes(response.status), `${path} returned ${response.status}`);
    assert.match(response.contentType, /^application\/json\b/);
    assert.equal(typeof JSON.parse(response.body).error, "string");
  }
});

test("unavailable endpoints return JSON errors", async (t) => {
  const { call } = await fixture(t);
  for (const path of ["/missing.js", "/api/missing"]) {
    assert.equal(typeof json(await call(path), 404).error, "string");
  }
  const wrongMethod = await call("/api/health", "POST");
  assert.equal(typeof json(wrongMethod, 405).error, "string");
  assert.match(wrongMethod.allow ?? "", /\bGET\b/);
  // Without the runner, order endpoints report that it is not running (task 06 changed 501 to 503).
  for (const [method, path] of [
    ["GET", "/api/orders"],
    ["POST", "/api/orders/draft"],
  ]) {
    assert.deepEqual(json(await call(path, method), 503), { error: "runner not running" });
  }
  // POSTs without the X-HSK-Local header are rejected before reaching the (not yet wired) chat endpoint.
  assert.equal(typeof json(await call("/api/agent/chat", "POST"), 403).error, "string");
});

test("network endpoint returns wallet-add network parameters and the mainnet tokens", async (t) => {
  const { call } = await fixture(t);
  const nativeCurrency = { name: "HSK", symbol: "HSK", decimals: 18 };
  const network = json(await call("/api/network"));
  assert.deepEqual(network.mainnet, {
    chainId: "0xb1", chainName: "HSKChain", nativeCurrency,
    rpcUrls: ["https://mainnet.hsk.xyz"], blockExplorerUrls: ["https://hsk.blockscout.com"],
  });
  assert.deepEqual(network.testnet, {
    chainId: "0x85", chainName: "HSKChain Testnet", nativeCurrency,
    rpcUrls: ["https://testnet.hsk.xyz"], blockExplorerUrls: ["https://testnet-explorer.hskchain.net"],
  });
  assert.deepEqual(
    network.tokens.map((token: { symbol: string; address: string; decimals: number }) =>
      [token.symbol, token.address, token.decimals]).sort(),
    [
      ["USDT", "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029", 6],
      ["WBTC", "0x6119CA49a79f5825C8B345F8d7aC36B272565b14", 8],
      ["WETH", "0xefd4bC9afD210517803f293ABABd701CaeeCdfd0", 18],
      ["WHSK", "0xB210D2120d57b758EE163cFfb43e73728c471Cf1", 18],
    ],
  );
});
