import { RpcClient, ethCall } from '../chain/rpc.ts';
import type { RpcCall } from '../chain/rpc.ts';
import { SELECTORS, encodeAddress } from '../chain/abi.ts';
import { ASSETS } from '../config.ts';
import { marketDeployment } from '../exec/deployment.ts';
import type { MarketDeployment } from '../exec/deployment.ts';

// The existing monitor and quote provider construct calls for the canonical HSK markets.
// Route those read-only calls to the matching testnet markets, preserving their block tags.
export function marketRpc(rpcUrl: string, deployment: MarketDeployment): RpcClient {
  if (deployment === marketDeployment) return new RpcClient({ url: rpcUrl });
  const targets = new Map<string, string>();
  const tokens = new Map<string, string>();
  for (const asset of ASSETS) {
    targets.set(marketDeployment.pools[asset].address.toLowerCase(), deployment.pools[asset].address);
    tokens.set(encodeAddress(marketDeployment.pools[asset].asset), encodeAddress(deployment.pools[asset].asset));
  }
  tokens.set(encodeAddress(marketDeployment.usdt), encodeAddress(deployment.usdt));
  for (const feed of Object.keys(deployment.oracles) as (keyof MarketDeployment['oracles'])[]) {
    targets.set(marketDeployment.oracles[feed].toLowerCase(), deployment.oracles[feed]);
  }

  function route(call: RpcCall): RpcCall {
    if (call.method === 'eth_blockNumber') return call;
    const [{ to, data }, block] = call.params;
    if (to.toLowerCase() === marketDeployment.quoter.toLowerCase()) {
      const selector = SELECTORS.quoteExactInputSingle;
      if (!data.startsWith(selector) || data.length !== selector.length + 5 * 64) throw new Error('Unknown quote call');
      const start = selector.length;
      const tokenIn = tokens.get(data.slice(start, start + 64));
      const tokenOut = tokens.get(data.slice(start + 64, start + 128));
      if (!tokenIn || !tokenOut) throw new Error('Unknown quote token');
      return ethCall(deployment.quoter, selector + tokenIn + tokenOut + data.slice(start + 128), block);
    }
    const target = targets.get(to.toLowerCase());
    if (!target) throw new Error('Unknown testnet market read');
    return ethCall(target, data, block);
  }
  class TestnetRpc extends RpcClient {
    override batch(calls: readonly RpcCall[], signal?: AbortSignal) { return super.batch(calls.map(route), signal); }
    override call(call: RpcCall, signal?: AbortSignal) { return super.call(route(call), signal); }
  }
  return new TestnetRpc({ url: rpcUrl });
}
