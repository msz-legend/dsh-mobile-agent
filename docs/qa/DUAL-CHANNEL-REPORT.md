# 双通道连接（手动切换 + 自动容灾）实施与验证报告

日期：2026-11-29
分支：`local/dev-all-features-20261129`

## 1. 目标

按前序决断实施：

- 公网通道：Cloudflare 命名隧道 `https://dshmobile.dpdns.org`（已配置）
- 第二条：Tailscale（当前机器未登录，通道列表自动不含）
- 两条都配、PC 手动切换为主、断线自动容灾轮换
- 手机心跳保持 20s，不改动
- 学习入口方案 A（上一阶段已实现并提交 `4ea2ef3`）

## 2. 关键事实

- 设备 token **不绑定域名**（`lib/pairing.js` 只校验 tokenHash），同一 token 可跨通道指向同一台 PC 的 8787 网关 → 切换通道只需换 base + 重设 cookie + 重连，**不需重新配对**。
- PC 边缘网关固定 `8787`（GUI 端口每次重启变化，与网关无关）。
- 白名单机制：手机只接受 PC 下发的通道列表内的地址，拒绝任意外部地址。

## 3. 改动清单

| 端 | 文件 | 作用 |
|---|---|---|
| PC | `lib/channels.js`（新） | 组装通道列表（primary/tailscale/lan，去重去尾斜杠）+ 白名单校验 |
| PC | `lib/routes.js` | 新增 `GET /channels.json`（设备或桌面 loopback 可读）、`POST /channel/switch`（loopback-only + 白名单）；Tailscale 状态 60s 缓存 |
| PC | `lib/control-plane.js` | 新增 `switchChannel(base,label)` 向在线设备下发 `switch_channel` 帧 |
| PC | `client.js` | 设置面板「网络与推送」组新增 `ChannelCard`：列通道 + 刷新 + 「切到这条」 |
| 手机 | `lib` 对应 Kotlin：`DeviceAuthStore.kt` | 持久化通道列表 JSON 与上次容灾地址 |
| 手机 | `control/ChannelStore.kt`（新） | 通道模型、归一化、白名单、`nextFailover()` 轮换 |
| 手机 | `control/FrameCodec.kt` | 解析 `switch_channel` 帧 |
| 手机 | `control/WebSocketManager.kt` | 处理 `switch_channel`；连续失败 3 次触发容灾回调 |
| 手机 | `MainActivity.kt` | 接收切换/容灾回调、切换 base 后重连、启动时拉取 `channels.json` 落库 |
| 测试 | `test/channels.test.mjs`（新）、`test/static-contracts.test.mjs`（C22） | 通道组装/白名单单测 + 静态契约 |

## 4. 验证结果（全部实测）

- `node --check`：全部通过
- `npm test`：全绿（含 C21、C22 与 channels 4 项）
- Gradle `:app:assembleDebug`：`BUILD SUCCESSFUL`
- 插件热重载后 `GET /channels.json` → 200，返回：
  - 主通道 `https://dshmobile.dpdns.org`
  - 局域网 `http://192.168.0.109:8787`
  - Tailscale 未登录，未列入（符合预期）
- `POST /channel/switch` 白名单验证：合法 base → 200 `{"ok":true,"sent":1}`；`https://evil.com` → **400 拒绝**
- 真机 `YXDBB20902201027`（覆盖安装，保留配对与无障碍）：
  - 手机 IP `192.168.0.112`，Wi-Fi 开
  - 下发切到公网 → 日志 `switch_channel requested: https://dshmobile.dpdns.org` → `WebSocket connected: …/control`
  - 下发切到局域网 → 日志 `switch_channel requested: http://192.168.0.109:8787` → `WebSocket connected: http://192.168.0.109:8787/…/control`
  - 两次均上报 `Capability profile reported`

## 5. 局限 / 注意

- **自动容灾仅覆盖「连续重连失败」**：网络物理断开（如关 Wi-Fi 且无数据）时，系统回调会触发重连；连续 3 次失败后轮换到列表下一条。切换成功后计数清零。
- 通道列表来自 PC 的 `channels.json`，每 60s 缓存 Tailscale 状态；Tailscale 未登录时不显示该通道。
- 手动切换仅在桌面设置面板可用（loopback-only），手机端不提供任意地址输入（防钓鱼）。
- 自动容灾是"尽力而为"：所有通道都不可达时会持续按指数退避重试，无法凭空连通。
- 本次未做「手动关 Wi-Fi / 切飞行模式」的物理层容灾演练（需人工在真机操作，且会让会话断连）；逻辑链路已通过日志确认。

## 6. 当前状态

- 以上改动 **尚未提交**（工作区 dirty，13 个文件变更），安全点仍在 `4ea2ef3`。
- 未执行 `git commit`，等待你确认后再提交。
- 未推送远端。
