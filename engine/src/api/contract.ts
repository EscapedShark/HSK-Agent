import { readDotEnv } from "../agent/env.ts";
import { decodeAddress, decodeInt, decodeUint, decodeWords, encodeAddress } from "../chain/abi.ts";
import { ethCall, RpcClient } from "../chain/rpc.ts";
import type { RpcTransport } from "../chain/rpc.ts";
import { ASSETS, CHAIN_ID, POOLS, RPC_CONFIG } from "../config.ts";
import { RequestError } from "./request.ts";

// From contracts/out/AgentExecutor.sol/AgentExecutor.json, methodIdentifiers.
const GETTERS = {
  owner: "0x8da5cb5b",
  operator: "0x570ca735",
  paused: "0x5c975abb",
  maxSwapsPerDay: "0x68cf5391",
  maxNotionalUsdtPerDay: "0x8af974d7",
  pools: "0xa4063dbc",
};
const TESTNET_CHAIN_ID = 133;
const TESTNET_RPC_URL = "https://testnet.hsk.xyz";

export type ContractOptions = {
  env?: NodeJS.ProcessEnv;
  envPath?: string;
  transport?: RpcTransport;
};

function decodeBool(word: bigint) {
  if (word !== 0n && word !== 1n) throw new RangeError("Invalid ABI bool");
  return word === 1n;
}

function decodePool(result: unknown) {
  const [enabled, asset, assetDecimals, assetIsToken0, maxAssetIn, maxUsdtIn, oracle,
    maxOracleAge, maxOracleDevBps, twapWindow, maxTwapDevTicks] = decodeWords(result, 11);
  return {
    enabled: decodeBool(enabled),
    asset: decodeAddress(asset),
    assetDecimals: Number(decodeUint(assetDecimals, 8)),
    assetIsToken0: decodeBool(assetIsToken0),
    maxAssetIn: maxAssetIn.toString(),
    maxUsdtIn: maxUsdtIn.toString(),
    oracle: decodeAddress(oracle),
    maxOracleAge: Number(decodeUint(maxOracleAge, 32)),
    maxOracleDevBps: Number(decodeUint(maxOracleDevBps, 16)),
    twapWindow: Number(decodeUint(twapWindow, 32)),
    maxTwapDevTicks: Number(decodeInt(maxTwapDevTicks, 24)),
  };
}

export function createContractReader({ env = process.env, envPath, transport }: ContractOptions = {}) {
  return async function readContract() {
    let file: Record<string, string>;
    try {
      file = readDotEnv(envPath);
    } catch {
      throw new RequestError(503, "无法读取仓库根目录的 .env 文件。");
    }
    const setting = (name: string) => (env[name] ?? file[name])?.trim();
    const address = setting("EXECUTOR_ADDRESS");
    if (!address) return { address: null };
    if (!/^0x[\da-f]{40}$/i.test(address) || /^0x0+$/i.test(address)) {
      throw new RequestError(503, "EXECUTOR_ADDRESS 必须是有效的合约地址。");
    }

    const rawChainId = setting("HSK_CHAIN_ID") || String(CHAIN_ID);
    const chain = /^(?:0x[\da-f]+|\d+)$/i.test(rawChainId) ? Number(rawChainId) : NaN;
    if (chain !== CHAIN_ID && chain !== TESTNET_CHAIN_ID) {
      throw new RequestError(503, "HSK_CHAIN_ID 必须为主网 177 或测试网 133。");
    }
    const isTestnet = chain === TESTNET_CHAIN_ID;
    const url = (isTestnet && setting("HSK_TESTNET_RPC_URL")) || setting("HSK_RPC_URL")
      || (isTestnet ? TESTNET_RPC_URL : RPC_CONFIG.url);
    const rpc = new RpcClient({ url, ...(transport && { transport }) });
    // The pools mapping has no enumeration method. DeployTestnet starts without pools.
    const trackedPools = isTestnet ? [] : ASSETS.map((symbol) => ({ symbol, address: POOLS[symbol].address }));

    try {
      const block = await rpc.getBlockNumber();
      const results = await rpc.batch([
        ethCall(address, GETTERS.owner, block),
        ethCall(address, GETTERS.operator, block),
        ethCall(address, GETTERS.paused, block),
        ethCall(address, GETTERS.maxSwapsPerDay, block),
        ethCall(address, GETTERS.maxNotionalUsdtPerDay, block),
        ...trackedPools.map((pool) => ethCall(address, GETTERS.pools + encodeAddress(pool.address), block)),
      ]);
      const [owner, operator, paused, maxSwaps, maxNotional, ...pools] = results.map((result) => {
        if (!result.ok) throw result.error;
        return result.result;
      });
      return {
        address,
        chainId: `0x${chain.toString(16)}`,
        owner: decodeAddress(decodeWords(owner, 1)[0]),
        operator: decodeAddress(decodeWords(operator, 1)[0]),
        paused: decodeBool(decodeWords(paused, 1)[0]),
        dailyLimits: {
          maxSwapsPerDay: decodeWords(maxSwaps, 1)[0].toString(),
          maxNotionalUsdtPerDay: decodeWords(maxNotional, 1)[0].toString(),
        },
        pools: trackedPools.map((pool, index) => ({ ...pool, ...decodePool(pools[index]) })),
      };
    } catch {
      // RPC provider errors can include sensitive details about its URL or credentials.
      throw new RequestError(502, "无法读取执行合约。请核对合约地址、网络和 RPC 设置。");
    }
  };
}
