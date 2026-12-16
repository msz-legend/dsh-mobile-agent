#Requires -Version 7.0
<#
OPPO 热启自动复现取证（非交互版，模拟人手：Home -> 等待[息屏] -> monkey 热启 -> 命中判定）
场景A: 亮屏驻留 60s（排除看门狗/长驻留因素）
场景B: 息屏驻留 420s（跨过 watchdog 300s 阈值与冻结窗口）
产物: $OutDir\{<name>-main.log, <name>-events.log, <name>-report.txt, verdict.txt}
#>
param(
    [string]$Serial  = '5HCIT48PHU498T55',
    [string]$Package = 'com.dsh.mobilebridge',
    [int]$ShortSec   = 60,
    [int]$LongSec    = 420,
    [string]$OutDir  = ".tmp\hotstart\auto-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force $OutDir | Out-Null
$verdictFile = Join-Path $OutDir 'verdict.txt'

function A([string]$cmd) { ((adb -s $Serial shell $cmd) -join "`n").Trim() }

function Snap([string]$tag) {
    $p = (A "pidof $Package")
    $o = [ordered]@{ Tag = $tag; Time = (Get-Date -Format 'HH:mm:ss'); Pid = $p }
    if ($p) {
        $o.State = (A "grep '^State' /proc/$p/status")
        $o.Adj   = (A "cat /proc/$p/oom_score_adj")
    }
    $o.Focus = ((A "dumpsys window | grep mCurrentFocus") -replace '\s+', ' ')
    return [pscustomobject]$o
}

function Hit([string]$file, [string]$pattern, [string]$label) {
    $m = @(Select-String -Path $file -Pattern $pattern -ErrorAction SilentlyContinue)
    Write-Output ("{0,-26} x{1}" -f $label, $m.Count)
    $m | Select-Object -First 6 | ForEach-Object { Write-Output ("    | " + $_.Line.Trim()) }
    return $m.Count
}

function Scenario([string]$name, [int]$sec, [bool]$screenOff) {
    Write-Host "`n===== 场景 $name：驻留 ${sec}s，息屏=$screenOff =====" -ForegroundColor Cyan
    adb -s $Serial logcat -c 2>&1 | Out-Null
    adb -s $Serial logcat -b events -c 2>&1 | Out-Null
    $lm = Join-Path $OutDir "$name-main.log"
    $le = Join-Path $OutDir "$name-events.log"
    $p1 = Start-Process adb -ArgumentList @('-s', $Serial, 'logcat', '-v', 'threadtime') `
            -RedirectStandardOutput $lm -PassThru -WindowStyle Hidden
    $p2 = Start-Process adb -ArgumentList @('-s', $Serial, 'logcat', '-b', 'events', '-v', 'threadtime') `
            -RedirectStandardOutput $le -PassThru -WindowStyle Hidden
    Start-Sleep 1
    $pre = Snap 'PRE'; $pre | Format-List | Out-String | Write-Host
    A "input keyevent KEYCODE_HOME" | Out-Null
    if ($screenOff) { Start-Sleep 1; A "input keyevent 26" | Out-Null }   # POWER -> 息屏
    Start-Sleep $sec
    $lockIssue = $false
    if ($screenOff) {
        A "input keyevent KEYCODE_WAKEUP" | Out-Null; Start-Sleep 2
        A "wm dismiss-keyguard" | Out-Null; Start-Sleep 1
        $f = A "dumpsys window | grep mCurrentFocus"
        if ($f -notmatch 'mobilebridge' -and $f -match 'keyguard|setupwizard|launcher') {
            $lockIssue = $true; Write-Host "!! 解锁失败(focus=$f)，本场景标记 LOCKED" -ForegroundColor Red
        }
    }
    A "monkey -p $Package -c android.intent.category.LAUNCHER 1" | Out-Null
    Start-Sleep 25
    $post = Snap 'POST'; $post | Format-List | Out-String | Write-Host
    Stop-Process -Id $p1.Id, $p2.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep 1

    $rep = Join-Path $OutDir "$name-report.txt"
    $rows = New-Object System.Collections.ArrayList
    # 注意：不能用 H 作函数名——PowerShell 内置别名 h=Get-History 优先级高于函数。
    function Cnt([string]$file, [string]$pat, [string]$label) {
        $c = Hit $file $pat $label
        [void]$rows.Add([pscustomobject]@{ Label = $label; Count = $c })
        return $c
    }
    $kill      = Cnt $le "am_kill.*$Package|am_proc_died.*$Package" 'am_kill/proc_died'
    $lowmem    = Cnt $le 'am_low_memory' 'am_low_memory'
    $destroy   = Cnt $le 'wm_on_destroy_called.*MainActivity' 'activity_destroy'
    $created   = Cnt $le 'wm_on_create_called.*MainActivity' 'activity_create'
    $renderer  = Cnt $lm 'renderProcessGone' 'renderer_gone'
    $keepAlive = Cnt $lm 'hotResume\.keepAlive' 'hotResume_keepAlive'
    $loadUrl   = Cnt $lm 'webui\.loadUrl\[' 'webui_loadUrl'
    $watchdog  = Cnt $lm 'watchdog' 'watchdog'
    $netFlap   = Cnt $lm 'NetworkMonitor.*(onLost|onAvailable|network changed)' 'net_flap'
    $wsEvents  = Cnt $lm 'WebSocket failure|app-layer pings|WebSocket connected' 'ws_events'
    $route     = Cnt $lm 'switch-channel|auto-failover|route-sticky|: keep current' 'route'
    $lmkd      = Cnt $lm 'lowmemorykiller|lmkd' 'lmkd'
    $rows | Out-File $rep -Encoding utf8

    $pidDied = ($pre.Pid -and (-not $post.Pid)) -or ($pre.Pid -and $post.Pid -and $pre.Pid -ne $post.Pid)
    $v = if ($lockIssue) { "LOCKED: 息屏后无法自动解锁，本场景无效，需人工配合" }
         elseif ($pidDied -or $kill -gt 0) { "A: 主进程被回收(冷启冒充热启) -> 厂商保活线" }
         elseif ($renderer -gt 0) { "B: WebView渲染进程被回收 -> 兜底force重载(需 renderer 保活)" }
         elseif ($destroy -gt 0 -or $created -gt 0) { "C: Activity销毁重建 -> onCreate全量load(需 WebView 复用/状态持久)" }
         elseif ($netFlap -gt 0 -or $route -gt 0) { "D: 后台网络抖动/切通道 -> forceUiReload 整页刷新" }
         elseif ($watchdog -gt 0 -or $wsEvents -gt 1) { "E: 冻结掐断长连接，看门狗/心跳超时触发重连" }
         elseif ($loadUrl -gt 0 -and $keepAlive -eq 0) { "F: 无系统回收证据，应用自身触发 loadUrl，查 EventJournal" }
         else { "G: 本轮未复现(无 loadUrl/断连/回收证据)" }
    "$name -> $v" | Tee-Object -FilePath $verdictFile -Append
    Write-Host "判定: $v" -ForegroundColor Green
}

Scenario 'A-dwell60s'  $ShortSec $false
Scenario 'B-dwell420s' $LongSec  $true
Write-Host "`n全部完成，产物目录: $OutDir" -ForegroundColor Cyan
