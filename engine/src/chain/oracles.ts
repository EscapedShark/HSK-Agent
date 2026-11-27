import { ORACLE_FEEDS } from "../config.ts";
import type { OracleFeed } from "../config.ts";
import { SELECTORS, decodeInt, decodeUint, decodeWords } from "./abi.ts";
import { ethCall } from "./rpc.ts";
import type { BlockTag, RpcClient, RpcResult } from "./rpc.ts";

export interface OracleSample {
  answer: number;
  answerRaw: bigint;
  decimals: bigint;
  updatedAt: bigint;
  ageSeconds: bigint;
  block: BlockTag;
}

export type OracleReading = { sample: OracleSample; error: null } | { sample: null; error: string };

export function oracleAgeSeconds(updatedAt: bigint, nowSeconds: bigint): bigint {
  return nowSeconds > updatedAt ? nowSeconds - updatedAt : 0n;
}

function decodeOracle(round: RpcResult, precision: RpcResult, block: BlockTag, nowSeconds: bigint): OracleReading {
  try {
    if (!round.ok) throw round.error;
    if (!precision.ok) throw precision.error;
    const [, answerWord, , updatedAt] = decodeWords(round.result, 5);
    const [decimalsWord] = decodeWords(precision.result, 1);
    const answerRaw = decodeInt(answerWord);
    const decimals = decodeUint(decimalsWord, 8);
    return {
      sample: {
        answer: Number(answerRaw) / Number(10n ** decimals),
        answerRaw,
        decimals,
        updatedAt,
        ageSeconds: oracleAgeSeconds(updatedAt, nowSeconds),
        block,
      },
      error: null,
    };
  } catch (error) {
    return { sample: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function readOracles(
  rpc: RpcClient,
  block: BlockTag,
  nowSeconds: bigint,
  signal?: AbortSignal,
): Promise<Record<OracleFeed, OracleReading>> {
  const feeds = Object.entries(ORACLE_FEEDS) as [OracleFeed, string][];
  const responses = await rpc.batch(feeds.flatMap(([, address]) => [
    ethCall(address, SELECTORS.latestRoundData, block),
    ethCall(address, SELECTORS.decimals, block),
  ]), signal);
  return Object.fromEntries(feeds.map(([feed], index) => [
    feed, decodeOracle(responses[2 * index], responses[2 * index + 1], block, nowSeconds),
  ])) as Record<OracleFeed, OracleReading>;
}
