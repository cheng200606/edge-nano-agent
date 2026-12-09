#Requires -Version 5.1
<#
  start-demo.ps1  —— 一键起「多场景用电安全与限电自治」演示环境

  它把以前要手敲的 6 步串起来：
    1) 清理 3107 / 3200 上的残留实例（不动 1884 broker）
    2) 确认 1884 MQTT broker 在监听，不在就调 scripts/mqtt-broker.ps1 start
    3) 写入模型环境变量（provider / baseUrl / apiKey / model / temperature）
    4) 新开一个窗口跑 bun run demo:power，并把输出 tee 到 .device_agent\logs\demo-power.log
    5) 从日志里抓出启动横幅的随机口令，自动登录控制台
    6) 自检：模型是否真的从 mock 切走、功耗/知识库/策略是否就绪；再跑一次「用 AI 起草」验证链路
    7) 打开 http://127.0.0.1:3107/login（可 -NoBrowser 关掉）

  用法：
    .\start-demo.ps1                              # 默认 DeepSeek，Key 从 .device_agent\demo-secrets.ps1 读
    .\start-demo.ps1 -Provider qwen               # 换通义
    .\start-demo.ps1 -ApiKey sk-xxx -Model deepseek-chat
    .\start-demo.ps1 -Provider mock               # 不用模型，只验保护动作（AI 起草会 422）
    .\start-demo.ps1 -Port 3108                   # 3107 被占时换端口
    .\start-demo.ps1 -NoAiProbe -NoBrowser         # 跳过起草验证 / 不弹浏览器
    .\start-demo.ps1 -Stop                        # 只收尾：结束 3107、3200

  注意：脚本本身不改仓库任何代码；Key 只进进程环境变量，不写 config.json、不进日志。
