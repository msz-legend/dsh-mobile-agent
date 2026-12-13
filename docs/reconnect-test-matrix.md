# 重连时间测试矩阵（真机阶段执行手册）

目标（用户原话）：「最终把我的链接问题解决并在各个网络和链接渠道测试重连所需时间」。
本手册在 DSH 重启后执行；执行前请勿在手机顶栏触发刷新（旧自愈逻辑在重启前仍是坏版本）。

## 前置条件（缺一先补）

1. **重启 DSH**：加载 `4d5d64f`（自愈不再停隧道）、`996431b`（看门狗 + 防火墙守卫）——这两个是宿主侧内存代码，必须重启生效。
2. cloudflared 服务运行中且 `serviceManaged=true`：
   `Get-Service Cloudflared`；`Get-Content C:\Users\Administrator\.dsh\dsh-mobile-bridge\tunnel.json`
3. 手机 APK 为 2026-12-13 09:18 构建（含 `515adde` 通道粘性守卫 + `8d0e327` IME 修复；IME 是 client.js，宿主按源文件供，重启后 WebView 重连即新逻辑）。已核对设备端 SHA256 一致，无需重装。
4. 备用公网 `backupPublicBase=https://api.ha731f894.nyat.app:45692` **已死**：测试前在设置页清空，避免手机白试一轮拖慢计数。
5. adb 在线：`adb devices`（OPPO `5HCIT48PHU498T55`）。

## 测量口径

- t0 = 断网/故障触发命令的时间（本机 epoch ms）；t1 = 手机侧对应通道首次握手成功（`WebSocketManager` 日志 connected）的时间。
- 手机端：`adb logcat -v epoch -s WebSocketManager ConnectionController NetworkMonitor` 先起后台抓取，测试结束后按场景时间窗切片。
- PC 端：DSH 插件日志（edge 通道 opened / channels_changed）作交叉验证；看门狗动作用 `GET /cloudflare.json` 的 `watchdog.lastAction` 与手机通知（notificationId 2060）确认。
- 每场景跑 3 次取中位数；同时记录路由翻转次数（`ConnectionController` 日志），同场景内 >2 次翻转记为「粘性不合格」而非仅看时长。

## 矩阵

| # | 网络 | 通道 | 触发方式 | 首轮目标 | 实测 |
| --- | --- | --- | --- | --- | --- |
| A | 家用 Wi-Fi（与 PC 同网段） | LAN 直连 | 手机 `adb shell svc wifi disable` 5s 后 `enable` | ≤5s | ____ |
| B | 5G 蜂窝 | 主公网 dshmobile.dpdns.org | 手机关 Wi-Fi 留蜂窝 | ≤15s | ____ |
| C | Wi-Fi 不变 | 隧道服务被停→看门狗拉起 | `Stop-Service Cloudflared`；看 ≤60s 内 watchdog `sc start` + 手机公网恢复 + 通知 2060 | 检出≤60s，恢复≤90s | ____ |
| D | Wi-Fi 不变 | 入站被防火墙阻断（复现 codex 事故） | `New-NetFirewallRule -DisplayName 'dmb-reconnect-test' -Direction Inbound -Action Block -Protocol TCP -LocalPort 8787`；设置页「检查入站防火墙」→ 一键移除；**测完立即再删一次防残留** | 检出≤5s（手动点击），移除后手机重连≤10s | ____ |
| E | 5G 蜂窝 | Wi-Fi↔蜂窝互切 | `adb shell svc wifi disable/enable` 来回（网络类型变化事件） | 每次 ≤10s，无翻转风暴 | ____ |
| F | 任意 | PC 冷重启全链路 | 重启 PC（服务自启 + DSH 自启后）手机从锁屏观察重连 | ≤90s（含开机） | ____ |
| G | LAN | PC 睡眠→唤醒 | 合盖 10 分钟唤醒，不碰手机 | ≤心跳间隔+5s | ____ |

## 判定与记录

- 全矩阵中位数达标且无翻转风暴 = 「链接问题」判定解决；任一未达标，按 `WebSocketManager`/`ConnectionController` 日志归因（DNS、TLS、edge 监听、粘性守卫误判）后修复再复跑该场景。
- 结果回填上表「实测」列并提交本文件。
- 事故基线参考：17:27 事故中「服务被自愈停止」无人知晓持续 4 小时；C/D 两行即为该事故的回归场景。
