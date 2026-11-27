#Requires -Version 5.1
# Rehearse against a NEW local Anvil only. The single upstream URL is read by Anvil.
[CmdletBinding()]
param(
    # Leave the fork and the live dashboard running after a successful rehearsal, for manual owner-panel tests.
    [switch]$KeepRunning,
    [ValidateRange(1024, 65535)][int]$ApiPort = 18787
)

$ErrorActionPreference = 'Stop'
$engine = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$contracts = (Resolve-Path (Join-Path $engine '../contracts')).Path
$bin = Join-Path $env:USERPROFILE '.foundry/bin'
$anvil = (Get-Item -LiteralPath (Join-Path $bin 'anvil.exe')).FullName
$forge = (Get-Item -LiteralPath (Join-Path $bin 'forge.exe')).FullName
$cast = (Get-Item -LiteralPath (Join-Path $bin 'cast.exe')).FullName
$node = (Get-Command node.exe -ErrorAction Stop).Source
$rpc = 'http://127.0.0.1:8545'
$api = "http://127.0.0.1:$ApiPort"
$pool = '0xb92b79ed6b370D5cFee2E14B1D0983C258304C16'
$usdt = '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029'
$operator = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
$owner = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
$work = Join-Path ([IO.Path]::GetTempPath()) ("hsk-anvil-" + [guid]::NewGuid())
$project = Join-Path $work 'contracts'
$stateDir = Join-Path $work 'state'
$runner = $null
$fork = $null
$succeeded = $false

function Require-FreePort([int]$Port) {
    $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
    $probe.ExclusiveAddressUse = $true
    try { $probe.Start() }
    catch { throw "Local port $Port is busy. Stop its listener before starting this rehearsal." }
    finally { $probe.Stop() }
}

