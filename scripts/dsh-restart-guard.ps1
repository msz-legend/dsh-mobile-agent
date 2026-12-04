# DSH 重启在途保护（共享模块）
# 用法：在重启脚本里 . "$PSScriptRoot\dsh-restart-guard.ps1"
# 然后调用 Wait-DshIdle -QuietSeconds 120 -MaxWaitMinutes 20 -LogSink $logFn
#
# 判定逻辑（任一信号为"忙"即视为忙）：
#   信号 1：~/.dsh/sessions/**/session.v4.jsonl.zstd 在 QuietSeconds 内被写入
#           —— 主会话、子代理会话都在写，覆盖"turn 正在执行"与"子代理正在跑"
#   信号 2：DSH 进程树里 QuietSeconds 内新建的 pwsh/node/cmd/python 进程
#           —— 覆盖"长命令执行中但还没写会话文件"的空窗期
#
# 重要：默认【不要】忽略发起重启的会话。发起方 turn 结束后会话文件才会安静下来，
#       守卫正是靠这一点等到 turn 收尾再重启；忽略它反而会把自己的 turn 杀掉。
#       -IgnoreSession 仅供"确认该会话已废弃"等特殊场景使用。

function Get-DshProcessRoots {
    # 所有 DeepSeek Harness.exe 进程都是候选根；从每个根往下遍历，
    # 这样既能覆盖 main，也能覆盖 --expose-internals 的 host 分支。
    return @(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -ErrorAction SilentlyContinue)
}

function Get-DshActiveSessions {
    param(
        [int]$WindowSeconds = 120,
        [string]$IgnoreId = '',
        [string]$SessionsRoot = (Join-Path $env:USERPROFILE '.dsh\sessions')
    )
    $hits = @()
    if (-not (Test-Path $SessionsRoot)) { return $hits }
    $cutoff = (Get-Date).AddSeconds(-$WindowSeconds)
    $files = @(Get-ChildItem -Path $SessionsRoot -Recurse -Filter 'session.v4.jsonl.zstd' -File -ErrorAction SilentlyContinue)
    foreach ($f in $files) {
        if ($f.LastWriteTime -lt $cutoff) { continue }
        if ($IgnoreId -and $f.FullName -like "*$IgnoreId*") { continue }
        $hits += [pscustomobject]@{
            Session = $f.Directory.Name
            AgeSec  = [int]((Get-Date) - $f.LastWriteTime).TotalSeconds
        }
    }
    return @($hits | Sort-Object AgeSec)
}

function Get-DshActiveToolProcesses {
    param(
        [int]$WindowSeconds = 120,
        [string[]]$WatchNames = @('pwsh.exe', 'powershell.exe', 'node.exe', 'cmd.exe', 'python.exe', 'python3.exe', 'bash.exe', 'wsl.exe', 'git.exe', 'adb.exe')
    )
    $roots = Get-DshProcessRoots
    if ($roots.Count -eq 0) { return @() }
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $childrenOf = @{}
    foreach ($p in $all) {
        $ppid = [int]$p.ParentProcessId
        if (-not $childrenOf.ContainsKey($ppid)) { $childrenOf[$ppid] = New-Object System.Collections.ArrayList }
        [void]$childrenOf[$ppid].Add($p)
    }
    $cutoff = (Get-Date).AddSeconds(-$WindowSeconds)
    $self = $PID
    # 去重表放在所有根之外：多个根会共享同一子树（main 与 host 分支互为父子），
    # 若按根各自去重会重复统计同一个进程。
    $seen = @{}
    $hitByPid = @{}
    foreach ($root in $roots) {
        $stack = New-Object System.Collections.Stack
        $stack.Push([int]$root.ProcessId)
        while ($stack.Count -gt 0) {
            $cur = [int]$stack.Pop()
            if ($seen.ContainsKey($cur)) { continue }
            $seen[$cur] = $true
            if (-not $childrenOf.ContainsKey($cur)) { continue }
            foreach ($c in $childrenOf[$cur]) {
                $stack.Push([int]$c.ProcessId)
                if ($c.ProcessId -eq $self) { continue }
                if ($WatchNames -notcontains $c.Name) { continue }
                $created = $c.CreationDate
                if ($null -eq $created) { continue }
                if ($created -lt $cutoff) { continue }
                $hitByPid[[int]$c.ProcessId] = [pscustomobject]@{
                    Pid    = [int]$c.ProcessId
                    Name   = $c.Name
                    AgeSec = [int]((Get-Date) - $created).TotalSeconds
                }
            }
        }
    }
    return @($hitByPid.Values | Sort-Object AgeSec)
}

function Get-DshBusyState {
    param(
        [int]$QuietSeconds = 120,
        [string]$IgnoreSession = '',
        [string]$SessionsRoot = (Join-Path $env:USERPROFILE '.dsh\sessions')
    )
    $sessions = Get-DshActiveSessions -WindowSeconds $QuietSeconds -IgnoreId $IgnoreSession -SessionsRoot $SessionsRoot
    $procs = Get-DshActiveToolProcesses -WindowSeconds $QuietSeconds
    return [pscustomobject]@{
        Idle     = ($sessions.Count -eq 0 -and $procs.Count -eq 0)
        Sessions = $sessions
        Procs    = $procs
    }
}

function Wait-DshIdle {
    param(
        [int]$QuietSeconds = 120,
        [int]$MaxWaitMinutes = 20,
        [string]$IgnoreSession = '',
        [string]$SessionsRoot = (Join-Path $env:USERPROFILE '.dsh\sessions'),
        # 注意：不要命名为 $Log —— PowerShell 变量名大小写不敏感，会遮蔽调用方的 $log 路径变量
        [scriptblock]$LogSink = { param($m) Write-Host $m },
        [int]$PollSeconds = 15
    )
    $deadline = (Get-Date).AddMinutes($MaxWaitMinutes)
    $waited = 0
    while ($true) {
        $state = Get-DshBusyState -QuietSeconds $QuietSeconds -IgnoreSession $IgnoreSession -SessionsRoot $SessionsRoot
        if ($state.Idle) {
            & $LogSink "guard: idle after ${waited}s wait"
            return $true
        }
        $desc = @()
        foreach ($s in $state.Sessions) { $desc += "session=$($s.Session)($($s.AgeSec)s)" }
        foreach ($p in $state.Procs) { $desc += "proc=$($p.Name):$($p.Pid)($($p.AgeSec)s)" }
        & $LogSink "guard: busy -> $($desc -join '; ')"
        if ((Get-Date) -ge $deadline) {
            & $LogSink 'guard: still busy after max wait -> ABORT restart (use -Force to override)'
            return $false
        }
        Start-Sleep -Seconds $PollSeconds
        $waited += $PollSeconds
    }
}
