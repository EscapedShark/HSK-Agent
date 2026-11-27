import assert from "node:assert/strict";
import { test } from "node:test";
import { ArchiveRpc, BlockTimeGrid, archiveHead, readPoolRows } from "../../scripts/backfill-history.ts";

type FixtureCall = { id: number; method: string; params: unknown[] };

function fixtureRpc(result: (call: FixtureCall) => unknown, batches: number[] = []) {
  return new ArchiveRpc(async (_url, init) => {
    const calls: FixtureCall[] = JSON.parse(String(init!.body));
    assert.ok(calls.length > 0 && calls.length <= 40);
    batches.push(calls.length);
    // JSON-RPC batch replies may arrive out of order.
    return calls.map(call => ({ id: call.id, result: result(call) })).reverse();
  });
}

function headerRpc(times: number[], batches: number[] = []) {
  return fixtureRpc(({ method, params }) => {
    assert.equal(method, "eth_getBlockByNumber");
    assert.equal(params[1], false);
    const height = params[0] === "latest" ? times.length - 1 : Number(params[0]);
    return { number: "0x" + height.toString(16), timestamp: "0x" + times[height].toString(16) };
  }, batches);
}

test("coarse timestamp anchors and binary refinement return real preceding blocks in drifting intervals", async () => {
  const times = [1_800_000_000];
  for (let height = 1; height <= 977; height++) {
    const seconds = height % 160 < 80 ? 4 : 1;
    times.push(times[height - 1] + seconds);
  }
  // The linear estimate from 0..160 drifts far beyond 30 seconds at the midpoint.
  assert.ok(times[80] - (times[0] + times[160]) / 2 > 30);
  const batches: number[] = [];
  const rpc = headerRpc(times, batches);
  const targets = Array.from({ length: 200 }, (_, i) => times[3] + 12 * i);
  targets.push(times.at(-1)!);
  const grid = await BlockTimeGrid.create(rpc, targets[0], targets.at(-1)!, 160);
  const blocks = await grid.resolve(targets);
  for (const [i, target] of targets.entries()) {
    const number = times.filter(ts => ts <= target).length - 1;
    assert.deepEqual(blocks[i], { number, ts: times[number] });
    assert.ok(target - blocks[i].ts <= 30);
  }
  assert.ok(batches.includes(40));
  const narrow = await BlockTimeGrid.create(rpc, targets[90], targets[130], 160);
  assert.deepEqual(await narrow.resolve(targets.slice(90, 131)), blocks.slice(90, 131));
});

test("an actual chain halt and a target beyond the head cannot produce a fabricated sample", async () => {
  const times = [1_000, 1_002, 1_004, 1_090, 1_092];
  const rpc = headerRpc(times);
  const grid = await BlockTimeGrid.create(rpc, 1_000, 1_092, 3);
  assert.deepEqual(await grid.resolve([1_034]), [{ number: 2, ts: 1_004 }]);
  assert.deepEqual(await grid.resolveAvailable([1_034, 1_035, 1_091]), [
    { number: 2, ts: 1_004 }, null, { number: 3, ts: 1_090 },
  ]);
  assert.deepEqual(await archiveHead(rpc), { number: 4, ts: 1_092 });
  await assert.rejects(grid.resolve([1_035]), /No block within 30s/);
  await assert.rejects(BlockTimeGrid.create(rpc, 1_000, 1_093), /ahead of archive head/);
});

test("an RPC error inside a successful HTTP batch retries before advancing the range", async () => {
  let attempts = 0;
  const rpc = new ArchiveRpc(async () => {
    attempts++;
    if (attempts === 1) return [{ id: 0, error: { message: "temporarily unavailable" } }];
    return [{ id: 0, result: "ok" }];
  });
  assert.deepEqual(await rpc.batch([{ method: "eth_call", params: [] }]), ["ok"]);
  assert.equal(attempts, 2);
});

function abiWords(...words: bigint[]) {
  return "0x" + words.map(word => word.toString(16).padStart(64, "0")).join("");
}

test("archive reads preserve full integers, pre-creation blanks and stage3 reserve ordering", async () => {
  const large = 2n ** 113n + 1n;
  const calls: FixtureCall[] = [];
  const rpc = fixtureRpc(call => {
    calls.push(call);
    const { method, params } = call;
    const height = Number(params[1]);
    if (method === "eth_getCode") {
      assert.ok(height < 21_198_259);
      return "0x";
    }
    assert.equal(method, "eth_call");
    const { data, to } = params[0] as { data: string; to: string };
    if (data === "0x3850c7bd") return abiWords(large);
    if (data === "0x1a686502") return abiWords(7n);
    if (height < 21_198_259) return "0x";
    if (data === "0xfd1ed7e9") return abiWords(1n, 2n, large, 4n, 5n);
    assert.equal(data, "0x0902f1ac");
    return to.startsWith("0x340bDf") ? abiWords(22n, 23n, 40n) : abiWords(31n, 32n, 41n);
  });
  const heights = [17_714_161, 17_714_162, 21_198_259, 21_201_184];
  const blocks = heights.map((number, i) => ({ number, ts: 1_000 + i }));
  const { onchain, small } = await readPoolRows(rpc, blocks, { onchain: true, small: true });
  const price = String(large);
  assert.deepEqual(onchain, [
    ["17714161", "1000", "", "", "", "", "", ""],
    ["17714162", "1001", price, "", "", "7", "", ""],
    ["21198259", "1002", price, price, "", "7", "7", ""],
    ["21201184", "1003", price, price, price, "7", "7", "7"],
  ]);
  assert.deepEqual(small[0], ["17714161", "", "", "", "", "", "", "", "", ""]);
  assert.deepEqual(small[1], ["17714162", price, "7", "", "", "", "", "", "", ""]);
  assert.deepEqual(small[3], ["21201184", price, "7", price, "4", "5", "22", "23", "31", "32"]);
  assert.equal(calls.filter(c => c.method === "eth_getCode").length, 6);
  assert.equal(calls.filter(c => c.method === "eth_call" && Number(c.params[1]) === heights[3]).length, 9);
  assert.deepEqual(await readPoolRows(rpc, blocks, { onchain: false, small: true }), { onchain: [], small });
  assert.deepEqual(await readPoolRows(rpc, blocks, { onchain: true, small: false }), { onchain, small: [] });
});

test("empty responses from a deployed venue stop the batch", async () => {
  const rpc = fixtureRpc(({ method }) => method === "eth_getCode" ? "0x6000" : "0x");
  await assert.rejects(readPoolRows(rpc, [{ number: 10, ts: 1_000 }], { onchain: false, small: true }),
    /Empty call result from deployed/);
});
