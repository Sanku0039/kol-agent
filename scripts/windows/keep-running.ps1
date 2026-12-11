# Starts the server if nothing listens on its port. Run every 5 minutes by the
# scheduled task "KOL Agent keep running" (see install-tasks.ps1).
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$data = Join-Path $root 'data'
$port = 8080
$envFile = Join-Path $root '.env'
if (Test-Path $envFile) {
  $line = Get-Content $envFile | Where-Object { $_ -match '^\s*PORT\s*=\s*(\d+)' } | Select-Object -First 1
  if ($line -match '(\d+)') { $port = [int]$Matches[1] }
}

function Test-Port {
  $c = New-Object Net.Sockets.TcpClient
  try { return $c.ConnectAsync('127.0.0.1', $port).Wait(3000) -and $c.Connected } catch { return $false } finally { $c.Close() }
}
if (Test-Port) { exit 0 }
Start-Sleep -Seconds 5
if (Test-Port) { exit 0 }

# The Windows proxy, as the browser uses it: Node does not read that setting.
$inet = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
if ($inet.ProxyEnable -eq 1 -and $inet.ProxyServer -and $inet.ProxyServer -notmatch '=') {
  $proxy = $inet.ProxyServer
  if ($proxy -notmatch '^\w+://') { $proxy = "http://$proxy" }
  $env:HTTP_PROXY = $proxy
  $env:HTTPS_PROXY = $proxy
  $env:NO_PROXY = 'localhost,127.0.0.1,::1'
  $env:NODE_USE_ENV_PROXY = '1'
}
# Small heap: the computer runs short of memory, which is what ended the server before.
$env:NODE_OPTIONS = '--max-old-space-size=400 --max-semi-space-size=8'
$env:UV_THREADPOOL_SIZE = '2'

New-Item -ItemType Directory -Force $data | Out-Null
$out = Join-Path $data 'server.log'
$err = Join-Path $data 'server.err.log'
foreach ($f in $out, $err) { if (Test-Path $f) { Move-Item $f ($f -replace '\.log$', '.previous.log') -Force -ErrorAction SilentlyContinue } }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$p = Start-Process -FilePath $node -ArgumentList 'server/index.js' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
Start-Sleep -Seconds 8
$state = if ($p.HasExited) { "ended again, code $($p.ExitCode)" } else { "started, pid $($p.Id)" }
Add-Content -Path (Join-Path $data 'keep-running.log') -Encoding utf8 -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') server was not running: $state"
