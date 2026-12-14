# Device Agent local MQTT broker helper (mosquitto 2.x)
#
# Why a project-managed broker on port 1884 instead of the installed service on 1883:
#   The mosquitto installer registers a Windows service running as SYSTEM which
#   listens on 127.0.0.1:1883. Stopping it requires UAC/admin. This project does
#   not depend on that service; a dedicated port keeps runs reproducible without
#   elevated rights.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\mqtt-broker.ps1 start
#   powershell -ExecutionPolicy Bypass -File scripts\mqtt-broker.ps1 stop
#   powershell -ExecutionPolicy Bypass -File scripts\mqtt-broker.ps1 status
#
# IMPORTANT: keep this file ASCII-only.
#   Windows PowerShell 5.1 parses .ps1 as ANSI unless the file has a UTF-8 BOM,
#   so any non-ASCII literal (including Chinese comments) can break the parser.

param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'status', 'restart')]
  [string]$Action = 'status',

  [string]$MosquittoDir = $(if ($env:MOSQUITTO_DIR) { $env:MOSQUITTO_DIR } else { '' }),
  [int]$Port = 1884
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $MosquittoDir) {
  $MosquittoDir = Join-Path $root '.device_agent\mosquitto-portable'
  if (-not (Test-Path -LiteralPath (Join-Path $MosquittoDir 'mosquitto.exe'))) {
    $MosquittoDir = 'D:\dsh\bianyuan\mosquitto'
  }
}
$exe = Join-Path $MosquittoDir 'mosquitto.exe'
$conf = Join-Path $root 'config\mosquitto.conf'
$stateDir = Join-Path $root '.device_agent'
$pidFile = Join-Path $stateDir 'mosquitto.pid'
$logDir = Join-Path $stateDir 'logs'
$logFile = Join-Path $logDir 'mosquitto.log'

function Get-BrokerProcess {
  if (-not (Test-Path -LiteralPath $pidFile)) { return $null }
  $savedId = (Get-Content -LiteralPath $pidFile -Raw).Trim()
  if (-not $savedId) { return $null }
  $process = Get-Process -Id ([int]$savedId) -ErrorAction SilentlyContinue
  if ($process -and $process.Path -eq $exe) { return $process }
  return $null
}

function Test-PortBusy {
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  return [bool]$conn
}

function Start-Broker {
  if (-not (Test-Path -LiteralPath $exe)) {
    throw "mosquitto.exe not found: $exe (install mosquitto 2.x first)"
  }
  if (-not (Test-Path -LiteralPath $conf)) {
    throw "config not found: $conf"
  }
  if (Test-PortBusy) {
    $owner = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
      Select-Object -First 1 -ExpandProperty OwningProcess
    Write-Output "port $Port already in use (pid=$owner)"
    return
  }
  New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null

  $proc = Start-Process -FilePath $exe -ArgumentList '-c', 'config\mosquitto.conf', '-v' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $logFile -RedirectStandardError "$logFile.err" -PassThru
  $procId = $proc.Id
  Set-Content -LiteralPath $pidFile -Value $procId -Encoding ascii
  Start-Sleep -Milliseconds 1500
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if ($null -eq $proc) {
    throw "broker failed to start; see $logFile.err"
    return
  }
  Write-Output "mosquitto started: pid=$procId port=$Port"
}

function Stop-Broker {
  $proc = Get-BrokerProcess
  if ($null -eq $proc) {
    Write-Output 'no project-managed broker running'
    if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force }
    return
  }
  $proc.Kill()
  $proc.WaitForExit(3000) | Out-Null
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Write-Output "mosquitto stopped: pid=$($proc.Id)"
}

function Show-Status {
  $proc = Get-BrokerProcess
  $listen = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue

  if ($null -ne $proc) {
    Write-Output "project broker: running pid=$($proc.Id)"
  } elseif ($listen) {
    # pid file missing but the port is bound: someone else (or a previous run
    # whose pid file was deleted) owns it. Saying "stopped" here would be a lie.
    $owner = ($listen | Select-Object -First 1).OwningProcess
    Write-Output "project broker: port $Port held by pid=$owner (not managed by this script)"
  } else {
    Write-Output 'project broker: stopped'
  }

  if ($listen) {
    $listen | ForEach-Object { Write-Output ("  listening " + $_.LocalAddress + ":" + $_.LocalPort) }
  } else {
    Write-Output "  port $Port has no listener"
  }
}

switch ($Action) {
  'start'   { Start-Broker }
  'stop'    { Stop-Broker }
  'restart' { Stop-Broker; Start-Sleep -Milliseconds 500; Start-Broker }
  'status'  { Show-Status }
}