function Wait-OwnPort($Child, [int]$Port) {
    $until = [DateTime]::UtcNow.AddMinutes(2)
    do {
        if ($Child.HasExited) { throw "Child process exited before binding port $Port. See $work." }
        $listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
        if ($listener) {
            if ($listener.OwningProcess -ne $Child.Id -or $listener.LocalAddress -ne '127.0.0.1') {
                throw "Unexpected listener on port $Port. No requests sent."
            }
            return
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $until)
    throw "Timed out starting local listener on port $Port."
}

function Invoke-ForkRpc([string]$Method, [array]$Params = @()) {
    if ($fork.HasExited) { throw 'The local Anvil process has exited.' }
    $json = @{ jsonrpc = '2.0'; id = 1; method = $Method; params = $Params } | ConvertTo-Json -Depth 6 -Compress
    $answer = Invoke-RestMethod -Method Post -Uri $rpc -ContentType 'application/json' -Body $json -MaximumRedirection 0 -TimeoutSec 30
    if ($answer.error) { throw "$Method failed on the fork: $($answer.error.message)" }
    return $answer.result
}

function Read-Receipt([string]$Hash) {
    $until = [DateTime]::UtcNow.AddSeconds(60)
    do {
        $receipt = Invoke-ForkRpc 'eth_getTransactionReceipt' @($Hash)
        if ($receipt) {
            if ($receipt.status -ne '0x1') { throw 'Local transaction receipt reported a revert.' }
            return $receipt
        }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $until)
    throw 'Timed out waiting for a local transaction receipt.'
}

function Send-OrderRequest([string]$Path, $Body) {
    if ($runner.HasExited -or $fork.HasExited) { throw 'Local rehearsal processes must be running.' }
    Invoke-RestMethod -Method Post -Uri "$api$Path" -Headers @{ 'X-HSK-Local' = '1' } -ContentType 'application/json' `
        -Body ($Body | ConvertTo-Json -Compress) -MaximumRedirection 0 -TimeoutSec 120
}

function Get-EventAmount([string]$Data, [int]$Word) {
    [bigint]::Parse('0' + $Data.Substring(2 + 64 * $Word, 64), [Globalization.NumberStyles]::HexNumber)
}

Require-FreePort 8545
Require-FreePort $ApiPort
New-Item -ItemType Directory -Path $project | Out-Null
foreach ($item in @('foundry.toml', 'src', 'script')) {
    Copy-Item -LiteralPath (Join-Path $contracts $item) -Destination $project -Recurse
}

# The preload derives Foundry's public fixture inside each child. No signing key crosses
# stdout, a command line, a shell environment assignment, the temp files or the repo .env.
$preload = Join-Path $work 'anvil-account.cjs'
@'
const accounts = require(require.resolve('viem/accounts', { paths: [process.cwd()] }))
const { toHex } = require(require.resolve('viem', { paths: [process.cwd()] }))
const demo = accounts.mnemonicToAccount(Array(11).fill('test').concat('junk').join(' '))
if (demo.address.toLowerCase() !== '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266') {
  throw new Error('Unexpected Anvil fixture account')
}
Object.assign(process.env, {
  OPERATOR_PRIVATE_KEY: toHex(demo.getHdKey().privateKey),
  OWNER_ADDRESS: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  HSK_CHAIN_ID: '177', HSK_RPC_URL: 'http://127.0.0.1:8545', APRO_ORACLE_GUARD: 'false',
})
if (require.main === module) {
  const { spawnSync } = require('node:child_process')
  const [, , forge, project] = process.argv
  const deployment = spawnSync(forge, [
    'script', 'script/Deploy.s.sol:Deploy', '--rpc-url', 'http://127.0.0.1:8545', '--broadcast', '--non-interactive',
  ], { cwd: project, stdio: 'ignore', windowsHide: true })
  process.exitCode = deployment.status ?? 1
}
'@ | Set-Content -Encoding ASCII -LiteralPath $preload

Push-Location -LiteralPath $engine
try {
    Write-Host "Starting a fresh HSK fork. Rehearsal files: $work"
    # --quiet also suppresses Anvil's default startup account/key listing.
    $fork = Start-Process $anvil -ArgumentList '--quiet --host 127.0.0.1 --port 8545 --chain-id 177 --fork-url https://mainnet.hsk.xyz' `
        -WorkingDirectory $work -WindowStyle Hidden -PassThru
    Wait-OwnPort $fork 8545
    $accounts = @(Invoke-ForkRpc 'eth_accounts')
    if ((Invoke-ForkRpc 'eth_chainId') -ne '0xb1' -or (Invoke-ForkRpc 'web3_clientVersion') -notmatch 'anvil' `
        -or $accounts[0] -ne $operator -or $accounts[1] -ne $owner) {
        throw 'Fork identity or default accounts differ from the rehearsal settings.'
    }

    & $node $preload $forge $project
    if ($LASTEXITCODE -ne 0) { throw 'Local Forge deployment failed. Check Foundry, solc 0.8.26 and upstream RPC access.' }
    $deployment = Get-Content -Raw -LiteralPath (Join-Path $project 'broadcast/Deploy.s.sol/177/run-latest.json') | ConvertFrom-Json
    $creates = @($deployment.transactions | Where-Object { $_.contractName -eq 'AgentExecutor' -and $_.transactionType -eq 'CREATE' })
    if ($creates.Count -ne 1 -or $creates[0].contractAddress -notmatch '^0x[0-9a-f]{40}$') { throw 'Missing unique deployed executor.' }
    $executor = $creates[0].contractAddress
    Write-Host "Deployed $executor. Funding it with 100 fork USDT."
    $transfer = & $cast calldata 'transfer(address,uint256)' $executor 100000000
    if ($LASTEXITCODE -ne 0) { throw 'Cannot encode USDT transfer.' }
    $null = Invoke-ForkRpc 'anvil_impersonateAccount' @($pool)
    try {
        $null = Invoke-ForkRpc 'anvil_setBalance' @($pool, '0x8ac7230489e80000')
        $tx = Invoke-ForkRpc 'eth_sendTransaction' @(@{ from = $pool; to = $usdt; gas = '0x30d40'; data = $transfer })
        $null = Read-Receipt $tx
    } finally {
        $null = Invoke-ForkRpc 'anvil_stopImpersonatingAccount' @($pool)
    }
    $balanceCall = & $cast calldata 'balanceOf(address)' $executor
    if ($LASTEXITCODE -ne 0) { throw 'Cannot encode USDT balance read.' }
    $balance = Invoke-ForkRpc 'eth_call' @(@{ to = $usdt; data = $balanceCall }, 'latest')
    if ((Get-EventAmount $balance 0) -ne 100000000) { throw 'Executor did not receive exactly 100 fork USDT.' }

    $savedChain = $env:HSK_CHAIN_ID
    try {
        $env:HSK_CHAIN_ID = '177'
        & $node scripts/check-executor.ts --rpc $rpc --executor $executor
        if ($LASTEXITCODE -ne 0) { throw 'Read-only executor check failed.' }
    } finally {
        $env:HSK_CHAIN_ID = $savedChain
    }
    $runnerArgs = @('--require', ('"' + $preload + '"'), 'src/runner/run.ts', '--mode', 'live', '--rpc', $rpc,
        '--executor', $executor, '--confirm-mainnet', '--max-notional-usdt', '20', '--state-dir', ('"' + $stateDir + '"'),
        '--interval', '5', '--no-monitor-log', '--port', [string]$ApiPort)
    $runner = Start-Process $node -ArgumentList $runnerArgs -WorkingDirectory $engine -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $work 'runner.log') -RedirectStandardError (Join-Path $work 'runner.err')
    Wait-OwnPort $runner $ApiPort
    $draft = Send-OrderRequest '/api/orders/draft' @{
        kind = 'smart'; asset = 'WETH'; side = 'buy'; amountUsdt = 20; deadlineHours = 0.25
        targetEdgeBps = 0; worstEdgeBps = -1000; forceCompleteAtDeadline = $true
    }
    if ($draft.id -notmatch '^[a-f0-9-]{36}$' -or $draft.amountInRaw -ne '20000000') { throw 'Unexpected draft.' }
    $order = Send-OrderRequest "/api/orders/$($draft.id)/confirm" @{ confirm = $true }
    if ($order.id -ne $draft.id) { throw 'Unexpected confirmed order.' }
    Write-Host "Confirmed rehearsal order $($draft.id). Waiting up to 17 minutes for a qualifying quote and receipt."
    $until = [DateTime]::UtcNow.AddMinutes(17)
    $fill = $null
    do {
        if ($runner.HasExited -or $fork.HasExited) { throw "Rehearsal process exited. See $work." }
        $board = Invoke-RestMethod "$api/api/scoreboard" -MaximumRedirection 0 -TimeoutSec 15
        $fill = $board.fills | Where-Object { $_.orderId -eq $draft.id } | Select-Object -First 1
        if ($fill) { break }
        $order = Invoke-RestMethod "$api/api/orders/$($draft.id)" -MaximumRedirection 0 -TimeoutSec 15
        if ($order.status -in @('expired', 'cancelled')) { break }
        Start-Sleep -Seconds 3
    } while ([DateTime]::UtcNow -lt $until)
    if (!$fill) { throw "No matching fill. Last decision: $($order.lastDecision.reasonCode). Inspect $stateDir and runner.err." }
    if ($fill.simulated -ne $false -or $fill.evidence -ne 'anvil fork' -or $fill.txHash -notmatch '^0x[0-9a-f]{64}$') {
        throw 'Scoreboard row lacks live fork evidence.'
    }
    $receipt = Read-Receipt $fill.txHash
    $signature = & $cast keccak 'Executed(bytes32,address,bool,uint256,uint256,uint256,uint256,bool,int24,bytes32)'
    if ($LASTEXITCODE -ne 0) { throw 'Cannot compute Executed topic.' }
    $orderTopic = & $cast keccak $draft.id
    if ($LASTEXITCODE -ne 0) { throw 'Cannot compute order topic.' }
    $poolTopic = '0x' + $pool.Substring(2).PadLeft(64, '0')
    $events = @($receipt.logs | Where-Object {
        $_.address -eq $executor -and $_.topics.Count -eq 3 -and $_.topics[0] -eq $signature `
            -and $_.topics[1] -eq $orderTopic -and $_.topics[2] -eq $poolTopic
    })
    if ($receipt.from -ne $operator -or $receipt.to -ne $executor -or $events.Count -ne 1 `
        -or $receipt.transactionHash -ne $fill.txHash -or $receipt.blockNumber -ne $fill.block) { throw 'Receipt identity or block mismatch.' }
    $gasUsed = [Convert]::ToUInt64($receipt.gasUsed, 16)
    $gasPrice = [bigint]::Parse('0' + $receipt.effectiveGasPrice.Substring(2), [Globalization.NumberStyles]::HexNumber)
    if ([string]$gasUsed -ne $fill.gasUsed -or [string]([bigint]$gasUsed * $gasPrice) -ne $fill.feeWei) {
        throw 'Receipt gas usage or fee differs from the scoreboard.'
    }
    $data = $events[0].data
    if ((Get-EventAmount $data 0) -ne 0 -or (Get-EventAmount $data 1) -ne 20000000 `
        -or (Get-EventAmount $data 2) -ne [bigint]::Parse($fill.amountOutRaw) -or ('0x' + $data.Substring(450, 64)) -ne $fill.reasonHash) {
        throw 'Executed event and scoreboard amounts, side or decision hash differ.'
    }
    $fill | ConvertTo-Json -Depth 12 | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $work 'scoreboard-fill.json')
    $receipt | ConvertTo-Json -Depth 12 | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $work 'receipt.json')
    Write-Host "Verified fork transaction $($fill.txHash), block $($receipt.blockNumber), WETH output $($fill.amountOutRaw) raw units."
    $succeeded = $true
} catch {
    throw ($_.Exception.Message -replace '(?i)(?:0x)?[0-9a-f]{64,}', '[REDACTED]')
} finally {
    if ($KeepRunning -and $succeeded) {
        Write-Host "Left running: fork $rpc (PID $($fork.Id)) and live dashboard $api/ (PID $($runner.Id)), executor $executor."
        Write-Host "Stop both with: Stop-Process -Id $($fork.Id),$($runner.Id)"
    } else {
        foreach ($child in @($runner, $fork)) {
            if ($null -ne $child -and !$child.HasExited) { $child.Kill(); $child.WaitForExit() }
        }
    }
    Pop-Location
}
