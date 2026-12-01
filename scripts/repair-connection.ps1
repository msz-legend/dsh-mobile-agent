<#
.SYNOPSIS
    DSH Mobile Agent 连接修复脚本：把 Cloudflare 隧道切到 http2，验证公网地址，
    并把手机通道刷新到当前局域网地址。默认只检查不修改。

.DESCRIPTION
    背景：本机 Cloudflare WARP 会劫持 QUIC，命名隧道反复掉线（手机侧 Error 1033）；
    同时 PC 重启后 LAN IP 变化，手机保存旧地址（net::ERR_CONNECTION_TIMED_OUT）。

    本脚本做四件事：
      1. 检查 Cloudflared 服务命令；缺 --protocol http2 时补上（可 -Apply 执行）。
      2. 重启服务并验证 https://<publicBase> 返回 200/3xx；失败则自动回滚原命令。
      3. 推导当前 LAN 通道地址；桌面通道 API 可用时向在线手机下发 switch_channel，
         需要宿主登录时改为打印重新配对指引（脚本不读取宿主凭证）。
      4. 报告 Tailscale 备用通道状态与需要做静态 DHCP 绑定的 MAC/IP。

    不做（需要人）/说明：
      - 不自动关闭 WARP；http2 通常已足够，若仍失败请手动 warp-cli disconnect 后复跑。
      - 不自动登录 Tailscale（浏览器交互）；只提示 tailscale login。
      - 不修改路由器 DHCP；只打印应在路由器里绑定的 MAC -> IP。
      - 不读取/打印隧道 token 内容，只处理服务命令行。

.PARAMETER Apply
    真正修改服务并重启；不加则只做只读检查（dry-run）。

.PARAMETER PublicUrl
    公网入口，默认 https://dshmobile.dpdns.org/

.PARAMETER EdgePort
    本机 edge 端口，默认 8787。

.PARAMETER Attempts
    公网验证重试次数，默认 6。

.PARAMETER DelaySeconds
    每次验证间隔秒数，默认 3。

.PARAMETER SelfTest
    只运行纯逻辑自检（服务命令改写），不访问系统状态。

.EXAMPLE
    .\repair-connection.ps1
    只读检查，打印将要执行的动作。

.EXAMPLE
    .\repair-connection.ps1 -Apply
    实际修复：切 http2、重启、验证、推送通道。

.EXAMPLE
    .\repair-connection.ps1 -SelfTest
    验证 --protocol http2 的插入逻辑。
#>
[CmdletBinding()]
param(
  [switch] $Apply,
  [string] $PublicUrl = 'https://dshmobile.dpdns.org/',
  [int] $EdgePort = 8787,
  [int] $Attempts = 6,
  [int] $DelaySeconds = 3,
  [switch] $SelfTest
)

$ErrorActionPreference = 'Stop'
$ServiceName = 'Cloudflared'
$BackupDir = Join-Path $env:ProgramData 'dsh-mobile-bridge-repair'

function Write-Step([string] $msg) { Write-Host "`n== $msg" -ForegroundColor Cyan }
function Write-Ok([string] $msg) { Write-Host "  [OK]   $msg" -ForegroundColor Green }
function Write-Info([string] $msg) { Write-Host "  [INFO] $msg" -ForegroundColor Gray }
function Write-WarnMsg([string] $msg) { Write-Host "  [WARN] $msg" -ForegroundColor Yellow }
function Write-Fail([string] $msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red }

<#
  纯逻辑：在服务命令的 tunnel 子命令后插入 --protocol http2。
  已有该参数则原样返回，保证幂等。token 只以文件路径形式存在，不读取内容。
#>
function Get-DesiredBinPath([string] $current) {
  if ([string]::IsNullOrWhiteSpace($current)) { throw 'binPath 为空' }
  if ($current -match '--protocol\s+http2\b') { return $current }
  $updated = [regex]::Replace($current, '(\btunnel\b)(\s)', '$1 --protocol http2$2', 1)
  if ($updated -eq $current -or $updated -notmatch '\btunnel\b') {
    throw "无法在命令中找到 tunnel 子命令：$current"
  }
  return $updated
}

function Test-IsAdmin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-ServiceBinPath([string] $name) {
  $svc = Get-CimInstance Win32_Service -Filter "Name='$name'" -ErrorAction SilentlyContinue
  if ($null -eq $svc) { throw "服务不存在：$name" }
  return $svc.PathName
}

function Set-ServiceBinPath([string] $name, [string] $value) {
  & sc.exe config $name binPath= $value | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "sc.exe config 失败，exit=$LASTEXITCODE" }
  $actual = Get-ServiceBinPath $name
  if ($actual.Trim() -ne $value.Trim()) {
    throw "服务命令写回校验失败：`n期望：$value`n实际：$actual"
  }
}

