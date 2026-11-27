import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { RPC_CONFIG } from '../config.ts';

export const repoEnvPath = fileURLToPath(new URL('../../../.env', import.meta.url));

export function redactError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // RPC errors may embed full calldata or even a raw signed transaction.
  return message.replace(/(?:0x)?[a-f0-9]{64,}/gi, '[REDACTED]');
}

function withSettingsFile<T>(use: (env: NodeJS.ProcessEnv) => T): T {
  let settings: NodeJS.ProcessEnv;
  try {
    settings = parseEnv(readFileSync(repoEnvPath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Cannot read the repository .env file');
    settings = {};
  }
  return use(settings);
}

export function publicSettings() {
  return withSettingsFile(file => {
    const setting = (name: string) => (process.env[name] ?? file[name])?.trim() || undefined;
    const chain = setting('HSK_CHAIN_ID');
    if (chain !== undefined && !/^(133|177)$/.test(chain)) throw new Error('HSK_CHAIN_ID must be 133 or 177');
    return {
      rpcUrl: setting('HSK_RPC_URL') ?? RPC_CONFIG.url,
      executorAddress: setting('EXECUTOR_ADDRESS'),
      ownerAddress: setting('OWNER_ADDRESS'),
      chainId: chain === undefined ? undefined : Number(chain),
    };
  });
}

export function createOperatorAccount() {
  if (process.env.OPERATOR_PRIVATE_KEY !== undefined) return accountFromKey(process.env.OPERATOR_PRIVATE_KEY.trim());
  return withSettingsFile(file => accountFromKey(file.OPERATOR_PRIVATE_KEY?.trim()));
}

function accountFromKey(key: string | undefined) {
  if (!key) throw new Error('Set OPERATOR_PRIVATE_KEY in the environment or repository .env');
  if (/^0x[0-9a-f]{64}$/i.test(key)) {
    try {
      return privateKeyToAccount(key as Hex);
    } catch {
      // The signer can also reject a scalar outside the curve order.
    }
  }
  throw new Error('OPERATOR_PRIVATE_KEY is invalid');
}
