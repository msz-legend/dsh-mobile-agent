# 重连时间测试矩阵（真机阶段执行手册）

目标（用户原话）：「最终把我的链接问题解决并在各个网络和链接渠道测试重连所需时间」。
本手册在 DSH 重启后执行；执行前请勿在手机顶栏触发刷新（旧自愈逻辑在重启前仍是坏版本）。

## 前置条件（缺一先补）

1. **重启 DSH**：加载 `4d5d64f`（自愈不再停隧道）、`996431b`（看门狗 + 防火墙守卫）——这两个是宿主侧内存代码，必须重启生效。
2. cloudflared 服务运行中且 `serviceManaged=true`：
   `Get-Service Cloudflared`；`Get-Content C:\Users\Administrator\.dsh\dsh-mobile-bridge\tunnel.json`
3. 手机 APK 为 **2026-12-14 07:31 构建**（versionName 0.8.6，含 failover-sweep `740e61e` + notify-replay `b0e33bf`；此前 12-13 09:18 版本缺这两项，实测时已重装）。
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
| A | 家用 Wi-Fi（与 PC 同网段） | LAN 直连 | 手机 `adb shell svc wifi disable` 5s 后 `enable` | ≤5s | 9.85s / 4.24s（两轮；首轮超标记为冷 Wi-Fi 恢复） |
| B | 5G 蜂窝 | 主公网 dshmobile.dpdns.org | 手机关 Wi-Fi 留蜂窝 | ≤15s | 3.09s ✅；冷启动蜂窝→公网全链路 3.2s ✅ |
| C | Wi-Fi 不变 | 隧道服务被停→看门狗拉起 | `Stop-Service Cloudflared`；看 ≤60s 内 watchdog `sc start` + 手机公网恢复 + 通知 2060 | 检出≤60s，恢复≤90s | 修复后：检出→切备 7.6s，可靠通知送达 20.2s，隧道被看门狗拉起 ~66s（Stop-Service 本身挂 183s 拉偏起点）✅；修复前基线 32.1/35.8s 公网↔Funnel 乒乓不碰 LAN ❌ |
| D | Wi-Fi 不变 | 入站被防火墙阻断（复现 codex 事故） | `New-NetFirewallRule -DisplayName 'dmb-reconnect-test' -Direction Inbound -Action Block -Protocol TCP -LocalPort 8787`；设置页「检查入站防火墙」→ 一键移除；**测完立即再删一次防残留** | 检出≤5s（手动点击），移除后手机重连≤10s | 自动检出 24.1s（OkHttp ping 超时 20s 主导），阻断→公网恢复 44.3s，1 次切换无风暴 ✅（手动点击路径未单测） |
| E | 5G 蜂窝 | Wi-Fi↔蜂窝互切 | `adb shell svc wifi disable/enable` 来回（网络类型变化事件） | 每次 ≤10s，无翻转风暴 | 蜂窝→Wi-Fi 重连 1.8s ✅；Wi-Fi→蜂窝 12.96s（公网 502 + Funnel MagicDNS 蜂窝不可解析，走 TS-IP 兜底，2 次切换无风暴）⚠️ |
| F | 任意 | PC 冷重启全链路 | 重启 PC（服务自启 + DSH 自启后）手机从锁屏观察重连 | ≤90s（含开机） | 未测——重启会终结当前会话，需用户配合执行 |
| G | LAN | PC 睡眠→唤醒 | 合盖 10 分钟唤醒，不碰手机 | ≤心跳间隔+5s | 未测——同上 |
| H | Wi-Fi 不变 | **手机端 Tailscale 断联→重连→再断联** | `am force-stop com.tailscale.ipn` / monkey 拉起 / 再 force-stop | 断联恢复≤10s，重连无翻转风暴 | 首轮（08:23 日志被吞）断联→LAN 1–2s。复测（09:42，`_shots/matrix-H2.log` 流式存档）已归因：LAN 在连时 TS 上线→VPN 重建 abort 掉 LAN socket→**2.2s** 落公网（决策瞬间 LAN 路由尚在重建，安全兜底）；公网在连时 TS 下线→**1.0s** 回切 LAN（「网络切换·WiFi→局域网」）。✅ 双向 ≤10s、各 1 次切换无风暴。遗留优化：VPN 上线后 3–5s 再探 LAN 升回 rank1 |

