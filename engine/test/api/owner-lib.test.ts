import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { EXECUTOR_OWNER_ABI, EXECUTOR_OWNER_SELECTORS } from "../../web/executor-abi.js";
import {
  encodeExecutorCall, formatTokenAmount, isOwnerAccount, matchesChainId, parseTokenAmount,
} from "../../web/lib.js";

// contracts/out is Forge build output and git-ignored. In a fresh clone without `forge build`, the
// cross-check against Forge is skipped; the selectors are still checked against keccak computed here.
const artifactUrl = new URL("../../../contracts/out/AgentExecutor.sol/AgentExecutor.json", import.meta.url);
const artifact = existsSync(artifactUrl) ? JSON.parse(readFileSync(artifactUrl, "utf8")) : null;

// Keccak-256 uses little-endian lanes and suffix 0x01 (SHA3-256 uses 0x06).
// One 136-byte rate block is sufficient for every signature in the owner ABI.
const RHO_OFFSETS = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14,
];
const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

function rotateLane(lane: bigint, bits: number) {
  const amount = BigInt(bits);
  return BigInt.asUintN(64, (lane << amount) | (lane >> (64n - amount)));
}

function keccak256(signature: string) {
  const input = Buffer.from(signature, "utf8");
  const block = Buffer.alloc(136);
  assert.ok(input.length < block.length);
  input.copy(block);
  block[input.length] = 0x01;
  block[block.length - 1] |= 0x80;
  const lanes = Array.from({ length: 25 }, (_, i) => i < 17 ? block.readBigUInt64LE(i * 8) : 0n);
  const rotated = Array<bigint>(25);
  for (const constant of ROUND_CONSTANTS) {
    const columns = Array.from({ length: 5 }, (_, x) => lanes[x] ^ lanes[x + 5] ^ lanes[x + 10] ^ lanes[x + 15] ^ lanes[x + 20]);
    const deltas = columns.map((_, x) => columns[(x + 4) % 5] ^ rotateLane(columns[(x + 1) % 5], 1));
    for (let i = 0; i < lanes.length; i++) {
      const x = i % 5;
      const y = Math.floor(i / 5);
      rotated[y + 5 * ((2 * x + 3 * y) % 5)] = rotateLane(lanes[i] ^ deltas[x], RHO_OFFSETS[i]);
    }
    for (let i = 0; i < lanes.length; i++) {
      const x = i % 5;
      const row = i - x;
      lanes[i] = rotated[i] ^ (~rotated[row + (x + 1) % 5] & rotated[row + (x + 2) % 5]);
    }
    lanes[0] ^= constant;
  }
  const digest = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) digest.writeBigUInt64LE(lanes[i], i * 8);
  return digest.toString("hex");
}

const pool = "0x1234567890abcdef1234567890AbCdEF12345678";
const oracle = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const poolWord = "0000000000000000000000001234567890abcdef1234567890abcdef12345678";
const oracleWord = "000000000000000000000000abcdefabcdefabcdefabcdefabcdefabcdefabcd";
const word = (value: string) => value.padStart(64, "0");
const poolArgs = [pool, true, 1_000_000_000_000_000_000n, "25000000", oracle, 3600, 125, 300, -12];
const vectors: Record<string, { args: unknown[]; words: string[] }> = {
  pause: { args: [], words: [] },
  unpause: { args: [], words: [] },
  setDailyLimits: { args: [50, "1000000000"], words: [word("32"), word("3b9aca00")] },
  setPool: {
    args: poolArgs,
    words: [poolWord, word("1"), word("de0b6b3a7640000"), word("17d7840"), oracleWord,
      word("e10"), word("7d"), word("12c"), `${"f".repeat(62)}f4`],
  },
  disablePool: { args: [pool], words: [poolWord] },
  withdraw: { args: [oracle, 1_000_001n], words: [oracleWord, word("f4241")] },
};

