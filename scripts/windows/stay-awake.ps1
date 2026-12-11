# Run at 11:50 by the scheduled task "KOL Agent wake", which wakes the
# computer. Windows goes back to sleep minutes after such a wake-up, so this
# keeps it awake until the day's runs and emails are done (at most 4 hours).
# The screen may still turn off. A closed lid or an empty battery still wins.
& (Join-Path $PSScriptRoot 'keep-running.ps1')
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Add-Type -Namespace KolAgent -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
$hold = [uint32]2147483649   # ES_CONTINUOUS | ES_SYSTEM_REQUIRED
$release = [uint32]2147483648 # ES_CONTINUOUS
$start = Get-Date
$log = Join-Path $root 'data\keep-running.log'
Add-Content -Path $log -Encoding utf8 -Value "$($start.ToString('yyyy-MM-dd HH:mm:ss')) awake for today's runs and emails"
try {
  do {
    [void][KolAgent.Power]::SetThreadExecutionState($hold)
    Start-Sleep -Seconds 120
    $left = & node (Join-Path $root 'scripts\left-today.js') 2>$null
    $minutes = ((Get-Date) - $start).TotalMinutes
    # The scheduled runs begin at 04:00 UTC (12:00 in China), 10 minutes after the wake-up.
  } while ($minutes -lt 240 -and ($minutes -lt 40 -or "$left" -ne '0'))
} finally {
  [void][KolAgent.Power]::SetThreadExecutionState($release)
  Add-Content -Path $log -Encoding utf8 -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') no longer holding the computer awake (left today: $left)"
}
