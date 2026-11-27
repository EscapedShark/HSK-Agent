import { readFileSync } from 'node:fs';
import { getAddress, isAddress, zeroAddress } from 'viem';
import type { Address } from 'viem';
import { ASSETS, ORACLE_FEEDS, POOLS, QUOTER_V2, USDT } from '../config.ts';
import type { Asset, OracleFeed } from '../config.ts';

export interface MarketDeployment {
  usdt: Address;
  pools: Record<Asset, { address: Address; asset: Address }>;
  quoter: Address;
  oracles: Record<OracleFeed, Address>;
}

function addresses<T extends string, V>(keys: readonly T[], value: (key: T) => V): Record<T, V> {
  return Object.fromEntries(keys.map(key => [key, value(key)])) as Record<T, V>;
}

const feeds = Object.keys(ORACLE_FEEDS) as OracleFeed[];
export const marketDeployment: MarketDeployment = {
  usdt: getAddress(USDT.address),
  pools: addresses(ASSETS, key => ({ address: getAddress(POOLS[key].address), asset: getAddress(POOLS[key].token0.address) })),
  quoter: getAddress(QUOTER_V2),
  oracles: addresses(feeds, key => getAddress(ORACLE_FEEDS[key])),
};

export function loadDeployment(chainId: number, file?: string): MarketDeployment {
  if (!file) return marketDeployment;
  if (chainId !== 133) throw new Error('--market-config applies only to HSK testnet (133)');
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Cannot read testnet market configuration as JSON');
  }
  function address(value: unknown, field: string): Address {
    if (typeof value !== 'string' || !isAddress(value) || value === zeroAddress) {
      throw new Error(`Missing or invalid address in market configuration: ${field}`);
    }
    return getAddress(value);
  }
  const deployment = {
    usdt: address(config?.usdt, 'usdt'),
    quoter: address(config?.quoter, 'quoter'),
    pools: addresses(ASSETS, key => ({
      address: address(config?.pools?.[key]?.address, `pools.${key}.address`),
      asset: address(config?.pools?.[key]?.asset, `pools.${key}.asset`),
    })),
    oracles: addresses(feeds, key => address(config?.oracles?.[key], `oracles.${key}`)),
  };
  const venues = [deployment.usdt, deployment.quoter, ...Object.values(deployment.pools).flatMap(p => [p.address, p.asset])];
  if (new Set(venues).size !== venues.length) throw new Error('Duplicate pool, token or quoter in market configuration');
  return deployment;
}
