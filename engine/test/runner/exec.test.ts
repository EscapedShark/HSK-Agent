import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createShadowExecutor, hashDecision } from '../../src/exec/shadow.ts';
import type { ExecutionRequest } from '../../src/exec/types.ts';
import type { Decision } from '../../src/orders/types.ts';

test('shadow executor fills the pinned quote output and rejects inconsistent quote amounts', async () => {
  const decision: Decision = {
    action: 'trade', amountInRaw: 100n, minAmountOutRaw: 200n, expectedOutRaw: 201n,
    edgeBps: 55, thresholdBps: 50, reasonCode: 'EDGE_ACCEPTED', reasonText: 'Quote qualifies.',
  };
  const reasonHash = hashDecision(decision);
  const json = JSON.stringify({ ...decision, amountInRaw: '100', minAmountOutRaw: '200', expectedOutRaw: '201' });
  assert.equal(reasonHash, `0x${createHash('sha256').update(json).digest('hex')}`);
  const request: ExecutionRequest = {
    asset: 'WETH', side: 'buy', orderId: 'smart', block: '0x123', reasonHash,
    amountInRaw: decision.amountInRaw, minAmountOutRaw: decision.minAmountOutRaw, expectedOutRaw: decision.expectedOutRaw,
    quote: { amountInRaw: decision.amountInRaw, amountOutRaw: decision.expectedOutRaw },
  };
  const executor = createShadowExecutor();
  assert.equal(executor.kind, 'shadow');
  assert.deepEqual(await executor.execute(request), {
    ok: true, amountOutRaw: 201n, simulated: true, block: '0x123',
  });
  assert.deepEqual(await executor.execute({ ...request, expectedOutRaw: 202n }), {
    ok: false, amountOutRaw: 0n, simulated: true, block: '0x123', error: 'invalid execution quote',
  });
});
