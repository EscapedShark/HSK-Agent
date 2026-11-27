import { createHash } from 'node:crypto';
import type { AutoGapDecision } from '../autogap/types.ts';
import type { Decision } from '../orders/types.ts';
import { stringifyJson } from '../store/json.ts';
import type { Executor } from './types.ts';

export function hashDecision(decision: Decision | AutoGapDecision): string {
  return `0x${createHash('sha256').update(stringifyJson(decision)).digest('hex')}`;
}

export function createShadowExecutor(): Executor {
  return {
    kind: 'shadow',
    async execute({ amountInRaw, minAmountOutRaw, expectedOutRaw, block, quote }) {
      if (amountInRaw <= 0n || minAmountOutRaw < 0n || expectedOutRaw <= 0n
        || expectedOutRaw < minAmountOutRaw || amountInRaw !== quote.amountInRaw
        || expectedOutRaw !== quote.amountOutRaw) {
        return { ok: false, simulated: true, amountOutRaw: 0n, block, error: 'invalid execution quote' };
      }
      return { ok: true, simulated: true, amountOutRaw: expectedOutRaw, block };
    },
  };
}
