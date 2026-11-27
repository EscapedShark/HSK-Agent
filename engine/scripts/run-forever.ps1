#Requires -Version 5.1
# Keeps the engine running for days, for example from launch until judging.
# - Restarts the engine after a crash, waiting 30 seconds first, at most -MaxRestartsPerHour times an hour.
# - A failure within two minutes of starting is not retried, because it needs a person: a bad .env, the
#   wrong network, or an unsettled live transaction the engine refuses to start with.
# - Asks Windows not to sleep while this window is open. That request is not a settings change and
#   ends when this PowerShell process exits.
# Ctrl+C stops the engine and this script.
#
# Examples:
#   .\scripts\run-forever.ps1                                                   # shadow mode
#   .\scripts\run-forever.ps1 -Mode live -ConfirmMainnet -MaxNotionalUsdt 300   # mainnet, after the first trade checked out
[CmdletBinding()]
param(
    [ValidateSet('shadow', 'live')][string]$Mode = 'shadow',
    [ValidateRange(1024, 65535)][int]$Port = 8787,
    [ValidateRange(5, 3600)][int]$Interval = 10,
    # Live only: the most USDT this engine process may trade before it must be restarted.
    [string]$MaxNotionalUsdt,
    # Live only: the engine refuses mainnet (chain 177) without it.
    [switch]$ConfirmMainnet,
    [ValidateRange(1, 100)][int]$MaxRestartsPerHour = 6
)

$ErrorActionPreference = 'Stop'
$engine = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$node = (Get-Command node.exe -ErrorAction Stop).Source

$runnerArgs = @('src/runner/run.ts', '--mode', $Mode, '--interval', [string]$Interval, '--port', [string]$Port)
if ($Mode -eq 'live') {
    if (-not $MaxNotionalUsdt) { throw 'Live mode needs -MaxNotionalUsdt, for example 20 for the first run.' }
    $runnerArgs += @('--max-notional-usdt', $MaxNotionalUsdt)
    if ($ConfirmMainnet) { $runnerArgs += '--confirm-mainnet' }
}

# ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001).
Add-Type -Namespace HskEngine -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
[void][HskEngine.Power]::SetThreadExecutionState([uint32]2147483649)

$restarts = New-Object 'System.Collections.Generic.List[datetime]'
Push-Location -LiteralPath $engine
try {
    while ($true) {
        $started = Get-Date
        Write-Host "[$($started.ToString('yyyy-MM-dd HH:mm:ss'))] Starting the engine: node $($runnerArgs -join ' ')"
        & $node @runnerArgs
        $code = $LASTEXITCODE
        $ranFor = (Get-Date) - $started
        if ($code -eq 0) {
            Write-Host 'The engine stopped normally.'
            break
        }
        if ($ranFor.TotalSeconds -lt 120) {
            Write-Warning "The engine failed $([int]$ranFor.TotalSeconds) s after starting (exit code $code). Not restarting: read the message above."
            exit $code
        }
        $now = Get-Date
        [void]$restarts.RemoveAll([Predicate[datetime]] { param($at) ($now - $at).TotalMinutes -gt 60 })
        if ($restarts.Count -ge $MaxRestartsPerHour) {
            Write-Warning "The engine crashed $($restarts.Count + 1) times within an hour. Stopping; read the messages above."
            exit $code
        }
        $restarts.Add($now)
        Write-Warning "The engine exited with code $code after $([int]$ranFor.TotalMinutes) min. Restarting in 30 s."
        Start-Sleep -Seconds 30
    }
} finally {
    [void][HskEngine.Power]::SetThreadExecutionState([uint32]2147483648)
    Pop-Location
}
