import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempDisposableSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { backtestAutoGap, compareAutoGap, loadAutoGapSamples } from '../../src/autogap/backtest.ts';
import { AUTO_GAP_DEFAULTS } from '../../src/autogap/config.ts';
import { ENGINE_DIR } from '../../src/config.ts';
import { replayQuote } from '../../src/orders/quotes.ts';

const START = 1_800_000_000;
const times = Array.from({ length: 5 }, (_, i) => START + i * 600);
const poolSqrt = BigInt(Math.floor(Math.sqrt(96 / 1e12) * 2 ** 96));
const ranges = [{ from: START - 300, to: times.at(-1)! + 300, interval: '5m' }];
const ENABLED = { ...AUTO_GAP_DEFAULTS, enabled: true };

function writeBars(dir: string, name: string, closes: number[]) {
  writeFileSync(join(dir, 'cex', name), times.map((time, i) => `${time - 300},${closes[i]}`).join('\n'));
}

function writeManifest(dir: string, file: string) {
  writeFileSync(join(dir, 'cex/intervals.json'), JSON.stringify({
    references: { WHSK: file }, files: { 'HSK_gate.csv': ranges, 'HSK_mexc.csv': ranges },
  }));
}

function fixture(t: TestContext) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'hsk-autogap-'));
  t.after(() => temp.remove());
  const dir = temp.path;
  mkdirSync(join(dir, 'cex'));
  const liquidity = [1n, 10n ** 21n, 0n, 10n ** 21n, 0n];
  writeFileSync(join(dir, 'onchain_10min.csv'), [
    'block,ts,sq_whsk,sq_weth,sq_wbtc,l_whsk,l_weth,l_wbtc',
    ...times.map((time, i) => `${i + 1},${time},${poolSqrt},,,${liquidity[i]},,`),
  ].join('\n'));
  writeBars(dir, 'HSK_gate.csv', times.map(() => 96));
  writeBars(dir, 'HSK_mexc.csv', [100, 100, 70, 90, 90]);
  writeManifest(dir, 'HSK_mexc.csv');
  return dir;
}

test('the CLI and AI start flat at the first usable sample and hold through zero liquidity', async t => {
  const dir = fixture(t);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    ['src/autogap/replay.ts', '--json', '--asset', 'WHSK', '--data-dir', dir, ...args],
    { cwd: ENGINE_DIR, encoding: 'utf8' }));
  const report = cli('--usable-only');
  assert.equal(report.references.WHSK, 'HSK_mexc.csv');
  const row = report.results[0].assets[0];
  assert.equal(row.firstSampleTimestampMs, times[1] * 1000);
  assert.equal(row.lastSampleTimestampMs, times[4] * 1000);
  assert.equal(row.sampleCount, 4);
  assert.equal(row.buys, 1);
  assert.equal(row.sells, 1);
  assert.equal(row.stopLossExits, 1);
  assert.equal(row.lowestReference, 70);
  assert.ok(row.maxDrawdownUsdt > 15); // The reference fell while the outage prevented an exit.
  const comparison = await compareAutoGap('WHSK', ENABLED, ENABLED, dir);
  assert.equal(comparison.current.totalPnlUsdt, row.totalPnlUsdt);
  assert.equal(comparison.current.maxDrawdownUsdt, Number(row.maxDrawdownUsdt.toFixed(2)));
  assert.deepEqual(comparison.current, comparison.proposed);
  assert.deepEqual(comparison.period, { from: new Date(times[1] * 1000).toISOString(),
    to: new Date(times[4] * 1000).toISOString(), samples: 4 });
  const gate = cli('--usable-only', '--whsk-reference', 'gate');
  assert.equal(gate.references.WHSK, 'HSK_gate.csv');
  assert.equal(gate.results[0].assets[0].buys, 0);
  assert.equal(cli().results[0].assets[0].sampleCount, 5);
});

test('the AI shares parsed samples by directory and refreshes changed bars and manifest references', async t => {
  const dir = fixture(t);
  const other = fixture(t);
  const [first, same] = await Promise.all([loadAutoGapSamples('WHSK', dir), loadAutoGapSamples('WHSK', dir)]);
  assert.equal(first, same);
  assert.notEqual(first, await loadAutoGapSamples('WHSK', other));
  writeBars(dir, 'HSK_mexc.csv', [100, 101, 70, 90, 90]); // Same file size, different mtime.
  utimesSync(join(dir, 'cex/HSK_mexc.csv'), START, START);
  assert.equal((await loadAutoGapSamples('WHSK', dir))[0].refMid, 101);
  writeBars(dir, 'HSK_mexc.csv', times.map(() => 96));
  assert.equal((await backtestAutoGap('WHSK', ENABLED, dir)).buys, 0);
  assert.equal((await backtestAutoGap('WHSK', ENABLED, other)).buys, 1);
  writeBars(dir, 'HSK_gate.csv', [100, 100, 70, 90, 90]);
  writeManifest(dir, 'HSK_gate.csv');
  assert.equal((await backtestAutoGap('WHSK', ENABLED, dir)).buys, 1);
});

test('a disabled backtest config starts flat and opens no inventory', async t => {
  const comparison = await compareAutoGap('WHSK', ENABLED, { ...ENABLED, enabled: false }, fixture(t));
  assert.equal(comparison.current.buys, 1);
  assert.deepEqual([comparison.proposed.buys, comparison.proposed.sells, comparison.proposed.totalPnlUsdt], [0, 0, 0]);
});

test('a 0.5067 USDT loss survives the subtraction of replay totals that display only a 0.50 difference', async t => {
  const dir = fixture(t);
  const bought = Number(replayQuote('buy', 40_000_000n, poolSqrt, 10n ** 21n)) / 1e18;
  writeBars(dir, 'HSK_mexc.csv', [100, 100, 100, 100, 41.0134 / bought]);
  const current = { ...ENABLED, clipUsdt: 40, cooldownMs: 24 * 3_600_000 };
  const result = await compareAutoGap('WHSK', current, { ...current, clipUsdt: 20 }, dir);
  assert.equal(result.current.totalPnlUsdt.toFixed(2), '1.01');
  assert.equal(result.proposed.totalPnlUsdt.toFixed(2), '0.51');
  assert.equal(result.deltaTotalUsdt.toFixed(4), '-0.5067');
  assert.ok(result.deltaTotalUsdt < -0.5);
});

test('legacy samples retain their whole period in the AI backtest', async t => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'onchain_10min.csv'), [
    'block,ts,sq_whsk,sq_weth,sq_wbtc',
    ...times.map((time, i) => `${i + 1},${time},${poolSqrt},1,1`),
  ].join('\n'));
  const result = await backtestAutoGap('WHSK', AUTO_GAP_DEFAULTS, dir);
  assert.equal(result.firstSampleTimestampMs, times[0] * 1000);
  assert.equal(result.lastSampleTimestampMs, times[4] * 1000);
  assert.equal(result.sampleCount, times.length);
});
