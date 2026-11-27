import {
  balanceOfData, chainName, encodeExecutorCall, formatTokenAmount, isAddress,
  isOwnerAccount, matchesChainId, normalizeChainId, parseTokenAmount, transferData,
} from './lib.js';
import { onLanguageChange, t } from './i18n.js';

const byId = id => document.getElementById(id);
const USDT_DECIMALS = 6;
const ZERO_ADDRESS = '0x' + '0'.repeat(40);
// AgentExecutor.json methodIdentifiers and the ERC-20 decimals() selector.
const OWNER = '0x8da5cb5b';
const DECIMALS = '0x313ce567';
// Defaults for a never-configured pool from contracts/script/Deploy.s.sol.
const DEFAULT_GUARDS = { oracle: ZERO_ADDRESS, maxOracleAge: 86_400, maxOracleDevBps: 300, twapWindow: 600, maxTwapDevTicks: 300 };

class PanelError extends Error {
  constructor(message) {
    const localize = typeof message === 'function' ? message : undefined;
    super(localize ? localize() : message);
    this.localize = localize;
  }
}

function abiWord(value) {
  if (typeof value !== 'string' || !/^0x[\da-f]{64}$/i.test(value)) throw new PanelError(() => t('owner.invalidContractData'));
  return BigInt(value);
}

function usableAddress(value) {
  return isAddress(value) && value !== ZERO_ADDRESS;
}

