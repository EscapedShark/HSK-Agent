import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, rmdir, stat, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { backfillHistory, createJsonRequest, parseBackfillArgs } from "../../scripts/backfill-history.ts";
import type { JsonRequest } from "../../scripts/backfill-history.ts";
import { loadResearchSamples } from "../../src/replay/data.ts";

const START = Date.parse("2026-01-30T12:17:39Z") / 1000;
const HEIGHT = 17_714_162;
const iso = (t: number) => new Date(t * 1000).toISOString();
const hex = (v: number) => "0x" + v.toString(16);
const word = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

async function output(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "hsk-history-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const fixture: JsonRequest = async (raw, init) => {
  if (init?.method === "POST") {
    const calls: { id: number; method: string; params: unknown[] }[] = JSON.parse(String(init.body));
    return calls.map(({ id, method, params }) => {
      if (method === "eth_getBlockByNumber") {
        const height = params[0] === "latest" ? HEIGHT + 100_000 : Number(params[0]);
        return { id, result: { number: hex(height), timestamp: hex(START + (height - HEIGHT) * 2) } };
      }
      if (method === "eth_getCode") return { id, result: "0x" };
      assert.equal(method, "eth_call");
      const { data } = params[0] as { data: string };
      return { id, result: data === "0x3850c7bd" ? word(1n << 80n) : data === "0x1a686502" ? word(99n) : "0x" };
    });
  }
  const url = new URL(raw);
  const gate = url.hostname === "api.gateio.ws";
  const query = url.searchParams;
  const step = gate ? 3600 : 300;
  if (gate && query.get("interval") === "5m") return [];
  const from = gate ? Number(query.get("from")) : Number(query.get("startTime")) / 1000;
  const to = gate ? Number(query.get("to")) : Number(query.get("endTime")) / 1000;
  const bars = [];
  for (let ts = from; ts <= to; ts += step) {
    bars.push(gate ? [String(ts), "1", "0.09"] : [ts * 1000, "1", "1", "1", "100"]);
  }
  return bars;
};
const noRequests: JsonRequest = async () => { throw new Error("Completed range was requested again"); };
function options(dir: string, to: number, only?: string) {
  return parseBackfillArgs(["--out", dir, "--to", iso(to), ...(only ? ["--only", only] : [])]);
}

test("independent groups share the target grid, append in order, and fully covered reruns do no I/O to sources", async t => {
  const dir = await output(t);
  const first = await backfillHistory(options(dir, START + 600, "onchain"), fixture);
  assert.equal(first.files["onchain_10min.csv"].rows, 2);
  const mainFile = join(dir, "onchain_10min.csv");
  const original = await readFile(mainFile, "utf8");
  await backfillHistory(options(dir, START + 1800, "small"), fixture);
  assert.equal(await readFile(mainFile, "utf8"), original);
  const through = START + 3600;
  await backfillHistory(options(dir, through), fixture);
  const main = await readFile(mainFile, "utf8");
  assert.ok(main.startsWith(original));
  const lines = main.trimEnd().split("\n");
  const blocks = lines.slice(1).map(line => Number(line.split(",")[0]));
  assert.deepEqual(blocks, Array.from({ length: 7 }, (_, i) => HEIGHT + 300 * i));
  assert.deepEqual((await readFile(join(dir, "small_pools_10min.csv"), "utf8")).trimEnd()
    .split("\n").slice(1).map(line => Number(line.split(",")[0])), blocks);
  const { WHSK, WETH } = await loadResearchSamples(dir);
  assert.deepEqual(WHSK.map(s => s.liquidity), Array(7).fill(99n));
  assert.deepEqual(WHSK.map(s => s.refMid), Array(7).fill(0.09));
  assert.deepEqual(WETH, []);
  const mtime = (await stat(mainFile, { bigint: true })).mtimeNs;
  await backfillHistory(options(dir, through, "onchain"), noRequests);
  assert.equal((await stat(mainFile, { bigint: true })).mtimeNs, mtime);
  const manifest = JSON.parse(await readFile(join(dir, "cex/intervals.json"), "utf8"));
  assert.equal(manifest.files["HSK_gate.csv"][0].interval, "1h");
  assert.equal(manifest.files["HSK_mexc.csv"][0].interval, "5m");
  assert.equal(manifest.coverage["HSK_gate.csv"].rows, 2);
  await unlink(join(dir, "cex/intervals.json"));
  await backfillHistory(options(dir, through, "onchain"), noRequests);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "cex/intervals.json"), "utf8")), manifest);
  await assert.rejects(backfillHistory({ ...options(dir, through), interval: 120 }, noRequests), /different --from/);
});

