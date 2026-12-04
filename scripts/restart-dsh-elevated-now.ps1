param(
    # 跳过在途保护，强制重启（危险：会杀掉正在执行的 turn / 子代理）
    [switch]$Force,
    # 只做守卫判定并写日志，不杀进程、不重启
    [switch]$DryRun,
    # 多久没有会话写入才算"空闲"
    [int]$QuietSeconds = 120,
    # 最多等待多久；超时则放弃本次重启（除非 -Force）
    [int]$MaxWaitMinutes = 20,
    # 特殊场景下排除某个会话（一般不要用；默认连发起方一起等，等它 turn 结束）
    [string]$IgnoreSession = '',
    # 调用来源说明，仅用于日志
    [string]$Reason = ''
)

$ErrorActionPreference = 'Continue'
$logPath = 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\dsh-mobile-bridge\_shots\dsh-elevate-now-log.txt'
$exe = 'D:\DevTools\Dsh\DeepSeek Harness.exe'
$workdir = 'D:\DevTools\Dsh'

function Write-RestartLog([string]$message) {
    Add-Content -Path $logPath -Value ('{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) -Encoding UTF8
}

. (Join-Path $PSScriptRoot 'dsh-restart-guard.ps1')

Write-RestartLog '=== elevated restart START ==='
if ($Reason) { Write-RestartLog "reason: $Reason" }
if ($IgnoreSession) { Write-RestartLog "ignoring session: $IgnoreSession" }
Write-RestartLog "guard: quiet=${QuietSeconds}s maxWait=${MaxWaitMinutes}min force=$($Force.IsPresent) dryRun=$($DryRun.IsPresent)"

if (-not $Force) {
    $idle = Wait-DshIdle -QuietSeconds $QuietSeconds -MaxWaitMinutes $MaxWaitMinutes `
        -IgnoreSession $IgnoreSession -LogSink { param($m) Write-RestartLog $m }
    if (-not $idle) {
        Write-RestartLog 'guard: aborted, no restart performed'
        Write-RestartLog '=== elevated restart END (aborted) ==='
        exit 0
    }
} else {
    Write-RestartLog 'guard: bypassed by -Force'
}

if ($DryRun) {
    Write-RestartLog 'dryRun: guard passed, would restart now; exiting without action'
    Write-RestartLog '=== elevated restart END (dry run) ==='
    exit 0
}

Start-Sleep -Seconds 3

$all = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'"
$main = @($all | Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=|--expose-internals' })
foreach ($proc in $main) {
    Write-RestartLog "closing main pid=$($proc.ProcessId)"
    try { (Get-Process -Id $proc.ProcessId).CloseMainWindow() | Out-Null } catch { }
}
Start-Sleep -Seconds 3
$remaining = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($remaining.Count -gt 0) {
    Write-RestartLog "force-stop remaining: $($remaining.Id -join ',')"
    $remaining | Stop-Process -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 2

Write-RestartLog 'starting DSH from elevated context'
try {
    Start-Process -FilePath $exe -WorkingDirectory $workdir -PassThru | Out-Null
    Write-RestartLog 'Start-Process issued'
} catch {
    Write-RestartLog "Start-Process failed: $($_.Exception.Message)"
}

$newPid = 0
for ($i = 0; $i -lt 90; $i += 1) {
    Start-Sleep -Seconds 1
    $candidates = @(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=|--expose-internals' })
    if ($candidates.Count -gt 0) { $newPid = $candidates[0].ProcessId; break }
}
if ($newPid -gt 0) {
    Write-RestartLog "new main pid=$newPid"
} else {
    Write-RestartLog 'no new main process within 90s'
}
Write-RestartLog '=== elevated restart END ==='
