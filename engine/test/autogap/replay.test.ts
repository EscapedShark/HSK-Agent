import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUTO_GAP_DEFAULTS } from '../../src/autogap/config.ts';
import { replayAutoGap } from '../../src/autogap/replay.ts';
import { usdtToRaw } from '../../src/orders/amounts.ts';
import type { QuoteProvider } from '../../src/orders/quotes.ts';
import type { Snapshot } from '../../src/orders/types.ts';

const TEN_MINUTES_MS = 600_000;
const TOKEN_SCALE = 10n ** 18n;
const CONFIG = { ...AUTO_GAP_DEFAULTS, enabled: true };

function sample(index: number, refMid: number | null): Snapshot {
  return {
    asset: 'WETH', timestampMs: index * TEN_MINUTES_MS, block: `0x${(index + 1).toString(16)}`,
    poolMid: 100, prevPoolMid: index === 0 ? null : 100, refMid, referenceReliable: refMid !== null,
  };
}

function quotesFor(snapshot: Snapshot): QuoteProvider {
  return {
    async quoteBuy(_asset, input) {
      return snapshot.timestampMs === 0 ? input * TOKEN_SCALE * 102n / usdtToRaw(10_000) : 0n;
    },
    async quoteSell(_asset, input) {
      return snapshot.timestampMs === TEN_MINUTES_MS ? input * usdtToRaw(79.2) / TOKEN_SCALE : 0n;
    },
  };
}

test('synthetic replay marks held inventory and decomposes total P&L into execution edge and drift', async () => {
  const result = await replayAutoGap('WETH', [sample(0, 100), sample(1, 80), sample(2, 90)], CONFIG, quotesFor);
  assert.equal(result.buys, 1);
  assert.equal(result.sells, 1);
  assert.equal(result.stopLossExits, 1);
  assert.equal(result.unwindExits, 0);
  assert.ok(Math.abs(result.averageEntryEdgeBps! - 200) < 1e-9);
  assert.ok(Math.abs(result.averageExitEdgeBps! + 100) < 1e-9);
  assert.equal(result.finalReference, 90);
  assert.equal(result.finalReferenceTimestampMs, 2 * TEN_MINUTES_MS);

  // Buy 0.51 WETH for $50, then stop out of 0.5 WETH for $39.60.
  // Allocate $49.019607 of the average cost to the sale, and mark 0.01 WETH at $0.90.
  assert.ok(Math.abs(result.realizedPnlUsdt + 9.419607) < 1e-10);
  assert.ok(Math.abs(result.unrealizedPnlUsdt! + 0.080393) < 1e-10);
  assert.ok(Math.abs(result.totalPnlUsdt! + 9.50) < 1e-10);
  assert.ok(Math.abs(result.pnlBps! + 950) < 1e-9);
  assert.ok(Math.abs(result.maxInventoryUsdt - 51) < 1e-10);
  assert.ok(Math.abs(result.maxDrawdownUsdt - 10.60) < 1e-10);
  // The entry captures $1 against its reference. The urgent sale gives back $0.40.
  assert.ok(Math.abs(result.edgeCaptureUsdt - 0.60) < 1e-10);
  assert.ok(Math.abs(result.inventoryDriftUsdt! + 10.10) < 1e-10);
  assert.ok(Math.abs(result.edgeCaptureUsdt + result.inventoryDriftUsdt! - result.totalPnlUsdt!) < 1e-12);
});

test('replay identifies the last reliable reference when later observations are unusable', async () => {
  const result = await replayAutoGap('WETH', [sample(0, 100), sample(1, null),
    { ...sample(2, 50), referenceReliable: false }], CONFIG, quotesFor);
  assert.equal(result.buys, 1);
  assert.equal(result.sells, 0);
  assert.equal(result.finalReference, 100);
  assert.equal(result.finalReferenceTimestampMs, 0);
  assert.ok(Math.abs(result.totalPnlUsdt! - 1) < 1e-10);
  assert.ok(Math.abs(result.inventoryDriftUsdt!) < 1e-10);
});

test('replay rejects mismatched assets and backward timestamps before marking them', async () => {
  await assert.rejects(replayAutoGap('WETH', [sample(0, 100), { ...sample(1, 80), asset: 'WBTC' }], CONFIG, quotesFor),
    /Expected a WETH replay sample/);
  await assert.rejects(replayAutoGap('WETH', [sample(1, 80), sample(0, 100)], CONFIG, quotesFor), /chronological order/);
});