test("extending exchange coverage preserves the selected reference", async t => {
  const dir = await output(t);
  await backfillHistory(options(dir, START, "cex"), fixture);
  const path = join(dir, "cex/intervals.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.references = { WHSK: "HSK_mexc.csv" };
  await writeFile(path, JSON.stringify(manifest));
  await backfillHistory(options(dir, START + 7200, "cex"), fixture);
  const extended = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(extended.references, manifest.references);
  assert.ok(extended.coverage["HSK_mexc.csv"].rows > manifest.coverage["HSK_mexc.csv"].rows);
});

test("a missing exchange manifest is rebuilt with the reference saved in the checkpoint", async t => {
  const dir = await output(t);
  const through = START + 600;
  await backfillHistory(options(dir, through), fixture);
  const path = join(dir, "cex/intervals.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.references = { WHSK: "HSK_mexc.csv" };
  await writeFile(path, JSON.stringify(manifest));
  // Adopt the reference on resume, even when the existing checkpoint needs no new rows.
  await backfillHistory(options(dir, through, "onchain"), noRequests);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "progress.json"), "utf8")).references, manifest.references);
  await unlink(path);
  await backfillHistory(options(dir, through, "onchain"), noRequests);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), manifest);
  assert.deepEqual((await loadResearchSamples(dir, ["WHSK"])).WHSK.map(sample => sample.refMid), [100, 100]);
});

test("recovery finishes a partial CSV append and retains the fully written sibling without fetching either range", async t => {
  const dir = await output(t);
  // Seed the output with both completed chain files.
  await backfillHistory(options(dir, START, "onchain"), fixture);
  await backfillHistory(options(dir, START, "small"), fixture);
  const main = join(dir, "onchain_10min.csv");
  const small = join(dir, "small_pools_10min.csv");
  const oldSmall = await readFile(small, "utf8");
  // Interrupt after both CSV appends but before the atomic progress rename.
  const obstruction = join(dir, "progress.json.tmp");
  await mkdir(obstruction);
  await assert.rejects(backfillHistory(options(dir, START + 600), fixture), /progress.json.tmp/);
  const expectedMain = await readFile(main, "utf8");
  const expectedSmall = await readFile(small, "utf8");
  assert.ok(expectedSmall.startsWith(oldSmall) && expectedSmall.length > oldSmall.length + 4);
  await rmdir(obstruction);
  await truncate(small, Buffer.byteLength(oldSmall) + 4);
  const mtime = (await stat(main, { bigint: true })).mtimeNs;
  const result = await backfillHistory(options(dir, START + 600, "onchain"), noRequests);
  assert.equal(result.files["small_pools_10min.csv"].rows, 2);
  assert.equal(await readFile(main, "utf8"), expectedMain);
  assert.equal((await stat(main, { bigint: true })).mtimeNs, mtime);
  assert.equal(await readFile(small, "utf8"), expectedSmall);
  await assert.rejects(stat(join(dir, "pending.json")), { code: "ENOENT" });
});

test("JSON transport spaces same-host starts and retries a rate-limited request", async t => {
  const starts: number[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    starts.push(performance.now());
    return starts.length === 1 ? new Response("rate limit", { status: 429 }) : Response.json(42);
  });
  const request = createJsonRequest(50);
  assert.deepEqual(await Promise.all([request("https://fixture.invalid/a"), request("https://fixture.invalid/b")]), [42, 42]);
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 19);
  assert.ok(starts[2] - starts[0] >= 495);
});