test("owner ABI matches Forge and handlers encode fixed calldata vectors", () => {
  assert.equal(keccak256(""), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.deepEqual(Object.keys(EXECUTOR_OWNER_SELECTORS).sort(), Object.keys(vectors).sort());
  assert.deepEqual(EXECUTOR_OWNER_ABI.map(({ name }) => name).sort(), Object.keys(vectors).sort());
  for (const method of EXECUTOR_OWNER_ABI) {
    const { name, inputs } = method;
    const signature = `${name}(${inputs.map(({ type }) => type).join(",")})`;
    const selector = keccak256(signature).slice(0, 8);
    if (artifact) {
      assert.equal(artifact.methodIdentifiers[signature], selector, signature);
      assert.deepEqual(method, artifact.abi.find((entry: { name?: string }) => entry.name === name));
    }
    assert.equal(EXECUTOR_OWNER_SELECTORS[name], selector, signature);
    const { args, words } = vectors[name];
    assert.equal(encodeExecutorCall(name, args), `0x${selector}${words.join("")}`, signature);
  }
});

test("ABI encoder validates argument counts, addresses, booleans and integer ranges", () => {
  const tryPoolArg = (index: number, value: unknown) => encodeExecutorCall("setPool", poolArgs.with(index, value));
  assert.throws(() => encodeExecutorCall("owner"), TypeError);
  assert.throws(() => encodeExecutorCall("pause", [false]), TypeError);
  assert.throws(() => encodeExecutorCall("disablePool", ["0x1234"]), TypeError);
  assert.throws(() => encodeExecutorCall("setDailyLimits", [Number.MAX_SAFE_INTEGER + 1, 1]), TypeError);
  assert.throws(() => encodeExecutorCall("withdraw", [pool, 1n << 256n]), RangeError);
  assert.throws(() => encodeExecutorCall("withdraw", [pool, -1]), RangeError);
  assert.throws(() => tryPoolArg(1, 1), TypeError);
  assert.throws(() => tryPoolArg(5, 2 ** 32), RangeError);
  assert.throws(() => tryPoolArg(6, 2 ** 16), RangeError);
  assert.throws(() => tryPoolArg(8, 2 ** 23), RangeError);
  assert.throws(() => tryPoolArg(8, -(2 ** 23) - 1), RangeError);
  assert.ok(tryPoolArg(8, -(2 ** 23)).endsWith(`${"f".repeat(58)}800000`));
});

test("token amount helpers preserve exact decimals and enforce uint256 bounds", () => {
  assert.equal(parseTokenAmount(" 12345678901234567890.000001 ", 6), 12345678901234567890000001n);
  assert.equal(parseTokenAmount(".5", 18), 500_000_000_000_000_000n);
  assert.equal(parseTokenAmount("0", 0), 0n);
  assert.equal(formatTokenAmount("12345678901234567890000001", 6), "12345678901234567890.000001");
  assert.equal(formatTokenAmount(300n, 4), "0.03");
  assert.equal(formatTokenAmount(0n, 6), "0");
  assert.throws(() => parseTokenAmount("0.0000001", 6), RangeError);
  assert.throws(() => parseTokenAmount("1e4", 6), TypeError);
  assert.throws(() => parseTokenAmount("-0.1", 6), TypeError);
  assert.throws(() => parseTokenAmount("1,234", 6), TypeError);
  assert.throws(() => parseTokenAmount("10", -1), RangeError);
  assert.throws(() => parseTokenAmount((1n << 256n).toString(), 0), RangeError);
});

test("owner and network validation reject mismatches and invalid values", () => {
  assert.equal(isOwnerAccount(pool, pool.toLowerCase()), true);
  assert.equal(isOwnerAccount(pool, oracle), false);
  assert.equal(isOwnerAccount("0x1234", "0x1234"), false);
  assert.equal(isOwnerAccount(undefined, pool), false);
  assert.equal(matchesChainId("0xB1", 177), true);
  assert.equal(matchesChainId("0x85", "133"), true);
  assert.equal(matchesChainId("0x85", 177), false);
  assert.equal(matchesChainId(undefined, null), false);
});

test("transferData encodes an ERC-20 transfer for owner deposits", async () => {
  const { transferData } = await import("../../web/lib.js");
  const recipient = `0x${"ab".repeat(20)}`;
  assert.equal(transferData(recipient, 5_000_000n),
    `0xa9059cbb${"0".repeat(24)}${"ab".repeat(20)}${(5_000_000n).toString(16).padStart(64, "0")}`);
  assert.throws(() => transferData("0x1234", 1n));
  assert.throws(() => transferData(recipient, -1n));
});
