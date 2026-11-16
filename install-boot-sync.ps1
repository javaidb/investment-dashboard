# Registers (or removes) the "Investment Dashboard Boot Sync" scheduled task,
# which runs boot-sync.ps1 hidden, 1 minute after you sign in to Windows.
#
#   .\install-boot-sync.ps1              # install / update
#   .\install-boot-sync.ps1 -Uninstall   # remove
#
# The task runs as you, only while you're signed in, so it needs no admin rights
# and no stored password.

param([switch]$Uninstall)

$taskName = 'Investment Dashboard Boot Sync'

if ($Uninstall) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Removed scheduled task '$taskName'" -ForegroundColor Yellow
    exit 0
}

$script = Join-Path $PSScriptRoot 'boot-sync.ps1'
$user = "$env:USERDOMAIN\$env:USERNAME"

# conhost --headless keeps the console window from flashing up at logon
$action = New-ScheduledTaskAction `
    -Execute 'conhost.exe' `
    -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$script`"" `
    -WorkingDirectory $PSScriptRoot

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = 'PT1M'

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
    -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal -Force `
    -Description 'Refreshes Investment Dashboard data (Questrade sync + prices) at logon without launching the dashboard.' | Out-Null

Write-Host "Installed scheduled task '$taskName' (runs 1 min after logon)" -ForegroundColor Green
Write-Host "Log: $(Join-Path $PSScriptRoot 'logs\boot-sync.log')"
Write-Host "Run it now with: Start-ScheduledTask -TaskName '$taskName'"