function Restart-ServiceAndWait([string] $name, [int] $timeoutSeconds = 30) {
  Restart-Service -Name $name -Force
  $deadline = (Get-Date).AddSeconds($timeoutSeconds)
  do {
    Start-Sleep -Seconds 1
    $svc = Get-Service -Name $name -ErrorAction SilentlyContinue
  } while (($null -eq $svc -or $svc.Status -ne 'Running') -and (Get-Date) -lt $deadline)
  if ($null -eq $svc -or $svc.Status -ne 'Running') { throw "服务 $name 未在 ${timeoutSeconds}s 内回到 Running" }
}

function Get-HttpCode([string] $url, [int] $timeoutSeconds = 8) {
  $code = & curl.exe -sS -o NUL -w '%{http_code}' --max-time $timeoutSeconds $url 2>$null
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($code)) { return 0 }
  $parsed = 0
  if (-not [int]::TryParse($code, [ref] $parsed)) { return 0 }
  return $parsed
}

function Test-PublicUrl([string] $url, [int] $attempts, [int] $delaySeconds) {
  for ($i = 1; $i -le $attempts; $i++) {
    $code = Get-HttpCode $url
    Write-Info "公网探测 $i/$attempts：$url -> HTTP $code"
    if ($code -ge 200 -and $code -lt 400) { return $true }
    if ($i -lt $attempts) { Start-Sleep -Seconds $delaySeconds }
  }
  return $false
}