export function setupOwnerPanel({ getJson, notice, findMetaMask, networkConfig }) {
  const refresh = byId('owner-refresh');
  const connect = byId('owner-connect');
  const switchNetwork = byId('owner-switch');
  const pause = byId('owner-pause');
  const status = byId('owner-status');
  const feedback = byId('owner-feedback');
  const balanceStatus = byId('owner-balance');
  const dialog = byId('owner-confirm');
  const limits = byId('owner-limits');
  const pools = byId('owner-pools');
  const withdraw = byId('owner-withdraw');
  const deposit = byId('owner-deposit');
  const depositStatus = byId('owner-deposit-balance');
  const field = (form, name) => form.elements.namedItem(name);
  const poolSelect = field(pools, 'pool');
  const tokenInput = field(withdraw, 'token');
  const amountInput = field(withdraw, 'amount');
  const depositToken = field(deposit, 'token');
  const depositAmount = field(deposit, 'amount');

  let contract = null;
  let provider = null;
  let account = null;
  let chain = null;
  let walletVersion = 0;
  let tokens = [];
  let balance = null;
  let balanceVersion = 0;
  let walletBalance = null;
  let walletBalanceVersion = 0;
  let busy = false;
  let loading = false;
  let switching = false;
  let tracking = false;
  let renderOpenReview;

  const selectedPool = () => contract?.pools.find(pool => pool.address === poolSelect.value);
  const authorized = () => contract && isOwnerAccount(account, contract.owner) && matchesChainId(chain, contract.chainId);
  const tokenSymbol = token => tokens.find(entry => isOwnerAccount(token, entry.address))?.symbol;
  const poolDecimals = pool => usableAddress(pool.asset) ? pool.assetDecimals
    : tokens.find(entry => entry.symbol === pool.symbol)?.decimals;
  const poolOptionText = pool => `${pool.symbol} · ${pool.enabled ? t('owner.enabled') : t('owner.disabled')}`;

  function renderConnectText() {
    connect.textContent = account ? t('common.walletConnected') : t('common.connectWallet');
  }

  function renderContractText(data) {
    byId('owner-network').textContent = `${chainName(data.chainId)} (${Number(data.chainId)})`;
    byId('owner-paused').textContent = data.paused ? t('owner.paused') : t('owner.active');
    pause.textContent = data.paused ? t('owner.resume') : t('owner.pause');
  }

  function renderPoolText(pool) {
    byId('owner-asset-cap').textContent = pool ? t('owner.poolSellCap', { symbol: pool.symbol }) : t('owner.sellCap');
  }

  function syncControls() {
    const owner = isOwnerAccount(account, contract?.owner);
    const correctChain = matchesChainId(chain, contract?.chainId);
    if (contract) {
      const chainId = contract.chainId;
      notice(status, !account ? () => t('owner.connectToVerify')
        : !correctChain ? () => t('owner.switchInWallet', { network: chainName(chainId) })
          : !owner ? () => t('owner.notOwner') : () => t('owner.ownerConnected'), account && (!correctChain || !owner) ? 'warning' : '');
      byId('owner-account').textContent = contract.owner;
    }
    byId('owner-wallet').textContent = account ?? '—';
    refresh.disabled = busy || loading || switching;
    connect.disabled = !contract || Boolean(account) || busy || loading || switching;
    renderConnectText();
    switchNetwork.hidden = !contract || !account || correctChain;
    switchNetwork.disabled = switching || (busy && !tracking);
    const blocked = !authorized() || busy || loading || switching;
    const pool = selectedPool();
    pause.disabled = blocked;
    limits.querySelector('fieldset').disabled = blocked;
    pools.querySelector('fieldset').disabled = blocked || !pool;
    field(pools, 'save').disabled = !pool || poolDecimals(pool) === undefined;
    field(pools, 'enable').disabled = !pool || pool.enabled || poolDecimals(pool) === undefined;
    field(pools, 'disable').disabled = !pool?.enabled;
    withdraw.querySelector('fieldset').disabled = blocked;
    amountInput.disabled = !balance;
    field(withdraw, 'withdraw').disabled = !balance || balance.raw === 0n;
    deposit.querySelector('fieldset').disabled = blocked || !tokens.length;
  }

  const depositChoice = () => tokens.find(entry => entry.address === depositToken.value);

  // Shows the connected wallet's balance of the token chosen for deposit.
  async function readWalletBalance() {
    const version = ++walletBalanceVersion;
    walletBalance = null;
    const token = depositChoice();
    if (!authorized() || !token) {
      notice(depositStatus, tokens.length ? '' : () => t('owner.noPresetTokens'));
      return;
    }
    try {
      const raw = abiWord(await call(token.address, balanceOfData(account)));
      if (version !== walletBalanceVersion) return;
      walletBalance = { token: token.address, raw };
      notice(depositStatus, () => t('owner.walletBalance', { amount: formatTokenAmount(raw, token.decimals), symbol: token.symbol }));
    } catch {
      if (version === walletBalanceVersion) notice(depositStatus, () => t('owner.walletBalanceFailed'), 'warning');
    }
  }

  function clearBalance() {
    balanceVersion++;
    balance = null;
    amountInput.value = '';
    notice(balanceStatus, '');
    syncControls();
  }

  function showPool() {
    const pool = selectedPool();
    if (!pool) return;
    const decimals = poolDecimals(pool);
    renderPoolText(pool);
    field(pools, 'assetCap').value = decimals === undefined ? '' : formatTokenAmount(pool.maxAssetIn, decimals);
    field(pools, 'usdtCap').value = formatTokenAmount(pool.maxUsdtIn, USDT_DECIMALS);
    syncControls();
  }

  async function readBalance() {
    clearBalance();
    if (!authorized()) return;
    const token = tokenInput.value.trim();
    if (!usableAddress(token)) {
      notice(balanceStatus, () => t('owner.invalidTokenAddress'), 'warning');
      return;
    }
    const version = balanceVersion;
    const destination = contract.address;
    notice(balanceStatus, () => t('owner.readingBalance'));
    try {
      const currentChain = await provider.request({ method: 'eth_chainId' });
      if (!matchesChainId(currentChain, contract?.chainId)) throw new PanelError(() => t('owner.balanceWrongChain'));
      const [precision, amount] = await Promise.all([
        call(token, DECIMALS), call(token, balanceOfData(destination)),
      ]);
      if (version !== balanceVersion) return;
      const decimals = Number(abiWord(precision));
      const raw = abiWord(amount);
      const formatted = formatTokenAmount(raw, decimals);
      amountInput.value = formatted;
      balance = { token, decimals, raw };
      const symbol = tokenSymbol(token);
      notice(balanceStatus, () => t('owner.contractBalance', { balance: `${formatted}${symbol ? ` ${symbol}` : ''}` }));
    } catch {
      if (version === balanceVersion) notice(balanceStatus, () => t('owner.contractBalanceFailed'), 'warning');
    } finally {
      syncControls();
    }
  }

  async function refreshContract() {
    if (loading) return;
    loading = true;
    syncControls();
    try {
      const data = await getJson('/api/contract', { signal: AbortSignal.timeout(25_000) });
      const previous = contract;
      contract = data.address ? data : null;
      byId('owner-contract').hidden = !contract;
      clearBalance();
      if (!contract) {
        notice(status, () => t('owner.contractMissing'));
        return;
      }
      const config = await networkConfig().catch(() => null);
      tokens = matchesChainId(data.chainId, '0xb1') ? config?.tokens ?? [] : [];
      byId('owner-token-list').replaceChildren(...tokens.map(token => new Option(token.symbol, token.address)));
      const previousDeposit = depositToken.value;
      depositToken.replaceChildren(...tokens.map(token => new Option(token.symbol, token.address)));
      depositToken.value = tokens.some(token => token.address === previousDeposit) ? previousDeposit
        : tokens.find(token => token.symbol === 'USDT')?.address ?? '';
      if (!matchesChainId(previous?.chainId, data.chainId)) tokenInput.value = tokens.find(token => token.symbol === 'USDT')?.address ?? '';
      byId('owner-address').textContent = data.address;
      byId('owner-operator').textContent = data.operator;
      renderContractText(data);
      field(limits, 'swaps').value = data.dailyLimits.maxSwapsPerDay;
      field(limits, 'notional').value = formatTokenAmount(data.dailyLimits.maxNotionalUsdtPerDay, USDT_DECIMALS);
      const previousPool = poolSelect.value;
      poolSelect.replaceChildren(...data.pools.map(pool => new Option(poolOptionText(pool), pool.address)));
      if (data.pools.some(pool => pool.address === previousPool)) poolSelect.value = previousPool;
      pools.querySelector('fieldset').hidden = !data.pools.length;
      byId('owner-pool-empty').hidden = data.pools.length > 0;
      showPool();
      if (tokenInput.value) void readBalance();
      void readWalletBalance();
    } catch (error) {
      contract = null;
      byId('owner-contract').hidden = true;
      clearBalance();
      notice(status, error.status ? error.message : () => t('owner.contractReadFailed'), 'warning');
    } finally {
      loading = false;
      syncControls();
    }
  }

  function setWallet(address, chainId) {
    const nextChain = normalizeChainId(chainId);
    if ((address === account || isOwnerAccount(address, account)) && nextChain === chain) return;
    account = address;
    chain = nextChain;
    walletVersion++;
    if (dialog.open) dialog.close('cancel');
    clearBalance();
    if (tokenInput.value) void readBalance();
    void readWalletBalance();
  }

  function call(to, data) {
    return provider.request({ method: 'eth_call', params: [{ to, data }, 'latest'] });
  }

  async function verifyWallet(target, from, requestAccount = false) {
    const version = walletVersion;
    if (requestAccount) {
      const [current] = await provider.request({ method: 'eth_requestAccounts' });
      if (!isOwnerAccount(current, from)) {
        setWallet(isAddress(current) ? current : null, chain);
        throw new PanelError(() => t('owner.walletAccountChanged'));
      }
    }
    const currentChain = await provider.request({ method: 'eth_chainId' });
    if (!matchesChainId(currentChain, target.chainId)) {
      setWallet(account, currentChain);
      throw new PanelError(() => t('owner.walletNetworkMismatch'));
    }
    const result = await call(target.address, OWNER);
    if (version !== walletVersion || dialog.open) throw new PanelError(() => t('owner.walletChanged'));
    if (abiWord(result) >= 1n << 160n) throw new PanelError(() => t('owner.ownerReadFailed'));
    const owner = `0x${result.slice(-40)}`;
    target.owner = owner;
    syncControls();
    if (!isOwnerAccount(from, owner)) throw new PanelError(() => t('owner.notOwner'));
  }

  function renderReview(target, operation, from) {
    const rows = [
      [t('owner.function'), `${operation.name}()`], [t('owner.calledContract'), operation.to ?? target.address],
      [t('owner.network'), `${chainName(target.chainId)} (${Number(target.chainId)})`],
      [t('owner.sendingWallet'), from],
      ...operation.details.map(([label, value]) => [label(), typeof value === 'function' ? value() : value]),
      [t('owner.expectedEffect'), operation.effect()],
    ];
    byId('owner-review').replaceChildren(...rows.map(([label, value]) => {
      const row = document.createElement('div');
      const title = document.createElement('dt');
      const text = document.createElement('dd');
      title.textContent = label;
      text.textContent = value;
      row.append(title, text);
      return row;
    }));
  }

  function review(target, operation, from) {
    renderOpenReview = () => renderReview(target, operation, from);
    renderOpenReview();
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => {
      dialog.addEventListener('close', () => {
        renderOpenReview = undefined;
        resolve(dialog.returnValue === 'approve');
      }, { once: true });
    });
  }

  function walletError(error) {
    if (error instanceof PanelError) return error.localize ?? error.message;
    const code = Number(error?.data?.originalError?.code ?? error?.code);
    if (code === 4001) return () => t('owner.walletRequestCancelled');
    if (code === -32002) return () => t('owner.walletRequestPending');
    return () => t('owner.walletActionFailed');
  }

  async function waitForReceipt(hash, targetChain) {
    for (;;) {
      let message = () => t('owner.receiptPending');
      try {
        const currentChain = await provider.request({ method: 'eth_chainId' });
        if (matchesChainId(currentChain, targetChain)) {
          const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] });
          if (receipt) return receipt;
        } else {
          message = () => t('owner.receiptWrongChain', { network: chainName(targetChain) });
        }
      } catch {
        message = () => t('owner.receiptReadFailed');
      }
      notice(feedback, message);
      await new Promise(resolve => setTimeout(resolve, 3_000));
    }
  }

  async function submit(build) {
    if (busy || loading || switching || !authorized()) return;
    busy = true;
    const target = contract;
    const from = account;
    const version = walletVersion;
    syncControls();
    notice(feedback, '');
    try {
      let operation;
      let data;
      try {
        operation = build();
        // Owner functions go to the executor; a deposit is an ERC-20 transfer sent to the token itself.
        data = operation.data ?? encodeExecutorCall(operation.name, operation.args);
      } catch (error) {
        throw new PanelError(error.localize ?? error.message);
      }
      await verifyWallet(target, from);
      if (!await review(target, operation, from)) return;
      if (version !== walletVersion) throw new PanelError(() => t('owner.walletChanged'));
      await verifyWallet(target, from, true);
      notice(feedback, () => t('owner.approveInWallet'));
      const hash = await provider.request({ method: 'eth_sendTransaction', params: [{ from, to: operation.to ?? target.address, data }] });
      if (typeof hash !== 'string' || !/^0x[\da-f]{64}$/i.test(hash)) throw new PanelError(() => t('owner.invalidHash'));
      const tx = byId('owner-tx-link');
      const explorer = matchesChainId(target.chainId, '0xb1') ? 'https://hsk.blockscout.com' : 'https://testnet-explorer.hskchain.net';
      tx.href = `${explorer}/tx/${hash}`;
      tx.textContent = hash;
      byId('owner-transaction').hidden = false;
      tracking = true;
      syncControls();
      const receipt = await waitForReceipt(hash, target.chainId);
      const succeeded = receipt.status === '0x1';
      notice(feedback, succeeded ? () => t('owner.transactionConfirmed') : () => t('owner.transactionReverted'), succeeded ? 'positive' : 'warning');
      await refreshContract();
    } catch (error) {
      notice(feedback, walletError(error), 'warning');
    } finally {
      tracking = false;
      busy = false;
      syncControls();
    }
  }

  connect.addEventListener('click', async () => {
    if (connect.disabled) return;
    if (!provider) {
      provider = findMetaMask();
      provider?.on?.('accountsChanged', ([next]) => setWallet(isAddress(next) ? next : null, chain));
      provider?.on?.('chainChanged', next => setWallet(account, next));
      provider?.on?.('disconnect', () => setWallet(null, null));
    }
    if (!provider) {
      notice(feedback, () => t('owner.walletMissing'), 'warning');
      return;
    }
    busy = true;
    syncControls();
    notice(feedback, () => t('owner.connectInWallet'));
    try {
      const [next] = await provider.request({ method: 'eth_requestAccounts' });
      if (!isAddress(next)) throw new PanelError(() => t('owner.walletNoAccount'));
      setWallet(next, await provider.request({ method: 'eth_chainId' }));
      notice(feedback, '');
    } catch (error) {
      notice(feedback, walletError(error), 'warning');
    } finally {
      busy = false;
      syncControls();
    }
  });

  switchNetwork.addEventListener('click', async () => {
    if (switchNetwork.disabled || switchNetwork.hidden) return;
    const chainId = contract.chainId;
    switching = true;
    syncControls();
    try {
      const change = () => provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
      try {
        await change();
      } catch (error) {
        if (Number(error?.data?.originalError?.code ?? error?.code) !== 4902) throw error;
        const config = await networkConfig();
        const network = [config.mainnet, config.testnet].find(entry => matchesChainId(entry.chainId, chainId));
        await provider.request({ method: 'wallet_addEthereumChain', params: [network] });
        await change();
      }
      setWallet(account, await provider.request({ method: 'eth_chainId' }));
      if (!tracking) notice(feedback, () => t('owner.networkSwitched'), 'positive');
    } catch (error) {
      notice(feedback, walletError(error), 'warning');
    } finally {
      switching = false;
      syncControls();
    }
  });

  refresh.addEventListener('click', () => void refreshContract());
  pause.addEventListener('click', () => void submit(() => ({
    name: contract.paused ? 'unpause' : 'pause', details: [[() => t('owner.parameters'), () => t('owner.none')]],
    effect: contract.paused ? () => t('owner.resumeEffect') : () => t('owner.pauseEffect'),
  })));
  limits.addEventListener('submit', event => {
    event.preventDefault();
    void submit(() => {
      const swaps = parseTokenAmount(field(limits, 'swaps').value, 0);
      const notional = parseTokenAmount(field(limits, 'notional').value, USDT_DECIMALS);
      return {
        name: 'setDailyLimits', args: [swaps, notional],
        details: [[() => t('owner.dailySwapLimit'), String(swaps)], [() => t('owner.dailyNotionalLimit'), `${formatTokenAmount(notional, USDT_DECIMALS)} USDT`]],
        effect: () => t('owner.dailyLimitsEffect'),
      };
    });
  });
  poolSelect.addEventListener('change', showPool);
  pools.addEventListener('submit', event => {
    event.preventDefault();
    const action = event.submitter?.name;
    void submit(() => {
      const pool = selectedPool();
      const details = [[() => t('owner.pool'), `${pool.symbol} · ${pool.address}`]];
      if (action === 'disable') {
        return { name: 'disablePool', args: [pool.address], details, effect: () => t('owner.disablePoolEffect') };
      }
      const decimals = poolDecimals(pool);
      const assetCap = parseTokenAmount(field(pools, 'assetCap').value, decimals);
      const usdtCap = parseTokenAmount(field(pools, 'usdtCap').value, USDT_DECIMALS);
      const enabled = action === 'enable' || pool.enabled;
      const { oracle, maxOracleAge, maxOracleDevBps, twapWindow, maxTwapDevTicks } = usableAddress(pool.asset) ? pool : DEFAULT_GUARDS;
      details.push(
        [() => t('owner.poolStatus'), enabled ? () => t('owner.enable') : () => t('owner.disable')],
        [() => t('owner.sellCap'), `${formatTokenAmount(assetCap, decimals)} ${pool.symbol}`],
        [() => t('owner.buyCap'), `${formatTokenAmount(usdtCap, USDT_DECIMALS)} USDT`],
        [() => t('owner.oracle'), oracle === ZERO_ADDRESS ? () => t('owner.oracleOff') : oracle],
        [() => t('owner.maxOracleAge'), () => t('owner.seconds', { value: maxOracleAge })],
        [() => t('owner.maxOracleDeviation'), `${maxOracleDevBps} bps`],
        [() => t('owner.twapWindow'), () => t('owner.seconds', { value: twapWindow })],
        [() => t('owner.maxTwapDeviation'), `${maxTwapDevTicks} ticks`],
      );
      return {
        name: 'setPool', args: [pool.address, enabled, assetCap, usdtCap, oracle, maxOracleAge, maxOracleDevBps, twapWindow, maxTwapDevTicks],
        details, effect: action === 'enable' ? () => t('owner.enablePoolEffect') : () => t('owner.poolLimitsEffect'),
      };
    });
  });
  depositToken.addEventListener('change', () => void readWalletBalance());
  deposit.addEventListener('submit', event => {
    event.preventDefault();
    void submit(() => {
      const token = depositChoice();
      if (!token) throw new PanelError(() => t('owner.chooseDepositToken'));
      const amount = parseTokenAmount(depositAmount.value, token.decimals);
      if (amount === 0n) throw new PanelError(() => t('owner.nonzeroDeposit'));
      if (walletBalance?.token === token.address && amount > walletBalance.raw) {
        throw new PanelError(() => t('owner.depositExceedsBalance'));
      }
      return {
        name: 'transfer', to: token.address, data: transferData(contract.address, amount),
        details: [
          [() => t('owner.token'), `${token.symbol} · ${token.address}`],
          [() => t('owner.depositAmount'), `${formatTokenAmount(amount, token.decimals)} ${token.symbol}`],
          [() => t('owner.depositRecipient'), contract.address],
        ],
        effect: () => t('owner.depositEffect'),
      };
    });
  });
  tokenInput.addEventListener('input', clearBalance);
  tokenInput.addEventListener('change', () => { if (tokenInput.value.trim()) void readBalance(); });
  byId('owner-read-balance').addEventListener('click', () => void readBalance());
  withdraw.addEventListener('submit', event => {
    event.preventDefault();
    if (!balance) return;
    void submit(() => {
      const { token, raw, decimals } = balance;
      const amount = parseTokenAmount(amountInput.value, decimals);
      if (amount === 0n || amount > raw) throw new PanelError(() => t('owner.withdrawAmountOutOfRange'));
      const symbol = tokenSymbol(token);
      return {
        name: 'withdraw', args: [token, amount], details: [
          [() => t('owner.token'), token],
          [() => t('owner.withdrawAmount'), `${formatTokenAmount(amount, decimals)}${symbol ? ` ${symbol}` : ''}`],
          [() => t('owner.withdrawRecipient'), account],
        ], effect: () => t('owner.withdrawEffect'),
      };
    });
  });
  onLanguageChange(() => {
    renderConnectText();
    if (contract) {
      renderContractText(contract);
      renderPoolText(selectedPool());
      for (const option of poolSelect.options) {
        const pool = contract.pools.find(entry => entry.address === option.value);
        if (pool) option.text = poolOptionText(pool);
      }
    }
    if (dialog.open) renderOpenReview?.();
  });
  void refreshContract();
}
