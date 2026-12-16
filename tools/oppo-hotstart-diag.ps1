#Requires -Version 7.0
<#
OPPO 热启「强制重连 + 页面刷新」自动排查脚本
用法:
  .\tools\oppo-hotstart-diag.ps1                          # 默认 OPPO + com.dsh.mobilebridge, 后台驻留 300s
  .\tools\oppo-hotstart-diag.ps1 -WaitSec 60              # 短驻留对比
  .\tools\oppo-hotstart-diag.ps1 -Serial <其他序列号>

流程: 基线快照 -> 起 main+events 双 logcat 采集 -> 提示(退后台/等 N 秒/热启回前台)
      -> 结束采集 -> 关键事件命中统计 -> 输出结论(进程被杀 / 渲染进程被杀 / 看门狗 / 网络抖动 / 应用自身路径)。
产物: .tmp\hotstart\<时间戳>\{logcat-main.log, logcat-events.log, verdict.txt}
#>
param(
    [string]$Serial  = '5HCIT48PHU498T55',
    [string]$Package = 'com.dsh.mobilebridge',
    [int]$WaitSec    = 300,
    [string]$OutDir  = ".tmp\hotstart\$(Get-Date -Format 'yyyyMMdd-HHmmss')"
)

$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force $OutDir | Out-Null
function A([string]$cmd) { ((adb -s $Serial shell $cmd) -join "`n").Trim() }

function Snapshot([string]$tag) {
    $pid = (A "pidof $Package")
    $st  = if ($pid) { (A "cat /proc/$pid/status" | Select-String '^State').Line } else { 'NO-PROCESS' }
    [pscustomobject]@{
        Tag     = $tag
        Time    = (Get-Date -Format 'HH:mm:ss')
        MainPid = $pid
        State   = $st
        Adj     = if ($pid) { (A "cat /proc/$pid/oom_score_adj") } else { '-' }
    }
}

Write-Host "== 基线快照 ==" -ForegroundColor Cyan
$pre = Snapshot 'PRE'
$pre | Format-List
$preRenderer = A "dumpsys activity services $Package"

$logMain = Join-Path $OutDir 'logcat-main.log'
$logEv   = Join-Path $OutDir 'logcat-events.log'
adb -s $Serial logcat -c | Out-Null
$p1 = Start-Process adb -ArgumentList @('-s', $Serial, 'logcat', '-v', 'threadtime') `
        -RedirectStandardOutput $logMain -PassThru -WindowStyle Hidden
$p2 = Start-Process adb -ArgumentList @('-s', $Serial, 'logcat', '-b', 'events', '-v', 'threadtime') `
        -RedirectStandardOutput $logEv -PassThru -WindowStyle Hidden
Write-Host "采集中: main -> $logMain / events -> $logEv" -ForegroundColor DarkGray

Write-Host "`n>> 现在把「$Package」切到后台(按 Home,建议同时息屏)。准备好后回车。" -ForegroundColor Yellow
Read-Host | Out-Null
Write-Host ">> 后台驻留 $WaitSec 秒..." -ForegroundColor Yellow
Start-Sleep -Seconds $WaitSec
Write-Host ">> 现在从「最近任务」热启动回到应用。等页面呈现稳定后回车。" -ForegroundColor Yellow
Read-Host | Out-Null

Stop-Process -Id $p1.Id, $p2.Id -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500
$post = Snapshot 'POST'
$post | Format-List
$rendererGoneLog = Select-String -Path $logMain -Pattern 'renderProcessGone' | Measure-Object | Select-Object -ExpandProperty Count

function Hit([string]$file, [string]$pattern, [string]$label) {
    $m = @(Select-String -Path $file -Pattern $pattern)
    if ($m.Count -gt 0) {
        Write-Host ("  [{0,-22}] x{1}  首条: {2}" -f $label, $m.Count, $m[0].Line.Trim()) -ForegroundColor Red
    } else {
        Write-Host ("  [{0,-22}] 0" -f $label) -ForegroundColor DarkGray
    }
    $m.Count
}

Write-Host "`n== 关键事件命中 ==" -ForegroundColor Cyan
$ev = Join-Path $OutDir 'hits.txt'
Start-Transcript -Path $ev | Out-Null