#>
[CmdletBinding()]
param(
  [ValidateSet('deepseek', 'qwen', 'volcengine', 'mock')]
  [string]$Provider = 'deepseek',

  [string]$ApiKey = '',
  [string]$Model = '',
  [string]$BaseUrl = '',

  [int]$Port = 3107,

  [switch]$NoBrowser,
  [switch]$NoAiProbe,
  [switch]$Stop,
  [switch]$Child
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $repo '.device_agent\logs'
$log = Join-Path $logDir 'demo-power.log'
$secrets = Join-Path $repo '.device_agent\demo-secrets.ps1'
$apiBase = "http://127.0.0.1:$Port"
$dev = 'dorm-301'

# Windows 的进程环境块里可能同时存在 HTTPS_PROXY 与 https_proxy（大小写两份）。
# PowerShell 5.1 的 Start-Process 用大小写不敏感字典装环境变量，遇到这种重复会直接抛
# 「已添加项。字典中的关键字…」，导致新窗口根本起不来。这里先合并成一份。
function Normalize-EnvCase {
  $keys = [Environment]::GetEnvironmentVariables('Process').Keys
  foreach ($canonical in @('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY')) {
    $variants = @($keys | Where-Object { $_ -ieq $canonical })
    if ($variants.Count -gt 1) {
      $value = [Environment]::GetEnvironmentVariable($canonical)
      foreach ($v in $variants) { [Environment]::SetEnvironmentVariable($v, $null) }
      if ($value) { [Environment]::SetEnvironmentVariable($canonical, $value) }
      Info ("已合并大小写重复的环境变量 " + $canonical)
    }
  }
}

function Step([string]$text) { Write-Host ("`n== " + $text) -ForegroundColor Cyan }
function OK([string]$text) { Write-Host ("  [v] " + $text) -ForegroundColor Green }
function Info([string]$text) { Write-Host ("  -   " + $text) -ForegroundColor DarkGray }
function Warn([string]$text) { Write-Host ("  [!] " + $text) -ForegroundColor Yellow }
function Fail([string]$text) { Write-Host ("  [X] " + $text) -ForegroundColor Red; exit 1 }

# Windows PowerShell 5.1 的 Tee-Object 没有 -Encoding，默认写 UTF-16LE；
# 这里按 BOM 自适应解码，并允许演示进程同时写这个文件。
function Read-Log {
  if (-not (Test-Path -LiteralPath $log)) { return '' }
  try {
    $fs = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
    $reader = New-Object IO.StreamReader($fs, $true)
    $text = $reader.ReadToEnd()
    $reader.Close()
    $fs.Close()
    return $text
  } catch {
    return ''
  }
}

function Mask([string]$k) {
  if (-not $k) { return '<none>' }
  if ($k.Length -le 10) { return '****' }
  return $k.Substring(0, 6) + '...' + $k.Substring($k.Length - 4)
}

function Get-ListenerPid([int]$p) {
  $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  if ($c) { return ($c | Select-Object -First 1).OwningProcess }
  return $null
}

function Stop-Listener([int[]]$ports) {
  foreach ($p in $ports) {
    $owner = Get-ListenerPid $p
    if ($null -eq $owner) { Info ("端口 $p 空闲"); continue }
    try {
      Stop-Process -Id $owner -Force -ErrorAction Stop
      Info ("已结束占用 $p 的进程 $owner")
    } catch {
      Warn ("结束进程 $owner 失败：" + $_.Exception.Message)
    }
  }
}

# ------------------------------------------------------------------ 子模式：只跑演示本体
if ($Child) {
  Set-Location $repo
  # 两个坑，缺一不可：
  #   1) bun 会往 stderr 打「$ bun scripts/…」，demo 自己也往 stderr 报错；
  #      PS 5.1 在脚本作用域 + $ErrorActionPreference='Stop' 下遇到原生命令的 stderr
  #      会抛 NativeCommandError 并**终止整个脚本**（表现就是窗口里只剩一行红字和一个提示符）。
  #   2) 只把 stdout 接进 Tee，stdin 保持 TTY —— demo:power 靠 process.stdin.isTTY 才读 quit。
  $ErrorActionPreference = 'Continue'
  & bun run demo:power 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $log
  Write-Host ''
  Write-Host ('演示进程已退出。日志：' + $log) -ForegroundColor Yellow
  return
}

# ------------------------------------------------------------------ 收尾模式
if ($Stop) {
  Step "收尾：结束 $Port 与 3200"
  Stop-Listener @($Port, 3200)
  Info '1884 broker 保持运行；要停就 bun run mqtt:start stop（或 scripts\mqtt-broker.ps1 stop）'
  return
}

# ------------------------------------------------------------------ 0. 预检
Step '0. 预检'
Normalize-EnvCase
$bun = Get-Command bun -ErrorAction SilentlyContinue
if (-not $bun) { Fail 'PATH 里找不到 bun，先装 Bun 1.4+ 并重开窗口' }
OK ("bun " + (& bun --version))
if (-not (Test-Path (Join-Path $repo 'package.json'))) { Fail "脚本必须放在 device-agent 根目录：$repo" }
OK ("repo = " + $repo)

$presets = @{
  deepseek   = @{ provider = 'openai'; baseUrl = 'https://api.deepseek.com/v1'; model = 'deepseek-chat' }
  qwen       = @{ provider = 'openai'; baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1'; model = 'qwen-plus' }
  volcengine = @{ provider = 'volcengine'; baseUrl = 'https://ark.cn-beijing.volces.com/api/v3'; model = 'doubao-seed-1-6-250615' }
  mock       = @{ provider = 'mock'; baseUrl = ''; model = '' }
}
$p = $presets[$Provider]

if (-not $Model) { $Model = $p.model }
if (-not $BaseUrl) { $BaseUrl = $p.baseUrl }
if (-not $ApiKey -and $env:DEVICE_AGENT_MODEL_API_KEY) { $ApiKey = $env:DEVICE_AGENT_MODEL_API_KEY }
if (-not $ApiKey -and (Test-Path $secrets)) {
  . $secrets
  if ($env:DEVICE_AGENT_MODEL_API_KEY) { $ApiKey = $env:DEVICE_AGENT_MODEL_API_KEY; Info '从 .device_agent\demo-secrets.ps1 读取 Key' }
}
if ($Provider -ne 'mock' -and -not $ApiKey) {
  Warn '没找到 API Key（-ApiKey / DEVICE_AGENT_MODEL_API_KEY / demo-secrets.ps1 都没有）'
  $sec = Read-Host '  粘贴 API Key 后回车'
  if ($sec) {
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    $ApiKey = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  }
}
if ($Provider -ne 'mock' -and -not $ApiKey) { Fail '没有 Key，改 -Provider mock 或先补 Key' }

# ------------------------------------------------------------------ 1. 端口
Step ("1. 端口 " + $Port + " / 3200")
Stop-Listener @($Port, 3200)

# ------------------------------------------------------------------ 2. broker
Step '2. MQTT broker（1884）'
if (Get-ListenerPid 1884) {
  OK '1884 已在监听'
} else {
  $dirs = @()
  if ($env:MOSQUITTO_DIR) { $dirs += $env:MOSQUITTO_DIR }
  $dirs += (Join-Path $repo '.device_agent\mosquitto-portable')
  $dirs += 'E:\Agent two\边缘计算大作业\device-agent\.device_agent\mosquitto-portable'
  $dirs += 'D:\dsh\bianyuan\mosquitto'
  foreach ($d in $dirs) {
    if (Test-Path (Join-Path $d 'mosquitto.exe')) { $env:MOSQUITTO_DIR = $d; Info ("MOSQUITTO_DIR = " + $d); break }
  }
  Info '调 scripts\mqtt-broker.ps1 start'
  Start-Process -FilePath 'powershell.exe' -WindowStyle Minimized -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    (Join-Path $repo 'scripts\mqtt-broker.ps1'), 'start'
  ) | Out-Null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    if (Get-ListenerPid 1884) { break }
  }
  if (Get-ListenerPid 1884) { OK 'broker 已起来' }
  else { Warn '1884 仍无监听；设 $env:MOSQUITTO_DIR 指向含 mosquitto.exe 的目录后重跑' }
}

