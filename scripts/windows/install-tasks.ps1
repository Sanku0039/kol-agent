# Adds two scheduled tasks for the current Windows user (no admin rights):
#   KOL Agent keep running   every 5 minutes: start the server if it is not running
#   KOL Agent wake           daily 11:50: wake the computer and keep it awake while sending
# and allows wake timers while plugged in (powercfg), without which 11:50 does nothing.
#
#   powershell -ExecutionPolicy Bypass -File scripts\windows\install-tasks.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\windows\install-tasks.ps1 -Remove
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$keep = 'KOL Agent keep running'
$wake = 'KOL Agent wake'
if ($Remove) {
  $keep, $wake | ForEach-Object { Unregister-ScheduledTask -TaskName $_ -Confirm:$false -ErrorAction SilentlyContinue }
  powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP RTCWAKE 0
  powercfg /setactive SCHEME_CURRENT
  'Removed both tasks; wake timers are off again.'
  exit 0
}
$vbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
$me = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
function New-Run($script) { New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbs`" $script" }

# A repeating trigger instead of "at log on", which needs admin rights: after
# a restart it runs within 5 minutes of the user logging in.
$every5 = New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5)
$set1 = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 3)
Register-ScheduledTask -TaskName $keep -Action (New-Run 'keep-running.ps1') -Trigger $every5 -Settings $set1 -Principal $me -Force | Out-Null

$daily = New-ScheduledTaskTrigger -Daily -At '11:50'
$set2 = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -WakeToRun -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 5)
Register-ScheduledTask -TaskName $wake -Action (New-Run 'stay-awake.ps1') -Trigger $daily -Settings $set2 -Principal $me -Force | Out-Null

powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP RTCWAKE 1
powercfg /setactive SCHEME_CURRENT
Get-ScheduledTask -TaskName $keep, $wake | Select-Object TaskName, State | Format-Table -AutoSize
