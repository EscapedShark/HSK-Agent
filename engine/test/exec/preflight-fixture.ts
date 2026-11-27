import { decodeFunctionData, encodeFunctionResult, erc20Abi, isAddressEqual, parseAbi, toHex, zeroAddress } from 'viem';
import type { Abi, Address, Hex } from 'viem';
import { ASSETS, POOLS, USDT } from '../../src/config.ts';
import { agentExecutorAbi } from '../../src/exec/agentExecutorAbi.ts';

const poolAbi = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
]);

export function preflightRpc(options: {
  operator: Address;
  executorAddress: Address;
  owner?: Address;
  chainId?: number;
  paused?: boolean;
  code?: Hex;
  tokenBalance?: bigint;
  operatorBalance?: bigint;
  pendingNonce?: number;
  poolEnabled?: boolean;
  poolToken1?: Address;
  usdt?: Address;
  swaps?: bigint;
  clientVersion?: string;
  forked?: boolean;
  instanceId?: string;
  missingCodeAt?: Address;
}) {
  return async ({ method, params = [] }: { method: string; params?: readonly unknown[] }): Promise<unknown> => {
    switch (method) {
      case 'eth_chainId': return toHex(options.chainId ?? 177);
      case 'eth_blockNumber': return '0x123';
      case 'web3_clientVersion': return options.clientVersion ?? 'anvil/v1';
      case 'anvil_metadata': return { instanceId: options.instanceId ?? '0x' + '02'.repeat(32), forkedNetwork: options.forked === false ? null : {
        chainId: 177, forkBlockHash: '0x' + '01'.repeat(32),
      } };
      case 'eth_getCode':
        if (options.missingCodeAt && isAddressEqual(params[0] as Address, options.missingCodeAt)) return '0x';
        return isAddressEqual(params[0] as Address, options.executorAddress) ? options.code ?? '0x60' : '0x60';
      case 'eth_getBalance': return toHex(options.operatorBalance ?? 10n ** 18n);
      case 'eth_getTransactionCount': return toHex(params[1] === 'pending' ? options.pendingNonce ?? 0 : 0);
      case 'eth_call': {
        const { to, data } = params[0] as { to: Address; data: Hex };
        const pool = ASSETS.find(symbol => isAddressEqual(POOLS[symbol].address as Address, to));
        const abi: Abi = isAddressEqual(to, options.executorAddress) ? agentExecutorAbi : pool ? poolAbi : erc20Abi;
        const { functionName, args } = decodeFunctionData({ abi, data });
        let result: unknown;
        switch (functionName) {
          case 'owner': result = options.owner ?? '0x1111111111111111111111111111111111111111'; break;
          case 'operator': result = options.operator; break;
          case 'paused': result = options.paused ?? false; break;
          case 'usdt': result = options.usdt ?? USDT.address; break;
          case 'dailyUsage': result = [20_000n, options.swaps ?? 0n, 0n]; break;
          case 'maxSwapsPerDay': result = 50n; break;
          case 'maxNotionalUsdtPerDay': result = 1000_000_000n; break;
          case 'pools': {
            const symbol = ASSETS.find(key => isAddressEqual(POOLS[key].address as Address, args![0] as Address))!;
            const { address, decimals } = POOLS[symbol].token0;
            result = [options.poolEnabled ?? true, address, decimals, true, 100n * 10n ** BigInt(decimals), 100_000_000n, zeroAddress, 86400, 300, 600, 300];
            break;
          }
          case 'token0': result = POOLS[pool!].token0.address; break;
          case 'token1': result = options.poolToken1 ?? USDT.address; break;
          case 'fee': result = POOLS[pool!].fee; break;
          case 'balanceOf': result = options.tokenBalance ?? 10n ** 25n; break;
          case 'decimals': result = USDT.decimals; break;
          default: throw new Error(`Unexpected fixture contract read ${functionName}`);
        }
        return encodeFunctionResult({ abi, functionName, result });
      }
      default: throw new Error(`Unexpected fixture RPC method ${method}`);
    }
  };
}