# ------------------------------------------------------------------ 3. 模型环境变量
Step ("3. 模型配置 → " + $Provider)
$env:DEVICE_AGENT_MODEL_PROVIDER = $p.provider
if ($BaseUrl) { $env:DEVICE_AGENT_MODEL_BASE_URL = $BaseUrl }
else { [Environment]::SetEnvironmentVariable('DEVICE_AGENT_MODEL_BASE_URL', $null) }
if ($Model) { $env:DEVICE_AGENT_MODEL_ID = $Model }
else { [Environment]::SetEnvironmentVariable('DEVICE_AGENT_MODEL_ID', $null) }
if ($ApiKey) { $env:DEVICE_AGENT_MODEL_API_KEY = $ApiKey }
if (-not $env:DEVICE_AGENT_MODEL_TEMPERATURE) { $env:DEVICE_AGENT_MODEL_TEMPERATURE = '0.2' }
if (-not $env:DEVICE_AGENT_MODEL_MAX_TOKENS) { $env:DEVICE_AGENT_MODEL_MAX_TOKENS = '2048' }
# 残留口令会让 console 鉴权用错值（曾导致 401 与 bun test 失败）
if ($env:DEVICE_AGENT_CONSOLE_PASSWORD) {
  [Environment]::SetEnvironmentVariable('DEVICE_AGENT_CONSOLE_PASSWORD', $null)
  Info '已清除残留的 DEVICE_AGENT_CONSOLE_PASSWORD'
}
$env:DORM_HTTP_PORT = [string]$Port

