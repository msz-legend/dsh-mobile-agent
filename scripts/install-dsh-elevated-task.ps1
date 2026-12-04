param(
    # 延迟多少秒后触发重启（给当前命令留出返回时间）
    [int]$DelaySeconds = 20,
    # 多久没有会话写入才算"空闲"
    [int]$QuietSeconds = 120,
    # 最多等待多久；超时则放弃重启
    [int]$MaxWaitMinutes = 20,
    # 特殊场景下排除某个会话（一般不要用）
    [string]$IgnoreSession = '',
    # 调用来源说明，仅用于日志
    [string]$Reason = 'install-dsh-elevated-task.ps1',
    # 演练模式：任务照常触发，但只判定守卫、不杀进程不重启
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$logPath = 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\dsh-mobile-bridge\_shots\dsh-elevated-task-install-log.txt'
function Write-InstallLog([string]$message) {
    Add-Content -Path $logPath -Value ('{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) -Encoding UTF8
}

$taskName = 'DshElevatedRestart'
$script = 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\dsh-mobile-bridge\scripts\restart-dsh-elevated-now.ps1'

$argList = @(
    '-NoProfile'
    '-ExecutionPolicy Bypass'
    "-File `"$script`""
    "-QuietSeconds $QuietSeconds"
    "-MaxWaitMinutes $MaxWaitMinutes"
)
if ($IgnoreSession) { $argList += "-IgnoreSession `"$IgnoreSession`"" }
if ($Reason) { $argList += "-Reason `"$Reason`"" }
if ($DryRun) { $argList += '-DryRun' }
$argLine = $argList -join ' '

Write-InstallLog '=== install elevated restart task START ==='
try {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    $action = New-ScheduledTaskAction -Execute (Get-Command pwsh).Source -Argument $argLine
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds($DelaySeconds)
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null
    Write-InstallLog "registered $taskName at $((Get-Date).AddSeconds($DelaySeconds).ToString('HH:mm:ss')) runLevel=Highest"
    Write-InstallLog "guard params: quiet=${QuietSeconds}s maxWait=${MaxWaitMinutes}min ignoreSession='$IgnoreSession'"
    Write-InstallLog 'note: restart waits for DSH to go idle; it will NOT kill in-flight turns/subagents'
} catch {
    Write-InstallLog "register failed: $($_.Exception.Message)"
    exit 1
}
Write-InstallLog '=== install elevated restart task END ==='