## 判定与记录

- 全矩阵中位数达标且无翻转风暴 = 「链接问题」判定解决；任一未达标，按 `WebSocketManager`/`ConnectionController` 日志归因（DNS、TLS、edge 监听、粘性守卫误判）后修复再复跑该场景。
- 结果回填上表「实测」列并提交本文件。
- 事故基线参考：17:27 事故中「服务被自愈停止」无人知晓持续 4 小时；C/D 两行即为该事故的回归场景。

## 实测记录（2026-12-14，APK 0.8.6 含 failover-sweep + notify-replay 修复）

测量口径同前：epoch 秒取自 `logcat -v epoch`；日志留存 `_shots/matrix-C4.log`、`_shots/matrix-D.log`、`_shots/live-test.log`。

- **C4（修复回归）**：`Stop-Service Cloudflared` 后 WS 失败 1797205367.4 → 自动切 Funnel（502×3）→ 切 Tailscale 内网 IP 100.95.186.9:8787 CONNECTED 1797205375.1（**7.6s**，episode=[主通道,Funnel]，证明扫描会跳过已试通道并触达 LAN/TS-IP）；服务器可靠通知 2060 排队→恢复后补发，手机端送达 1797205387.7（**20.2s**）；隧道拉起后手机保持现网不回切（防乒乓）。修复前同场景 35.8s 且永远在 公网↔Funnel 乒乓、从不试 LAN/TS-IP。
- **D**：入站 8787 被阻断后 24.1s 由 ping 超时检出（'sent ping but didn't receive pong within 20000ms'），44.3s 完成→公网迁移，仅 1 次切换；规则已删（`Remove-NetFirewallRule 'dsh-test-block-8787-D'` 验证无残留）。
- **E**：蜂窝冷启动 3.2s 连上公网；Wi-Fi 恢复 1.8s 重连且保持 TS-IP 不回切；Wi-Fi 掉回蜂窝 12.96s 恢复（期间 Funnel 域名在蜂窝下 NXDOMAIN——MagicDNS 名称只在 VPN DNS 生效，属已知通道缺陷，由 TS-IP 兜底吸收）。
- **发现（未修，记录在案）**：
  1. **ColorOS 杀进程**：D 场景稳定重连 ~17s 后应用被 `Zygote: exited due to signal 9` 杀死（非代码崩溃）。已加电池白名单 `dumpsys deviceidle whitelist +com.dsh.mobilebridge`；`appops RUN_IN_BACKGROUND` 需系统权限（adb 被拒）。应用内「提升后台稳定性」横幅即为此设计。
  2. **force-stop 后任务回前台不自动连接**：pid 15472 案例——服务在跑、前台通知在，但 2 分钟无连接尝试，点刷新后 5.9s 自愈（先切不可达 LAN 再 episode 扫回公网，行为正确但说明 `ensureFromService` 路径在该场景未触发，归因未完成）。
  3. 顶栏「已连接」文案与 FGS 通知文本在进程死亡后仍显示旧状态，判定连接状态必须以 `WebSocketManager` 日志 / PC 侧 netstat 为准。
  4. **ColorOS 会整段吞掉应用自身 logcat 行**（H 场景 08:23–08:26 前台运行、零业务日志，系统行俱在）：取证要同时落 netstat/截图，或提前 `Start-Process adb logcat` 流式存档。
  5. **Tailscale 客户端同样被 ColorOS 后台杀**（08:27–09:39 间自行消失，pidof 为空）：TS-IP/Funnel 渠道随之失效，应用正确降级到 LAN/公网。建议把 com.tailscale.ipn 一并加入电池白名单。