OK ("provider   = " + $env:DEVICE_AGENT_MODEL_PROVIDER)
OK ("baseUrl    = " + $(if ($env:DEVICE_AGENT_MODEL_BASE_URL) { $env:DEVICE_AGENT_MODEL_BASE_URL } else { '<默认>' }))
OK ("model      = " + $(if ($env:DEVICE_AGENT_MODEL_ID) { $env:DEVICE_AGENT_MODEL_ID } else { '<未设置>' }))
OK ("apiKey     = " + (Mask $ApiKey))
OK ("temperature= " + $env:DEVICE_AGENT_MODEL_TEMPERATURE + "  maxTokens=" + $env:DEVICE_AGENT_MODEL_MAX_TOKENS)

# ------------------------------------------------------------------ 4. 起演示
Step '4. 启动 demo:power（新窗口，保持可见）'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
# 清空旧日志，避免把上一轮的口令当成这一轮的
if (Test-Path -LiteralPath $log) { [IO.File]::WriteAllText($log, '') }
$self = $MyInvocation.MyCommand.Path
Start-Process -FilePath 'powershell.exe' -ArgumentList @(
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', ('"' + $self + '"'), '-Child'
) | Out-Null
Info '演示窗口已弹出；口令会写进 .device_agent\logs\demo-power.log'

# ------------------------------------------------------------------ 5. 等横幅 + 抓口令
Step '5. 等待启动横幅'
$password = ''
$loginUrl = ''
Write-Host '  -   等横幅（最多 45 秒）' -ForegroundColor DarkGray
for ($i = 0; $i -lt 90; $i++) {
  Start-Sleep -Milliseconds 500
  $text = Read-Log
  if ($text) {
    if (-not $loginUrl -and $text -match 'Console:\s*(\S+)') { $loginUrl = $Matches[1] }
    if (-not $password -and $text -match 'password:\s*(\S+)') { $password = $Matches[1] }
    if ($loginUrl -and $password) { break }
  }
  if ($i % 10 -eq 9) { Write-Host '.' -NoNewline; }
}
Write-Host ''
if ($loginUrl) { OK ("console = " + $loginUrl) }
if ($password) { OK ("password = " + $password + "  （已自动读取）") }

if (-not $password) {
  Warn '没从日志里读到口令（窗口可能还没起完，或口令是手动提供的）'
  $manual = Read-Host '  把口令粘进来（直接回车＝放弃自动登录）'
  if ($manual) { $password = $manual.Trim() }
}
if (-not $password) {
  Warn '跳过登录自检；窗口里的横幅有口令，浏览器打开 ' + $apiBase + '/login'
  if (-not $NoBrowser) { Start-Process ($apiBase + '/login') }
  return
}

