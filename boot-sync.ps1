# Headless data refresh for the Investment Dashboard (no UI, no server).
# Runs server/scripts/boot-sync.js: Questrade sync, current prices, historical
# prices + P&L, and the Market sector price top-up.
#
# Launched at logon by the scheduled task from install-boot-sync.ps1, or by hand:
#   .\boot-sync.ps1            # standard run
#   .\boot-sync.ps1 --full     # also backfill screener/watchlist history
# Output is appended to logs\boot-sync.log (last ~2000 lines kept).

$root = $PSScriptRoot
$logDir = Join-Path $root 'logs'
$logFile = Join-Path $logDir 'boot-sync.log'

New-Item -ItemType Directory -Force $logDir | Out-Null

# Keep the log bounded
if (Test-Path $logFile) {
    $lines = Get-Content $logFile -Encoding utf8
    if ($lines.Count -gt 2000) {
        $lines | Select-Object -Last 1500 | Set-Content $logFile -Encoding utf8
    }
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }

"`n===== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') =====" | Add-Content $logFile -Encoding utf8

# Redirect inside cmd, not PowerShell: Windows PowerShell 5.1 turns native
# stderr into error records (a console.warn would abort the run) and re-decodes
# node's UTF-8 output through the OEM codepage. cmd passes the bytes straight through.
$nodeArgs = ($args | ForEach-Object { "`"$_`"" }) -join ' '
Push-Location (Join-Path $root 'server')
try {
    cmd.exe /d /c "`"$node`" scripts\boot-sync.js $nodeArgs >> `"$logFile`" 2>&1"
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}

"exit code $code" | Add-Content $logFile -Encoding utf8
exit $code
