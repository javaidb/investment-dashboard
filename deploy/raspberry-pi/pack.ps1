<#
.SYNOPSIS
  Packs the whole dashboard - code, built client, and all private/gitignored
  state - into one tarball for a Raspberry Pi 5.

.DESCRIPTION
  A git clone would lose everything .gitignore keeps out: server/.env, the
  caches (portfolios, P&L, per-symbol history), Questrade tokens, settings,
  uploaded CSVs, icons, personal TFSA/RRSP data. This script takes every
  tracked file, every untracked file, AND every ignored file, minus a short
  deny-list of things the Pi rebuilds itself (node_modules, logs, pycache).

  Output: deploy\raspberry-pi\dist\investment-dashboard-pi-<stamp>.tar.gz
  Inside: the repo tree + MANIFEST.sha256 (verified by install.sh on the Pi).

  The tarball contains API keys, broker tokens and your trades. It is
  gitignored; move it by scp/USB, never through a public share.

.PARAMETER SkipBuild
  Do not run `npm run build` for the client (reuse client\build, or let the
  Pi build it with install.sh --rebuild-client).

.PARAMETER IncludeLegacyBackup
  Also ship server\data\cache\historical-cache.json.migrated-backup (~130 MB).
  Not needed: the per-symbol historical\ folder replaced it.

.EXAMPLE
  .\deploy\raspberry-pi\pack.ps1
#>
param(
  [switch]$SkipBuild,
  [switch]$IncludeLegacyBackup
)

# Native tools (npm, git, tar) write warnings to stderr; PS 5.1 would treat
# those as fatal under 'Stop'. Exit codes are checked explicitly instead, and
# cmdlets that must not fail carry -ErrorAction Stop.
$ErrorActionPreference = 'Continue'
$PiDir   = $PSScriptRoot
$Root    = (Resolve-Path (Join-Path $PiDir '..\..')).Path
$DistDir = Join-Path $PiDir 'dist'
$Stamp   = Get-Date -Format 'yyyyMMdd-HHmm'
$Stage   = Join-Path $DistDir "stage-$Stamp"
$Tarball = Join-Path $DistDir "investment-dashboard-pi-$Stamp.tar.gz"

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

