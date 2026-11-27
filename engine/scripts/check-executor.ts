import { parseArgs } from 'node:util';
import { loadDeployment } from '../src/exec/deployment.ts';
import { expectedChainId, formatPreflight, readPreflight } from '../src/exec/preflight.ts';
import { publicSettings, redactError } from '../src/exec/security.ts';

async function main() {
  const { values } = parseArgs({ options: {
    rpc: { type: 'string' }, executor: { type: 'string' }, 'market-config': { type: 'string' },
  } });
  const env = publicSettings();
  const rpcUrl = values.rpc ?? env.rpcUrl;
  const chainId = expectedChainId(rpcUrl, env.chainId);
  const executorAddress = values.executor ?? env.executorAddress;
  if (!executorAddress) throw new Error('Set EXECUTOR_ADDRESS or pass --executor');
  const snapshot = await readPreflight({
    rpcUrl, executorAddress, deployment: loadDeployment(chainId, values['market-config']),
  });
  console.log(formatPreflight(snapshot));
  if (snapshot.chainId !== chainId) throw new Error(`Expected chain ${chainId}, connected to ${snapshot.chainId}`);
}

if (import.meta.main) {
  main().catch(error => { console.error(redactError(error)); process.exitCode = 1; });
}