function Save-Backup([string] $name, [string] $binPath) {
  if (-not (Test-Path $BackupDir)) { New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $file = Join-Path $BackupDir "$name-binpath-$stamp.txt"
  Set-Content -Path $file -Value $binPath -Encoding UTF8
  return $file
}

function Invoke-SelfTest {
  $cases = @(
    @{
      Name = 'insert'
      In   = '"C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel run --token-file C:\ProgramData\cloudflared\token'
      Want = '"C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --protocol http2 run --token-file C:\ProgramData\cloudflared\token'
    },
    @{
      Name = 'idempotent'
      In   = '"C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --protocol http2 run --token-file C:\ProgramData\cloudflared\token'
      Want = '"C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --protocol http2 run --token-file C:\ProgramData\cloudflared\token'
    }
  )
  $failed = 0
  foreach ($case in $cases) {
    $got = Get-DesiredBinPath $case.In
    if ($got -eq $case.Want) { Write-Ok "selftest $($case.Name): PASS" }
    else { Write-Fail "selftest $($case.Name): FAIL`n  期望：$($case.Want)`n  实际：$got"; $failed++ }
  }
  if ($failed -gt 0) { exit 1 }
  Write-Ok 'selftest: all passed'
  exit 0
}

if ($SelfTest) { Invoke-SelfTest }

Write-Step '0. 前置检查'
if (-not (Test-IsAdmin)) {
  if ($Apply) { Write-Fail '修改服务需要管理员权限；请以管理员身份运行 PowerShell，或去掉 -Apply 先做只读检查。'; exit 2 }
  Write-WarnMsg '当前非管理员：只读检查可以跑，-Apply 会要求管理员。'
} else { Write-Ok '管理员权限 OK' }
if ($Attempts -lt 1 -or $DelaySeconds -lt 0) { Write-Fail 'Attempts 必须 >=1，DelaySeconds 必须 >=0'; exit 2 }

Write-Step '1. Cloudflared 服务命令'
try {
  $original = Get-ServiceBinPath $ServiceName
  $desired = Get-DesiredBinPath $original
} catch {
  Write-Fail $_.Exception.Message
  exit 2
}
Write-Info "当前：$original"
if ($desired -eq $original) {
  Write-Ok '已包含 --protocol http2，无需改动'
  $changed = $false
} else {
  Write-Info "目标：$desired"
  if ($Apply) {
    $backup = Save-Backup $ServiceName $original
    Write-Ok "已备份原命令到：$backup"
  } else {
    Write-WarnMsg 'dry-run：未修改服务；加 -Apply 才会写入并重启。'
  }
  $changed = $true
}

$verifyOk = $false
if ($Apply -and $changed) {
  Write-Step '2. 应用 http2 并重启服务'
  try {
    Set-ServiceBinPath $ServiceName $desired
    Write-Ok '服务命令已更新'
    Restart-ServiceAndWait $ServiceName
    Write-Ok 'Cloudflared 已回到 Running'
    $verifyOk = Test-PublicUrl $PublicUrl $Attempts $DelaySeconds
    if ($verifyOk) {
      Write-Ok "公网入口恢复正常：$PublicUrl"
    } else {
      Write-WarnMsg '公网入口仍异常；按预案回滚到原服务命令。'
      Set-ServiceBinPath $ServiceName $original
      Restart-ServiceAndWait $ServiceName
      Write-Ok '已回滚服务命令并重启'
    }
  } catch {
    Write-Fail $_.Exception.Message
    try {
      Set-ServiceBinPath $ServiceName $original
      Restart-ServiceAndWait $ServiceName
      Write-Ok '异常后已回滚服务命令并重启'
    } catch { Write-Fail "回滚也失败：$($_.Exception.Message)" }
    exit 1
  }
} else {
  Write-Step '2. 公网入口现状'
  $verifyOk = Test-PublicUrl $PublicUrl $Attempts $DelaySeconds
  if ($verifyOk) { Write-Ok "公网入口可用：$PublicUrl" }
  else { Write-WarnMsg "公网入口不可用：$PublicUrl" }
}

Write-Step '3. 手机通道地址（当前 LAN）'
$lanIp = (Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias 'WLAN' -ErrorAction SilentlyContinue | Select-Object -First 1).IPAddress
if ([string]::IsNullOrWhiteSpace($lanIp)) {
  Write-WarnMsg '未取到 WLAN IPv4，无法推导 LAN 地址'
} else {
  $lanBase = "http://${lanIp}:$EdgePort/"
  Write-Info "当前 LAN 通道应为：$lanBase"
  try {
    # 桌面 API 需要宿主 owner cookie，脚本不读取/转发凭证；能读到时才尝试下发。
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$EdgePort/plugins/dsh-mobile-bridge/channels.json" -TimeoutSec 5
    $channels = @($resp.channels)
    $lan = @($channels | Where-Object { $_.kind -eq 'lan' } | Select-Object -First 1)
    if ($lan.Count -eq 0) { Write-WarnMsg '通道列表里没有 LAN 通道' }
    elseif ($Apply) {
      $body = @{ base = $lan[0].base } | ConvertTo-Json -Compress
      $switch = Invoke-RestMethod -Uri "http://127.0.0.1:$EdgePort/plugins/dsh-mobile-bridge/channel/switch" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 5
      Write-Info "switch_channel 下发结果：sent=$($switch.sent)"
      if ($switch.sent -eq 0) { Write-WarnMsg '当前没有在线手机可接收切换' }
      else { Write-Ok '已向在线手机下发新通道' }
    } else {
      Write-WarnMsg 'dry-run：未下发切换；加 -Apply 才会推送到在线手机。'
    }
  } catch {
    Write-Info '桌面通道 API 需要宿主登录，脚本不处理宿主凭证；改用下面的重新配对指引。'
  }
  Write-WarnMsg "手机若仍连旧地址：在桌面设置页刷新配对二维码，用手机重新扫一次，深链会带上 $lanBase。"
}

Write-Step '4. 备用通道与静态地址'
try {
  $warp = (& warp-cli status 2>&1 | Out-String).Trim()
  Write-Info "WARP：$($warp -split "`n" | Select-Object -First 2)"
} catch { Write-Info 'WARP：未检测到 warp-cli' }
if (-not $verifyOk) {
  Write-WarnMsg '若隧道仍 530：先手动 `warp-cli disconnect` 再复跑本脚本；确认后自行 `warp-cli connect`。'
}

try {
  $ts = (& tailscale status --json 2>&1 | Out-String)
  $parsed = $null
  try { $parsed = $ts | ConvertFrom-Json } catch { }
  if ($null -ne $parsed -and $parsed.BackendState -eq 'Running' -and $parsed.Self.Online -and $parsed.Self.DNSName) {
    Write-Ok "Tailscale 已登录：$($parsed.Self.DNSName)"
  } else {
    Write-WarnMsg 'Tailscale 未登录（BackendState/Online 不可用）；手动执行 `tailscale login` 完成浏览器认证。'
  }
} catch { Write-WarnMsg '未检测到 tailscale 命令' }

try {
  $adapter = Get-NetAdapter -Name 'WLAN' -ErrorAction SilentlyContinue
  $ip = (Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias 'WLAN' -ErrorAction SilentlyContinue | Select-Object -First 1).IPAddress
  if ($adapter -and $ip) {
    Write-Info "路由器 DHCP 静态绑定：MAC $($adapter.MacAddress) -> IP $ip（避免重启后手机保存旧地址）"
  }
} catch { Write-Info '未取到 WLAN 适配器信息' }

Write-Step '完成'
if ($verifyOk) {
  Write-Ok '主通道已验证可用。手机若仍显示旧地址，请按桌面设置页的二维码重新配对一次。'
  exit 0
}
Write-WarnMsg '主通道未验证通过；请按上面的提示处理 WARP 与 Tailscale 后复跑。'
exit 1