$pidDied    = @(Select-String -Path $logEv -Pattern "am_proc_died.*$Package|am_kill.*$Package").Count
$procGone   = ($pre.MainPid -ne $post.MainPid) -or [string]::IsNullOrEmpty($post.MainPid)
$renderer   = $rendererGoneLog
$watchdog   = @(Select-String -Path $logMain -Pattern 'watchdog.*stalled|watchdog-stall').Count
$netFlap    = @(Select-String -Path $logMain -Pattern 'NetworkMonitor.*(onLost|network changed)').Count
$route      = @(Select-String -Path $logMain -Pattern 'ConnectionController.*(switch-channel|auto-failover|: keep current|network-)').Count
$wsFail     = @(Select-String -Path $logMain -Pattern 'WebSocket failure|2 app-layer pings without pong').Count
$loadUrl    = @(Select-String -Path $logMain -Pattern 'webui\.loadUrl\[').Count
$keepAlive  = @(Select-String -Path $logMain -Pattern 'hotResume\.keepAlive').Count
$actDestroy = @(Select-String -Path $logEv -Pattern "wm_on_destroy_called.*($Package|MainActivity)").Count
$oppoKill   = @(Select-String -Path $logMain -Pattern "OplusAppStartup|Force stopping $Package|oplus.*kill|bgkill").Count

$null = Hit $logEv  "am_proc_died.*$Package|am_kill.*$Package" 'am_kill/proc_died'
$null = Hit $logEv  'am_low_memory'                           'am_low_memory'
$null = Hit $logEv  "wm_on_destroy_called.*MainActivity"      'wm_activity_destroy'
$null = Hit $logMain 'renderProcessGone'                      'renderer_gone'
$null = Hit $logMain 'watchdog.*stalled|watchdog-stall'       'watchdog-stall'
$null = Hit $logMain 'NetworkMonitor.*(onLost|changed)'       'net-flap'
$null = Hit $logMain 'WebSocket failure|app-layer pings'      'ws-fail/ping-timeout'
$null = Hit $logMain 'webui\.loadUrl\['                       'webui-loadUrl'
$null = Hit $logMain 'hotResume\.keepAlive'                   'hotResume-keepAlive'
$null = Hit $logMain "OplusAppStartup|Force stopping $Package|bgkill" 'oppo-policy-kill'

Stop-Transcript | Out-Null

$verdict = if ($procGone -or $pidDied -gt 0) {
    '结论A: 主进程被回收(冷启冒充热启)。走 OPPO 保活线: 换 release 包复测; 自启动/后台冻结白名单; 查 oom_adj 与 am_kill reason。'
} elseif ($renderer -gt 0) {
    '结论B: WebView 渲染进程被后台回收 -> onRenderProcessGone -> 兜底 force 重载。修: 提升 renderer 优先级(RENDERER_PRIORITY_BOUND)。'
} elseif ($actDestroy -gt 0) {
    '结论C: 进程活着但 Activity 被销毁重建 -> onCreate 新建 WebView 全量 load。修: WebView 挂 Application 级复用或保存恢复现场。'
} elseif ($netFlap -gt 0 -or $route -gt 0) {
    '结论D: 后台网络抖动(息屏 Wi-Fi 省电/网络切换)触发 net-change -> forceReconnect/切通道 -> forceUiReload 整页刷新。'
} elseif ($watchdog -gt 0 -or $wsFail -gt 0) {
    '结论E: 长连接被静默掐断(冻结/断网无回调), 靠看门狗或心跳超时才重连 -> 回前台看到「重连中」。'
} elseif ($loadUrl -gt 0 -and $keepAlive -eq 0) {
    '结论F: 未见系统回收证据, 是应用自身触发了 loadUrl。查 EventJournal「复制诊断信息」里 loadWebUi 的 force 升级来源。'
} else {
    '结论G: 本轮未复现(无 loadUrl、无断连)。延长 WaitSec 或息屏复测。'
}
Write-Host "`n$verdict" -ForegroundColor Green
Add-Content -Path $ev -Value "`n$verdict"
Write-Host "详细命中已存: $ev"