# ------------------------------------------------------------------ 6. 登录 + 自检
Step '6. 登录并自检'
$loginBody = @{ username = 'admin'; password = $password } | ConvertTo-Json -Compress
try {
  Invoke-WebRequest -Method Post -Uri ($apiBase + '/api/auth/login') `
    -ContentType 'application/json' `
    -Body ([Text.Encoding]::UTF8.GetBytes($loginBody)) `
    -SessionVariable sess -UseBasicParsing -TimeoutSec 20 | Out-Null
} catch {
  Fail ('登录失败：' + $_.Exception.Message + '（口令可能抄错，或实例还没起完）')
}
$state = Invoke-RestMethod -Uri ($apiBase + '/api/auth/state') -WebSession $sess -TimeoutSec 20
if (-not $state.authenticated) { Fail '登录返回 200 但 /api/auth/state 仍未认证' }
OK '登录成功（admin）'

$cfg = Invoke-RestMethod -Uri ($apiBase + '/api/config') -WebSession $sess -TimeoutSec 20
$cfgProvider = $cfg.config.models.agent.provider
$cfgModel = $cfg.config.models.agent.model
if ($cfgProvider -eq 'mock') {
  Warn ("网关仍是 provider=mock（model=" + $cfgModel + "），AI 起草会返回 422；检查演示窗口是不是老实例")
} else {
  OK ("网关模型生效：provider=" + $cfgProvider + " model=" + $cfgModel)
}

$devState = (Invoke-RestMethod -Uri ($apiBase + '/api/products/dorm-power/devices/' + $dev) -WebSession $sess -TimeoutSec 20).reportedState
OK ("宿舍功率 = " + $devState.totalPowerW + " W；切断=[" + ($devState.inventory.targets -join ',') + "]；降档=[" + (($devState.inventory.downgrades | ForEach-Object { $_.key + ':' + $_.toWatts }) -join ',') + "]")

$kb = Invoke-RestMethod -Uri ($apiBase + '/api/dorm-power/knowledge') -WebSession $sess -TimeoutSec 20
OK ("知识库 version=" + $kb.version + " appliances=" + $kb.appliances.Count + " scenes=" + $kb.scenes.Count + " rules=" + $kb.rules.Count)

$tools = Invoke-RestMethod -Uri ($apiBase + '/api/tool-catalog') -WebSession $sess -TimeoutSec 20
$toolCount = @($tools.tools).Count

$agents = Invoke-RestMethod -Uri ($apiBase + '/api/a2a/agents') -WebSession $sess -TimeoutSec 20
$a2aCount = @($agents.items).Count
OK ("工具 " + $toolCount + " 个；A2A 已登记 " + $a2aCount + " 个" + $(if ($a2aCount -eq 0) { '（登记后应为 ' + ($toolCount + 1) + '）' } else { '' }))

# ------------------------------------------------------------------ 7. AI 起草链路
if ($Provider -ne 'mock' -and -not $NoAiProbe) {
  Step '7. 验证「用 AI 起草 → 回放 → 启用」的第一段'
  $draftBody = @{
    action   = 'draft'
    question = '每天8点到10点优先保障网络设备和照明，优先调整循环扇'
  } | ConvertTo-Json -Compress
  try {
    $draftResp = Invoke-RestMethod -Method Post -Uri ($apiBase + '/api/dorm-power/intelligence?deviceId=' + $dev) `
      -ContentType 'application/json' `
      -Body ([Text.Encoding]::UTF8.GetBytes($draftBody)) `
      -WebSession $sess -TimeoutSec 60
    $d = $draftResp.draft
    $win = '全天'
    if ($d.window) { $win = $d.window.start + '-' + $d.window.end }
    OK ("起草成功 → name=" + $d.name)
    OK ("  保障=[" + ($d.protectedModelIds -join ',') + "] 优先停用=[" + ($d.preferShedModelIds -join ',') + "] 窗口=" + $win)
  } catch {
    $detail = $_.ErrorDetails.Message
    if (-not $detail) { $detail = $_.Exception.Message }
    Warn ('起草失败：' + $detail)
    Warn '若是 401/超时，先验 Key：curl.exe "https://api.deepseek.com/v1/models" -H "Authorization: Bearer <key>"'
  }
} elseif ($Provider -eq 'mock') {
  Info 'provider=mock，跳过 AI 起草（这是设计行为，手动填策略照样能演示）'
} else {
  Info '已按 -NoAiProbe 跳过 AI 起草'
}

# ------------------------------------------------------------------ 8. 交付信息
Step '8. 就绪 —— 现场按这个顺序敲'
Write-Host ''
Write-Host ("  控制台   " + $apiBase + "/login") -ForegroundColor White
Write-Host ("  口令     " + $password) -ForegroundColor White
Write-Host '  主线     bun run socket dorm-301 plug heater      # 1250W → 400W'
Write-Host '  恢复被拒 bun run socket dorm-301 resume 5'
Write-Host '  降档     bun run socket dorm-301 unplug 5 ; bun run socket dorm-301 plug heater'
Write-Host '  识别     bun run socket dorm-301 discover fan-620'
Write-Host '  收尾     在演示窗口输入 quit（别 Ctrl+C），或 .\start-demo.ps1 -Stop'
Write-Host ''
Write-Host ("  日志     " + $log) -ForegroundColor DarkGray

if (-not $NoBrowser) { Start-Process ($apiBase + '/login') }
