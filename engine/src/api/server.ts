import { promises as fs } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { HttpAgentBackend } from "../agent/index.ts";
import { ASSETS, DEFAULT_LOG_DIR, ENGINE_DIR, POOLS, SUMMARY_CONFIG, USDT } from "../config.ts";
import type { Asset } from "../config.ts";
import { stringifyJson } from "../store/index.ts";
import { readSummarySamples, summarize } from "../summary.ts";
import { createChatRoute } from "./chat.ts";
import type { ChatAgentFactory } from "./chat.ts";
import { createContractReader } from "./contract.ts";
import type { ContractOptions } from "./contract.ts";
import { createHistoryReader, marketRecord, readMarket } from "./logs.ts";
import { createRadarRoutes } from "./radar.ts";
import type { RadarController } from "./radar.ts";
import { readLocalJson, RequestError } from "./request.ts";
import { createReviewDeps, createReviewRoutes } from "./review.ts";
import type { Reviewer } from "../agent/review.ts";
import { createRunnerRoutes } from "./runner.ts";
import type { RunnerApi } from "./runner.ts";

const WEB_DIR = join(ENGINE_DIR, "web");
const BIP39_WORDLIST = join(ENGINE_DIR, "src", "agent", "bip39-english.txt");
const NATIVE_CURRENCY = { name: "HSK", symbol: "HSK", decimals: 18 };
const NETWORK = {
  mainnet: {
    chainId: "0xb1",
    chainName: "HSKChain",
    nativeCurrency: NATIVE_CURRENCY,
    rpcUrls: ["https://mainnet.hsk.xyz"],
    blockExplorerUrls: ["https://hsk.blockscout.com"],
  },
  testnet: {
    chainId: "0x85",
    chainName: "HSKChain Testnet",
    nativeCurrency: NATIVE_CURRENCY,
    rpcUrls: ["https://testnet.hsk.xyz"],
    blockExplorerUrls: ["https://testnet-explorer.hskchain.net"],
  },
  tokens: [
    { symbol: "USDT", ...USDT },
    ...(["WETH", "WBTC", "WHSK"] as const).map((symbol) => ({ symbol, ...POOLS[symbol].token0 })),
  ],
};

const CONTENT_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
]);

function sendJson(response: ServerResponse, status: number, data: unknown) {
  const body = stringifyJson(data);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function parseTarget(target: string) {
  const queryStart = target.indexOf("?");
  const rawPath = queryStart === -1 ? target : target.slice(0, queryStart);
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    throw new RequestError(400, "invalid path encoding");
  }
  // Validate before path resolution. Windows also treats backslashes, trailing
  // dots/spaces and colons specially in paths.
  if (!pathname.startsWith("/") || pathname.startsWith("//")
    || /[\\\u0000-\u001f\u007f]/.test(pathname)
    || (!pathname.startsWith("/api/") && pathname.includes(":"))
    || pathname.split("/").some((segment) => /[. ]$/.test(segment))) {
    throw new RequestError(400, "invalid path");
  }
  return {
    pathname,
    query: new URLSearchParams(queryStart === -1 ? "" : target.slice(queryStart + 1)),
  };
}

function positiveInteger(query: URLSearchParams, key: string, fallback: number): number {
  const raw = query.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new RequestError(400, `${key} must be a positive integer`);
  }
  return value;
}

