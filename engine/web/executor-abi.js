// Owner-panel write subset from contracts/out/AgentExecutor.sol/AgentExecutor.json (abi and methodIdentifiers).
// The contract also permits its operator to pause. The panel requires the owner for every action.
export const EXECUTOR_OWNER_ABI = [
  {
    type: 'function', name: 'pause', inputs: [], outputs: [], stateMutability: 'nonpayable',
  },
  {
    type: 'function', name: 'unpause', inputs: [], outputs: [], stateMutability: 'nonpayable',
  },
  {
    type: 'function', name: 'setDailyLimits',
    inputs: [
      { name: 'newMaxSwapsPerDay', type: 'uint256', internalType: 'uint256' },
      { name: 'newMaxNotionalUsdtPerDay', type: 'uint256', internalType: 'uint256' },
    ],
    outputs: [], stateMutability: 'nonpayable',
  },
  {
    type: 'function', name: 'setPool',
    inputs: [
      { name: 'pool', type: 'address', internalType: 'address' },
      { name: 'enabled', type: 'bool', internalType: 'bool' },
      { name: 'maxAssetIn', type: 'uint256', internalType: 'uint256' },
      { name: 'maxUsdtIn', type: 'uint256', internalType: 'uint256' },
      { name: 'oracle', type: 'address', internalType: 'address' },
      { name: 'maxOracleAge', type: 'uint32', internalType: 'uint32' },
      { name: 'maxOracleDevBps', type: 'uint16', internalType: 'uint16' },
      { name: 'twapWindow', type: 'uint32', internalType: 'uint32' },
      { name: 'maxTwapDevTicks', type: 'int24', internalType: 'int24' },
    ],
    outputs: [], stateMutability: 'nonpayable',
  },
  {
    type: 'function', name: 'disablePool',
    inputs: [{ name: 'pool', type: 'address', internalType: 'address' }],
    outputs: [], stateMutability: 'nonpayable',
  },
  {
    type: 'function', name: 'withdraw',
    inputs: [
      { name: 'token', type: 'address', internalType: 'address' },
      { name: 'amount', type: 'uint256', internalType: 'uint256' },
    ],
    outputs: [], stateMutability: 'nonpayable',
  },
];

export const EXECUTOR_OWNER_SELECTORS = {
  pause: '8456cb59',
  unpause: '3f4ba83a',
  setDailyLimits: '9883cffe',
  setPool: '5724c143',
  disablePool: 'dcaaa61b',
  withdraw: 'f3fef3a3',
};
