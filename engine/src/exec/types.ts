import type { Asset } from '../config.ts';
import type { QuoteRecord } from '../monitor.ts';
import type { Side } from '../orders/types.ts';

export type LiveEvidence = 'mainnet live' | 'testnet' | 'anvil fork';

export interface ExecutionRequest {
  readonly asset: Asset;
  readonly side: Side;
  readonly amountInRaw: bigint;
  readonly minAmountOutRaw: bigint;
  readonly expectedOutRaw: bigint;
  readonly orderId: string;
  readonly reasonHash: string;
  readonly remainingNotionalUsdtRaw?: bigint;
  readonly referenceValidUntilMs?: number;
  readonly signal?: AbortSignal;
  /** Persist the signed hash and nonce before the first network submission. */
  readonly beforeBroadcast?: (tx: { txHash: string; nonce: number }) => Promise<void>;
  readonly block: string;
  readonly quote: {
    readonly amountInRaw: bigint;
    readonly amountOutRaw: bigint;
    readonly details?: QuoteRecord;
  };
}

export interface ExecutionResult {
  readonly ok: boolean;
  readonly amountOutRaw: bigint;
  readonly simulated: boolean;
  readonly txHash?: string;
  readonly block?: string;
  readonly gasUsed?: string;
  readonly feeWei?: string;
  /** Actual ERC-20 payment from the executor, including partial fills. */
  readonly amountInRaw?: bigint;
  readonly evidence?: LiveEvidence;
  readonly chargedNotionalUsdtRaw?: string;
  readonly skipped?: boolean;
  readonly blocked?: boolean;
  readonly uncertain?: boolean;
  readonly error?: string;
}

export interface Executor {
  readonly kind: 'shadow' | 'contract';
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
}
