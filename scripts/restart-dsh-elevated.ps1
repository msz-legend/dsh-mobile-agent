param(
    # 跳过在途保护，强制重启（危险：会杀掉正在执行的 turn / 子代理）
    [switch]$Force,
    # 多久没有会话写入才算"空闲"
    [int]$QuietSeconds = 120,
    # 最多等待多久；超时则放弃本次重启（除非 -Force）
    [int]$MaxWaitMinutes = 20
)

$ErrorActionPreference = 'Continue'
$logPath = 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\dsh-mobile-bridge\_shots\dsh-elevate-log.txt'
$exe = 'D:\DevTools\Dsh\DeepSeek Harness.exe'
$workdir = 'D:\DevTools\Dsh'

function Write-RestartLog([string]$message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
    Add-Content -Path $logPath -Value $line -Encoding UTF8
}

. (Join-Path $PSScriptRoot 'dsh-restart-guard.ps1')

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ElevationCheck {
    [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint a, bool i, uint p);
    [DllImport("advapi32.dll", SetLastError=true)] public static extern bool OpenProcessToken(IntPtr h, uint d, out IntPtr t);
    [DllImport("advapi32.dll", SetLastError=true)] public static extern bool GetTokenInformation(IntPtr t, int c, IntPtr b, uint n, out uint r);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    public static string Level(int pid) {
        IntPtr p = OpenProcess(0x1000, false, (uint)pid);
        if (p == IntPtr.Zero) return "openproc-failed";
        IntPtr t;
        if (!OpenProcessToken(p, 0x8, out t)) { CloseHandle(p); return "opentoken-failed"; }
        uint r = 0;
        GetTokenInformation(t, 25, IntPtr.Zero, 0, out r);
        IntPtr b = Marshal.AllocHGlobal((int)r);
        if (!GetTokenInformation(t, 25, b, r, out r)) {
            Marshal.FreeHGlobal(b); CloseHandle(t); CloseHandle(p); return "query-failed";
        }
        IntPtr sid = Marshal.ReadIntPtr(b, 0);
        int rid = Marshal.ReadInt32(sid, 8);
        string label = rid == 0x2000 ? "Medium" : rid == 0x5000 ? "High/elevated" : rid == 0x7000 ? "System" : rid.ToString();
        Marshal.FreeHGlobal(b); CloseHandle(t); CloseHandle(p);
        return label;
    }
}
'@

Write-RestartLog '=== restart DSH elevated START ==='
Write-RestartLog "guard: quiet=${QuietSeconds}s maxWait=${MaxWaitMinutes}min force=$($Force.IsPresent)"
if (-not $Force) {
    $idle = Wait-DshIdle -QuietSeconds $QuietSeconds -MaxWaitMinutes $MaxWaitMinutes `
        -LogSink { param($m) Write-RestartLog $m }
    if (-not $idle) {
        Write-RestartLog 'guard: aborted, no restart performed'
        Write-RestartLog '=== restart DSH elevated END (aborted) ==='
        exit 0
    }
} else {
    Write-RestartLog 'guard: bypassed by -Force'
}

# Persist "run as administrator" for future launches from Explorer/shortcut.
try {
    $reg = 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\App Compat Flags\Layers'
    New-Item -Path $reg -Force | Out-Null
    New-ItemProperty -Path $reg -Name $exe -Value 'RUNASADMIN' -PropertyType String -Force | Out-Null
    Write-RestartLog "AppCompat RUNASADMIN set for $exe"
} catch {
    Write-RestartLog "AppCompat set failed: $($_.Exception.Message)"
}

# Identify the Electron main process (no --type= child switches, no host --expose-internals).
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

Write-RestartLog 'issuing elevated Start-Process (UAC prompt expected)'
try {
    Start-Process -FilePath $exe -WorkingDirectory $workdir -Verb RunAs -PassThru | Out-Null
    Write-RestartLog 'Start-Process -Verb RunAs issued'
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
    $level = [ElevationCheck]::Level($newPid)
    Write-RestartLog "new main pid=$newPid integrity=$level"
} else {
    Write-RestartLog 'no new main process within 90s'
}
Write-RestartLog '=== restart DSH elevated END ==='