Push-Location $Root
try {
  # ---------------------------------------------------------------- checks
  Step 'Pre-flight (Linux compatibility + private state)'
  node (Join-Path $PiDir 'preflight.js')
  if ($LASTEXITCODE -ne 0) { throw 'Pre-flight failed - fix the errors above first.' }

  $listening = Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue
  if ($listening) {
    Write-Host '  WARN  The dashboard server is running. Caches are flushed on a timer;' -ForegroundColor Yellow
    Write-Host '        stop it (.\stop.ps1) for a fully consistent snapshot.' -ForegroundColor Yellow
  }

  # ------------------------------------------------------------- client build
  if (-not $SkipBuild) {
    Step 'Building client (production bundle)'
    Push-Location (Join-Path $Root 'client')
    try {
      if (-not (Test-Path 'node_modules')) { npm ci; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' } }
      $env:GENERATE_SOURCEMAP = 'false'
      npm run build 2>&1 | ForEach-Object { "$_" }
      if ($LASTEXITCODE -ne 0) { throw 'Client build failed' }
    } finally {
      Remove-Item Env:GENERATE_SOURCEMAP -ErrorAction SilentlyContinue
      Pop-Location
    }
  }

  # ------------------------------------------------------------ file list
  Step 'Collecting files (tracked + untracked + gitignored state)'
  $tracked = git ls-files --cached --others --exclude-standard
  $ignored = git ls-files --others --ignored --exclude-standard
  $files = @($tracked) + @($ignored) | Sort-Object -Unique

  # Things the Pi rebuilds or must not receive
  $deny = @(
    '^node_modules/', '/node_modules/',
    '^logs/', '__pycache__/', '\.pyc$', '^research/\.venv/', '^research/venv/',
    '^\.claude/settings\.local\.json$',
    '^deploy/raspberry-pi/dist/',
    '^client/build/',                       # re-added below from the fresh build
    '\.log$', '(^|/)Thumbs\.db$', '(^|/)\.DS_Store$'
  )
  if (-not $IncludeLegacyBackup) { $deny += 'historical-cache\.json\.migrated-backup$' }
  $denyRe = ($deny -join '|')

  $files = $files | Where-Object { $_ -and ($_ -notmatch $denyRe) -and (Test-Path -LiteralPath $_ -PathType Leaf) }

  if (Test-Path 'client\build\index.html') {
    $build = Get-ChildItem 'client\build' -Recurse -File |
      ForEach-Object { $_.FullName.Substring($Root.Length + 1).Replace('\', '/') }
    $files = @($files) + @($build)
  } else {
    Write-Host '  WARN  No client\build - the Pi will build it (slower).' -ForegroundColor Yellow
  }

  # ------------------------------------------------------------- stage copy
  Step "Staging $($files.Count) files"
  New-Item -ItemType Directory -Force -Path $Stage -ErrorAction Stop | Out-Null
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $manifest = New-Object System.Text.StringBuilder
  foreach ($f in $files) {
    $src = Join-Path $Root $f
    $dst = Join-Path $Stage $f
    New-Item -ItemType Directory -Force -Path (Split-Path $dst) -ErrorAction Stop | Out-Null
    if ($f -match '\.sh$' -or $f -match '^deploy/raspberry-pi/pi/') {
      # Shell scripts, units and nginx config must have LF endings on Linux
      $text = [IO.File]::ReadAllText($src) -replace "`r`n", "`n"
      [IO.File]::WriteAllText($dst, $text, $utf8)
    } else {
      Copy-Item -LiteralPath $src -Destination $dst -ErrorAction Stop
    }
    $hash = (Get-FileHash -LiteralPath $dst -Algorithm SHA256 -ErrorAction Stop).Hash.ToLower()
    [void]$manifest.Append("$hash  $f`n")
  }
  [IO.File]::WriteAllText((Join-Path $Stage 'MANIFEST.sha256'), $manifest.ToString(), $utf8)

  # Component summary, so a missing area is obvious at a glance
  $summary = $files | Group-Object {
      $parts = $_ -split '/'
      if ($parts.Count -ge 3) { $parts[0..1] -join '/' }
      elseif ($parts.Count -eq 2) { $parts[0] + '/' }
      else { '(top-level files)' }
    } |
    Sort-Object Name | ForEach-Object { '{0,6}  {1}' -f $_.Count, $_.Name }
  [IO.File]::WriteAllText((Join-Path $Stage 'MANIFEST-SUMMARY.txt'),
    ("Packed $Stamp from $(git rev-parse --short HEAD) on $(git branch --show-current)`n" +
     "Uncommitted changes included: $((git status --porcelain | Measure-Object).Count) path(s)`n`n" +
     ($summary -join "`n") + "`n"), $utf8)

  # ---------------------------------------------------------------- tarball
  Step 'Creating tarball'
  & tar.exe -czf $Tarball -C $Stage .
  if ($LASTEXITCODE -ne 0) { throw 'tar failed' }
  Remove-Item -Recurse -Force $Stage

  $sizeMb = [math]::Round((Get-Item $Tarball).Length / 1MB, 1)
  Step "Done: $Tarball ($sizeMb MB, $($files.Count) files)"
  Write-Host @"

Next (replace user@dashboard.local with your Pi):
  scp "$Tarball" user@dashboard.local:~/
  ssh user@dashboard.local
  mkdir -p ~/dash-bundle && tar -xzf ~/$(Split-Path $Tarball -Leaf) -C ~/dash-bundle
  sudo bash ~/dash-bundle/deploy/raspberry-pi/pi/install.sh --firewall
  (upgrades later: add --code-only to keep the Pi's data)

IMPORTANT: Questrade refresh tokens are single-use. Once the Pi syncs, stop
syncing from this PC (.\install-boot-sync.ps1 -Uninstall, and don't press
Sync Now here) or the two machines will invalidate each other's token.
"@ -ForegroundColor Green
} finally {
  Pop-Location
}
