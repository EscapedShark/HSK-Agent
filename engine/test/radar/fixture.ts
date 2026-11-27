// Replays the radar scan recorded from HSK Chain mainnet and hsk.blockscout.com at block 30,706,251
// (2026-11-27, prices WHSK 0.08 / WETH 1740 / WBTC 61800). Offline: nothing here touches the network.
import { readFileSync } from "node:fs";
import { encodeUint } from "../../src/chain/abi.ts";
import { RpcClient } from "../../src/chain/rpc.ts";
import type { BlockTag, RpcCall, RpcTransport } from "../../src/chain/rpc.ts";

export interface RecordedCall {
  to: string;
  data: string;
  block: BlockTag;
  result?: string;
  error?: { code: number; message: string };
}

export interface RecordedResponse {
  path: string;
  status: number;
  body: unknown;
}

export interface RadarFixture {
  capturedAtMs: number;
  blockNumber: BlockTag;
  prices: { WHSK: number; WETH: number; WBTC: number };
  calls: RecordedCall[];
  blockscout: RecordedResponse[];
}

export const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/radar_block_30706251.json", import.meta.url), "utf8"),
) as RadarFixture;
export const fixtureBlock = Number(BigInt(fixture.blockNumber));

type FakeRequest = RpcCall & { id: number; jsonrpc: "2.0" };
type FakeEthCall = Extract<FakeRequest, { method: "eth_call" }>;
export type CallOverride = (to: string, data: string) => string | { error: string } | undefined;

const callKey = (to: string, data: string, block: string) => `${to.toLowerCase()} ${data} ${block}`;

export function recordedResult(to: string, data: string): string {
  const call = fixture.calls.find((entry) => entry.to === to.toLowerCase() && entry.data === data);
  if (!call?.result) throw new Error(`no recorded result for ${to} ${data.slice(0, 10)}`);
  return call.result;
}

export function recordedCalls(to: string, selector: string): RecordedCall[] {
  return fixture.calls.filter((entry) => entry.to === to.toLowerCase() && entry.data.startsWith(selector));
}

/** An RpcClient whose transport answers from the recording; batch replies are reversed to exercise id matching. */
export function fixtureRpc(options: { override?: CallOverride; failTransport?: boolean } = {}) {
  const recorded = new Map(fixture.calls.map((call) => [callKey(call.to, call.data, call.block), call]));
  const seen = { posts: 0, calls: [] as FakeEthCall[] };
  const transport: RpcTransport = async (_url, init) => {
    seen.posts++;
    if (options.failTransport) throw new TypeError("fetch failed");
    const body = JSON.parse(String(init.body)) as FakeRequest | FakeRequest[];
    const respond = (request: FakeRequest) => {
      if (request.method === "eth_blockNumber") return { jsonrpc: "2.0", id: request.id, result: fixture.blockNumber };
      seen.calls.push(request);
      const [{ to, data }, block] = request.params;
      const override = options.override?.(to.toLowerCase(), data);
      if (typeof override === "string") return { jsonrpc: "2.0", id: request.id, result: override };
      if (override) return { jsonrpc: "2.0", id: request.id, error: { code: 3, message: override.error } };
      const call = recorded.get(callKey(to, data, block));
      if (!call) return { jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "fixture has no exact calldata match" } };
      return call.error
        ? { jsonrpc: "2.0", id: request.id, error: call.error }
        : { jsonrpc: "2.0", id: request.id, result: call.result };
    };
    return Response.json(Array.isArray(body) ? body.map(respond).reverse() : respond(body));
  };
  return { rpc: new RpcClient({ transport, retries: 0 }), seen };
}

/** A fetch that serves the recorded Blockscout responses by path and query; unknown paths are 404. */
export function fixtureFetch(options: { override?: (path: string) => Response | Promise<Response> | undefined } = {}) {
  const recorded = new Map(fixture.blockscout.map((entry) => [entry.path, entry]));
  const paths: string[] = [];
  const fake: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname + url.search;
    paths.push(path);
    const override = await options.override?.(path);
    if (override) return override;
    const entry = recorded.get(path);
    return entry
      ? Response.json(entry.body, { status: entry.status })
      : Response.json({ message: "Not found" }, { status: 404 });
  };
  return { fetch: fake, paths };
}

export function recordedLogsBody(): unknown {
  const entry = fixture.blockscout.find(({ path }) => path.includes("action=getLogs"));
  if (!entry) throw new Error("fixture has no getLogs response");
  return entry.body;
}

/** One ABI-encoded word per value, as an eth_call result. */
export function words(...values: bigint[]): string {
  return `0x${values.map((value) => encodeUint(value)).join("")}`;
}