async function serveStatic(pathname: string, response: ServerResponse) {
  let body: Buffer;
  let file: string;
  try {
    if (pathname === "/bip39-english.txt") {
      file = BIP39_WORDLIST;
    } else {
      const root = await fs.realpath(WEB_DIR);
      file = await fs.realpath(resolve(root, pathname === "/" ? "index.html" : `.${pathname}`));
      const within = relative(root, file);
      if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)
        || !(await fs.stat(file)).isFile()) {
        throw new RequestError(404, "not found");
      }
    }
    body = await fs.readFile(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      throw new RequestError(404, "not found");
    }
    throw error;
  }
  response.writeHead(200, {
    "Content-Type": CONTENT_TYPES.get(extname(file).toLowerCase()) ?? "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

type ApiRoute = { method: "GET"; run: (query: URLSearchParams) => unknown }
  | { method: "POST"; run: ReturnType<typeof createChatRoute> };

export function createServer({ logDir = DEFAULT_LOG_DIR, now = Date.now, runner, createChatAgent, contract, reviewer, radar }: {
  logDir?: string;
  now?: () => number;
  runner?: RunnerApi;
  createChatAgent?: ChatAgentFactory;
  contract?: ContractOptions;
  /** The background AI review; it needs a runner for its snapshots and to apply accepted proposals. */
  reviewer?: Reviewer;
  radar?: RadarController;
} = {}) {
  logDir = resolve(logDir);
  const startedAt = performance.now();
  const readHistory = createHistoryReader(logDir);
  const findRunnerRoute = createRunnerRoutes(logDir, now);
  function readCurrentMarket() {
    const nowMs = now();
    const market = Object.entries(runner?.getMarket() ?? {});
    return market.length === 0 ? readMarket(logDir, nowMs)
      : Object.fromEntries(market.map(([asset, record]) => [asset, marketRecord(record, nowMs)]));
  }
  if (reviewer && runner) reviewer.attach(createReviewDeps({ runner, now, readMarket: readCurrentMarket, readHistory, radar }));
  const findReviewRoute = createReviewRoutes(runner ? reviewer : undefined);
  const findRadarRoute = createRadarRoutes(runner, radar, now);

  // Keep the agent's tool argument and result mapping. Its requests go directly
  // to the shared runner routes when available, including their draft store.
  const backend = new HttpAgentBackend({ draftSource: "chat", fetch: async (input, init) => {
    const url = new URL(String(input));
    if (runner) {
      const { pathname } = parseTarget(url.pathname);
      try {
        if (pathname === "/api/market") return new Response(stringifyJson(await readCurrentMarket()));
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        const featureRoute = findReviewRoute(pathname) ?? findRadarRoute(pathname);
        if (featureRoute) {
          if (featureRoute.method !== method) return new Response(null, { status: 405 });
          return new Response(stringifyJson(await featureRoute.run(body)));
        }
        const route = findRunnerRoute(pathname);
        if (!route) return new Response(null, { status: 404 });
        if (route.method !== method) return new Response(null, { status: 405 });
        return new Response(stringifyJson(await route.run(runner, body)));
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        return Response.json({ error: error.message }, { status: error.status });
      }
    }
    // HttpAgentBackend otherwise defaults to port 8787. Use this server's own
    // bound address so standalone logs also work with a custom port or IPv6.
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("dashboard listener unavailable");
    const host = address.address === "::" ? "[::1]" : address.family === "IPv6" ? `[${address.address}]`
      : address.address === "0.0.0.0" ? "127.0.0.1" : address.address;
    return fetch(`http://${host}:${address.port}${url.pathname}${url.search}`, init);
  } });
  const chat = createChatRoute(backend, createChatAgent);
  const readContract = createContractReader(contract);
  const routes = new Map<string, ApiRoute>([
    ["/api/health", { method: "GET", run: () => ({
      ok: true, uptimeSeconds: Math.floor((performance.now() - startedAt) / 1000), logDir,
    }) }],
    ["/api/market", { method: "GET", run: readCurrentMarket }],
    ["/api/history", { method: "GET", run: (query) => {
      const asset = query.get("asset") ?? "WETH";
      if (!ASSETS.includes(asset as Asset)) throw new RequestError(400, "unknown asset");
      const rawHours = query.get("hours") ?? "24";
      const hours = Number(rawHours);
      const nowMs = now();
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(rawHours) || hours <= 0
        || !Number.isFinite(new Date(nowMs - hours * 3_600_000).getTime())) {
        throw new RequestError(400, "hours must be a positive number within the supported date range");
      }
      return readHistory(asset as Asset, hours, positiveInteger(query, "maxPoints", 500), nowMs);
    } }],
    ["/api/summary", { method: "GET", run: async (query) => {
      const days = positiveInteger(query, "days", 1);
      const { files, samples, skippedLines } = await readSummarySamples(logDir, days, now());
      return { files, skippedLines, edgeSizeUsdt: SUMMARY_CONFIG.edgeSizeUsdt, assets: summarize(samples) };
    } }],
    ["/api/network", { method: "GET", run: () => NETWORK }],
    ["/api/contract", { method: "GET", run: readContract }],
    ["/api/agent/chat", { method: "POST", run: chat }],
  ]);

  const server = createHttpServer(async (request, response) => {
    try {
      const { pathname, query } = parseTarget(request.url ?? "");
      const route = routes.get(pathname);
      const runnerRoute = findRunnerRoute(pathname);
      const featureRoute = findReviewRoute(pathname) ?? findRadarRoute(pathname);
      if (!route && !runnerRoute && !featureRoute && (pathname === "/api" || pathname.startsWith("/api/"))) {
        throw new RequestError(404, "not found");
      }
      const method = featureRoute?.method ?? runnerRoute?.method ?? route?.method ?? "GET";
      if (request.method !== method) {
        response.setHeader("Allow", method);
        throw new RequestError(405, "method not allowed");
      }
      if (featureRoute) {
        const body = method === "POST" ? await readLocalJson(request, server.address()) : {};
        sendJson(response, 200, await featureRoute.run(body));
      } else if (runnerRoute) {
        if (!runner) throw new RequestError(503, "runner not running");
        const body = method === "POST" ? await readLocalJson(request, server.address()) : {};
        sendJson(response, 200, await runnerRoute.run(runner, body));
      } else if (!route) await serveStatic(pathname, response);
      else if (route.method === "GET") sendJson(response, 200, await route.run(query));
      else {
        const body = await readLocalJson(request, server.address());
        const result = await route.run(body);
        sendJson(response, result.status, result.body);
      }
    } catch (error) {
      if (error instanceof RequestError) {
        sendJson(response, error.status, { error: error.message });
      } else {
        console.error(error);
        sendJson(response, 500, { error: "internal server error" });
      }
    }
  });
  return server;
}

function listenOptions(args: readonly string[]) {
  let host = "127.0.0.1";
  let port = 8787;
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === "--host" && value && !value.startsWith("--")) host = value;
    else if (flag === "--port" && /^\d+$/.test(value ?? "") && Number(value) <= 65535) port = Number(value);
    else throw new Error(`Invalid option ${flag}. Usage: node src/api/server.ts [--host HOST] [--port PORT]`);
  }
  return { host, port };
}

if (import.meta.main) {
  try {
    const options = listenOptions(process.argv.slice(2));
    const server = createServer();
    server.on("error", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    server.listen(options, () => {
      const address = server.address();
      if (!address || typeof address === "string") return;
      const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
      console.log(`HSK dashboard: http://${host}:${address.port}/`);
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
