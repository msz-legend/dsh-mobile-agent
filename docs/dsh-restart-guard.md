# DSH 重启在途保护（restart guard）

> 起因：2026-12-02 07:55，另一个会话为加载 `lib/connection-repair.js` 的改动，执行 `scripts/install-dsh-elevated-task.ps1` 注册了一次性计划任务 `DshElevatedRestart`。该任务在 07:55:45 触发 `restart-dsh-elevated-now.ps1`，脚本**无条件** `Stop-Process -Force` 掉全部 `DeepSeek Harness.exe`，把当时正在运行的两个调研子代理（`48f1f3f1`、`8a9876a3`）一并杀掉。

## 变更内容

| 文件 | 变更 |
| --- | --- |
| `scripts/dsh-restart-guard.ps1` | **新增**。共享守卫模块：`Get-DshBusyState` / `Wait-DshIdle` |
| `scripts/restart-dsh-elevated-now.ps1` | 接入守卫；新增 `-Force` / `-DryRun` / `-QuietSeconds` / `-MaxWaitMinutes` / `-IgnoreSession` / `-Reason` |
| `scripts/restart-dsh-elevated.ps1` | 同上（UAC 版，`-Verb RunAs`） |
| `scripts/install-dsh-elevated-task.ps1` | 注册任务时把守卫参数透传给重启脚本；新增 `-DelaySeconds` / `-DryRun` |
| 计划任务 `DshElevatedRestart` | **已注销**（`Unregister-ScheduledTask`），当前系统内无任何 dsh/elevat 相关计划任务 |

## 守卫判定逻辑

任一信号为「忙」即视为忙，脚本会每 15 秒轮询一次，直到空闲或超时：

1. **会话活跃**：`~/.dsh/sessions/**/session.v4.jsonl.zstd` 在 `QuietSeconds`（默认 120 秒）内被写入。
   主会话、子代理会话都在写这个文件，因此这一条同时覆盖「有 turn 在跑」和「有子代理在跑」。
2. **工具进程活跃**：`DeepSeek Harness.exe` 进程树里，`QuietSeconds` 内新建的
   `pwsh / powershell / node / cmd / python / bash / wsl / git / adb` 进程。
   这一条覆盖「长命令执行中但还没写会话文件」的空窗期。

行为：

- 忙 → 每 15 秒重试，最长 `MaxWaitMinutes`（默认 20 分钟）。
- 超时仍忙 → **放弃重启并写日志**，不杀任何进程（`exit 0`，不报错）。
- `-Force` → 跳过守卫立即重启。
- `-DryRun` → 只判定守卫并写日志，不杀进程、不重启。

### 关于 `-IgnoreSession`

默认**不**忽略发起重启的会话。发起方的 turn 结束后，会话文件才会安静下来，守卫正是靠这一点等到 turn 收尾再重启。若把发起方排除掉，反而会把自己这个 turn 杀掉。`-IgnoreSession` 仅用于「确认该会话已废弃」等特殊场景。

## 用法

```powershell
# 常规：改完 lib/*.js 后，安排 20 秒后重启（会自动等空闲）
.\scripts\install-dsh-elevated-task.ps1

# 只验证守卫会不会拦住，不真重启
.\scripts\install-dsh-elevated-task.ps1 -DryRun

# 立刻重启（UAC 弹窗），带守卫
.\scripts\restart-dsh-elevated.ps1

# 确认系统真的空闲后再重启，最多等 30 分钟
.\scripts\restart-dsh-elevated-now.ps1 -MaxWaitMinutes 30

# 明确知道没有在途任务，强制立刻重启
.\scripts\restart-dsh-elevated-now.ps1 -Force
```

## 验证记录（2026-12-02 08:15–08:18）

| 用例 | 预期 | 实测 |
| --- | --- | --- |
| 忙 + `-DryRun -MaxWaitMinutes 0` | 中止，不重启 | ✅ `guard: busy -> ...` → `ABORT restart` |
| `-Force -DryRun` | 跳过守卫，不重启 | ✅ `guard: bypassed by -Force` → `END (dry run)` |
| `install-dsh-elevated-task.ps1 -DryRun` | 注册的任务参数含守卫参数 | ✅ `-QuietSeconds 120 -MaxWaitMinutes 20 -Reason "..." -DryRun` |
| 测试后清理 | 无残留任务 | ✅ `DshElevatedRestart` 已注销，查询为空 |
| 四个脚本语法 | 全部通过 | ✅ `Parser::ParseFile` 无错误 |

测试期间 DSH 进程数保持 8 个不变（未被误杀）。

## 遗留风险

- 守卫依赖会话文件的写入时间。如果某个 turn 长时间在等外部 IO 且完全不写会话，120 秒静默窗口可能误判为空闲。可把 `-QuietSeconds` 调大（如 300）。
- 若将来有别的自动化路径直接 `Stop-Process`，不经过这两个脚本，守卫不生效。建议所有重启都走 `restart-dsh-elevated*.ps1`。
