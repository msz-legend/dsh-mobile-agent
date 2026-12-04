<div align="center">

<img src="logo.png" width="88" alt="DSH Mobile Agent logo" />

# DSH Mobile Agent

**让 AI Agent 真正接管你的安卓手机——教一次，它就会自己操作。**

<img alt="Apache License 2.0" src="https://img.shields.io/badge/license-Apache%202.0-blue" />
<img alt="Node 22+" src="https://img.shields.io/badge/node-v22-blue" />
<img alt="DSH 0.1.0+" src="https://img.shields.io/badge/dsh-v0.1.0-blue" />
<img alt="Android" src="https://img.shields.io/badge/Android-10-blue" />

[English](./README.en.md) · [日本語](./README.ja.md) · 中文

</div>

---

## 📥 下载安卓 APP（v0.8.3 正式签名版）

**[⬇️ 点击下载 APK 安装包](https://github.com/msz-legend/dsh-mobile-agent/releases/download/v0.8.3/dsh-mobile-agent-v0.8.3.apk)**（Android 10+，14 MB）

安装步骤：
1. 用手机下载上面的 APK 并点击安装；系统提示「未知来源」时选择**允许**（首次安装需在设置里开启「安装未知应用」权限）。
2. 打开 APP，勾选知情同意，并**手动开启无障碍服务**（系统不允许程序代开）。
3. 在电脑 DSH → 设置 → DSH Mobile Agent 获取绑定密码或扫码，完成配对即可使用。

> 全部历史版本与校验信息见 [Releases](https://github.com/msz-legend/dsh-mobile-agent/releases)。APK 使用本项目自签名密钥，非 Google Play 上架版本。

---

> 🤖 **Agent 操作手机**：16 项原子能力 + 规划执行 + 强制人工审批，让 DSH 的 AI 安全地点亮你的手机屏幕。
> 🧠 **教一次就会**：录制式示范 → 校验 → 复用，Agent 自己沉淀每个 App 的操作配方。
> 🔐 **安全可控**：每一条操作都要经过你的确认，高危动作永不允许自动放行。
> 🆕 **v0.8.3**：换网秒级重连——Wi-Fi ↔ 蜂窝切换/回切不再等 30s+，同网段自动直连；cloudflared QUIC 被掐断时自动降级 http2；PC 网络变化主动推 `channels_changed`；审批/任务通知改为 APP 系统通知直达（移除 ntfy/Bark/企微/飞书/钉钉/Webhook 外部推送）；断连等待态重做（呼吸 Logo + 进度条 + 会话卡片兜底页）。

如果这个项目对你有帮助，欢迎点一个 ⭐ **[Star](https://github.com/msz-legend/dsh-mobile-agent)**——这是作者持续维护的最大动力。

---


## ✨ 为什么是 DSH Mobile Agent

DSH Desktop 的 Web 界面只监听 `127.0.0.1`，手机无法直接访问。本项目在两者之间架一道**边缘网关（edge）**：手机经它加载的仍是桌面同一份 Web UI（同源 WebSocket、同源 RPC、流式输出全部原样复用）——**功能零残缺，也不用维护第二套前端**。在此之上，它把 DSH 的 Agent 从「只会打字」升级为「会操作你的手机」：

### 🤖 Agent 操作手机
- **16 项原子能力 + 规划执行**：点击 / 输入 / 滑动 / 启动应用 / 返回 / 返回主页 / 最近任务 / 等待 UI / UI 树读取 / 截图 / 设备状态 / 亮度 / 音量 / 拨号 / 短信 / 系统通知……由 Android 无障碍服务执行；复杂任务交给 `run_plan` 编排多步执行。
- **6 个 Agent 工具**：`phone_profile`（能力画像）/ `phone_control`（原子操作 + 规划）/ `run_plan` / `app_memory`（配方读写）/ `phone_learn`（录制与校验）/ `vision_locate`（视觉定位），均通过 MCP 工具注册对 DSH Agent 可见。
- **强制人工审批闸门**：每条操作先在电脑弹出确认卡（用途 / 风险 / 选项一目了然），可选「仅本次 / 始终允许 / 拒绝」；超时与离线一律 fail-closed。
- **AI 控制手机模式（会话级）**：对话输入框旁一个开关，只对**当前会话**生效——Agent 立即切换为「所有任务走手机控制通道」，审批倒计时降到 5 秒，流畅不卡顿。换个会话就是另一份独立开关，互不影响；子代理/派生会话不继承。
- **状态持久化与双端同步**：开关写入 `~/.dsh/dsh-mobile-bridge/phone-mode.json`，重启 DSH 后仍保留；桌面与 APP 通过 SSE `/events` 的 `phone-mode` 事件实时同步状态灯，另有 15 秒轮询兜底。
- **会话身份来自宿主**：开关与审批都以宿主 `agent.id` 为会话 ID，不再接受模型自填 `sessionId`，避免跨会话越权。

### 🧠 应用自主学习（AppMemory）
- **录制式示范**：你手动操作一遍，Agent 记录每一步（目标控件 / 动作 / 页面指纹）。
- **VerifyLoop 校验**：用宿主侧证据（UI 树、系统状态、截图）验证动作是否真的生效，杜绝「模型自以为成功」。
- **配方沉淀与复用**：校验通过后升级为「已验证配方」，下次遇到同一个 App、同一个页面直接复用——**教一次，以后都会**。
- **视觉兜底**：无语义的自绘界面 / 游戏 / WebView 用视觉定位补位，坐标可归一化；识别走**当前会话引用的视觉模型**，不依赖任何外部识图网关。

> 这套「宿主取证 + 混合感知 + 配方记忆」的思路与 2026 年的 Coati 论文同构（AndroidWorld 116 项任务 86.5% 成功率）。

### 📱 Android APP 顶栏
- **两维状态灯**：左上角圆点 + 文案同时表达「连接状态 × 可操作状态」，例如「已连接 · 可操作手机」/「已连接 · 无障碍未开启」/「正在重新连接…」，不再只显示一个笼统的「已连接」。
- **无障碍提示**：无障碍未开启时黄色 banner 直接给「点这里去开启」入口；右上角不再有扩展菜单，设置页常驻 Star / issue 入口。

### 💬 Star 与反馈入口
- **欢迎卡节奏**：首次安装展示 1 次；若未点 Star，第 3 天再补展示 1 次，之后不再打扰；点 Star 或「不再提醒」立即停止。
- **配置页常驻入口**：Mobile Agent 设置页顶部常驻「★ 点个 Star」与「提个 issue」链接（点击走 DmbNative / 系统浏览器，失败有可见提示），可一键折叠隐藏。

### 🌐 随时随地接入
- **多通道容灾**：主公网通道（Cloudflare 命名隧道 / 已配置公网入口）、可选备用公网通道（`backupPublicBase`，例如 SakuraFrp TCP + 自动 HTTPS）、可选 Tailscale、局域网。失败时按主通道 → 备用公网 → Tailscale → 局域网的顺序回切，恢复后自动回主通道。
- **备用公网只需发布地址**：frpc 由用户自己独立运行，插件不托管隧道进程，只负责把 `backupPublicBase` 暴露给 Android APP 做通道切换。
- **换网秒级重连**：Wi-Fi ↔ 4G/5G 切换、Wi-Fi 恢复回切局域网均在秒级完成（网络状态回调 + 实时重选路，不再靠 40s 心跳超时兜底）；PC 侧 LAN 地址 / 隧道地址变化时主动广播 `channels_changed`，手机立即重拉通道，不用等旧连接死掉。
- **隧道自愈**：cloudflared 走 QUIC 遇运营商 UDP 管制 / WARP 接管时自动降级 `--protocol http2`（TCP 443），隧道不再反复重连；健康看护周期探测公网可达性，卡死自动重启。
- **移动网络**：Wi-Fi ↔ 4G/5G 切换由 `NetworkMonitor` 触发 WS + SSE 立即重连，心跳 20s，纯流量可用。
- **多端**：手机浏览器 / PWA 输绑定密码即用；Android APP 扫码配对；APP 1 台 + Web 3 台配额。
- **审批直达 APP**：审批请求、会话完成、需要澄清等通知经控制通道直推 Android APP 系统通知栏，点通知即可在手机上处理。

---

## 🚀 快速开始（开箱即用）

### 1. 环境要求

| 项目 | 要求 | 用途 |
|---|---|---|
| Node.js | **≥ 22** | 插件宿主运行时 |
| DSH Desktop | **≥ 0.1.0** | 插件宿主 |
| npm / pnpm | 任一 | 安装依赖（脚本自动识别） |
| cloudflared / frpc / Tailscale | 可选 | 公网隧道（按需） |
| JDK 21 + Android SDK 35 | 可选 | 仅构建 Android APP 时需要 |

### 2. 安装依赖（缺依赖时脚本兜底）

运行只依赖 `ws` 与 `qrcode` 两个 npm 包。在仓库根目录执行：

```sh
node scripts/install-deps.mjs        # Windows 可双击 scripts\install-deps.bat
node scripts/install-deps.mjs --check-only   # 只检查不改动
```

脚本自动检查 Node 版本与依赖，缺失时调用检测到的包管理器安装；cloudflared / frpc / Tailscale 只提示不强装。手工等价：`npm install ws qrcode`。

### 3. 安装插件

```
plugin_manager action=install_bundle target=<本目录绝对路径>
```

重启 Desktop，边缘网关自动拉起（默认 `tunnelEnabled: false`，先走局域网）。

### 4. 绑定手机

1. 桌面 **设置 → DSH Mobile Agent** 查看绑定密码（可复制 / 重新生成）。
2. 手机浏览器打开访问地址，输入绑定密码即完成绑定，长期免登录。
3. Android APP：设置页点「扫码连接」，扫 PC 生成的 `dshmobile://pair/` 二维码一键配对；首次需勾选知情同意并手动开启无障碍服务（系统不允许程序代开）。

---

## ⚙️ 配置

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-bridge'
  config:
    enabled: true
    edgeHost: '127.0.0.1'        # 'auto' 自动选 LAN + loopback
    edgePort: 8787
    publicBase: ''               # 主公网地址；留空自动探测
    backupPublicBase: ''         # 备用公网地址；SakuraFrp/TCP+自动HTTPS 的 https://域名:端口
    tunnelEnabled: false
    tunnelMode: 'quick'          # quick | token | sakura
    enableLan: true
    maxDevices: 5
    maxAppDevices: 1
    maxWebDevices: 3
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true   # 开启手机模式的会话里自动降到 5s
    # 会话级开关落盘 <storeDir>/phone-mode.json；Star 卡节奏落盘 <storeDir>/onboarding.json
    storeDir: ''                 # 默认 ~/.dsh/dsh-mobile-bridge
```

### 公网地址（`publicBase`）怎么填

`publicBase` 是**你自己电脑**的入口地址，不是公共中继。请按场景选择；下面的示例域名只用于说明格式，务必替换成自己的地址。

| 场景 | `tunnelMode` | `publicBase` 示例 | 说明 |
| --- | --- | --- | --- |
| 同 WiFi / 本机 | `quick`（可关闭隧道） | `''` | 留空自动探测 LAN/loopback |
| 临时公网 | `quick` | `''` | 启动后从桌面「设置 → DSH Mobile Agent」读取随机 `*.trycloudflare.com` 地址 |
| 固定域名 | `token` | `https://dsh.example.com` | 自己的 Cloudflare 命名隧道 Public Hostname；`tunnelToken` 只存本机 |
| Tailscale 私网 | — | `https://<machine>.<tailnet>.ts.net` | 自己的 tailnet 固定地址 |
| SakuraFrp 主通道（旧方式） | `sakura` | `''` 或自己的域名 | 留空自动识别节点地址 |
| 独立 frpc 备用通道（推荐） | — | `https://<你的子域>:<远程端口>` | 填到 `backupPublicBase`，frpc 自己运行；不要把此地址写成 `publicBase` |

### 备用公网通道（SakuraFrp + frpc + 自动 HTTPS）

备用通道用于在 Cloudflare 主通道不可达时兜底。推荐 **TCP 隧道 + 自动 HTTPS + 免费 `*.nyat.app` 子域**：不需要备案，手机端拿到的是标准 HTTPS/WSS，不用改 Android 代码。

> 下面示例中的域名、隧道 ID、访问密钥都必须换成你自己的。不要把别人的地址或密钥写进配置——那等于把 owner 级控制权交给别人。

1. **SakuraFrp 面板建隧道**

   进入 `https://www.natfrp.com/tunnel/` → 创建隧道：

   | 字段 | 填写 |
   |---|---|
   | 节点 | 选一个可用的免费/免备案节点 |
   | 类型 | **TCP 隧道**（不要选 HTTP 建站隧道，后者会要求备案） |
   | 隧道名 | 只用字母、数字、下划线，例如 `dsh_mobile_backup` |
   | 本地地址 | `127.0.0.1` |
   | 本地端口 | `8787` |
   | 远程端口 | 留空让系统分配，记下分配的端口 |
   | 自动 HTTPS | 选 **自动** |

2. **绑定免费子域**

   进入 `https://www.natfrp.com/tunnel/domain/`：

   - 先申请平台的 Hash 前缀，例如 `*.abcd1234.nyat.app`。
   - 新增绑定，前缀从平台允许的下拉项里选一个，例如 `api`、`panel`、`www`。
   - 目标隧道选第 1 步创建的 TCP 隧道。
   - 得到形如 `https://api.<你的Hash前缀>.nyat.app:<远程端口>` 的公网地址。

3. **本机启动 frpc**

   从 `https://www.natfrp.com/tunnel/download` 下载 frpc，放到固定目录，例如 `C:\Users\Administrator\Documents\SakuraFrp\frpc.exe`。面板“访问密钥”里复制 token，然后运行：

   ```powershell
   & "C:\Users\Administrator\Documents\SakuraFrp\frpc.exe" `
     -f "<你的访问密钥>:<你的隧道ID>" `
     --disable_log_color -n
   ```

   日志出现“TCP 隧道启动成功”和“使用 >>你的域名:端口<< 连接你的隧道”即可。frpc 是独立进程，不随 Desktop 自动启动；电脑重启后需要重新启动它。

4. **把地址发布给插件**

   有两种方式，任选其一：

   - 配置方式：在插件配置里填 `backupPublicBase: 'https://<你的子域>:<远程端口>'`，然后重启 Desktop。
   - 运行期方式：从已登录的 DSH Web 同源环境调用：

     ```sh
     POST /plugins/dsh-mobile-bridge/backup-public/pin
     Content-Type: application/json

     {"backupPublicBase":"https://<你的子域>:<远程端口>"}
     ```

5. **验证**

   - `GET /plugins/dsh-mobile-bridge/backup-public.json`：`reachable` 应为 `true`。
   - `GET /plugins/dsh-mobile-bridge/channels.json`：通道列表里应出现 `public-backup`。
   - Android APP 顶栏点击通道 chip，可手动切到“备用公网”；主通道失败时也会自动切过去，恢复后自动回切。
   - 手机端必须仍使用自己的绑定密码/设备令牌，不要复用任何示例密码。

- 不要把别人的域名写成默认值或样例：指向别人的实例会导致手机连不上（没有对方的绑定密码）；若对方分享了密码，则等于把 owner 级控制权交出去。
- 实际地址以桌面 **设置 → DSH Mobile Agent** 显示为准；`dsh.example.com` 只是占位示例，不代表任何真实服务。
- `tunnelToken`、绑定密码、设备令牌只存本机 `0600` 文件，不要提交到仓库。

### 审批通知怎么收

审批请求 / 会话完成 / 需要澄清的通知经控制通道**直推 Android APP**，在系统通知栏展示；点通知直达对应会话，审批卡上可直接放行/拒绝。无需配置任何第三方服务。

> 历史版本曾内置 ntfy / Bark / 企业微信 / 飞书 / 钉钉 / Webhook 外部推送通道，v0.8.2 起已移除：配对 APP 在线即可收到通知，链路更短、无需暴露额外凭据。

---

## 🔐 安全设计

- 已绑定设备等同 **owner 权限**；公网暴露 ≈ 远程 shell，只绑自己的设备。
- 四道防线：设备令牌闸门 → 绑定密码 → 按 IP 限流熔断 → 强制审批（fail-closed）。
- **高危动作**（解锁 / 关机 / 恢复出厂 / 清除数据 / 支付 / 删除等）双层黑名单，禁止自动放行——即使在 5 秒自动放行的手机模式下也绝不越过。
- 令牌、密码、隧道 token 只存本机 `0600` 文件，不进仓库。
- 备用公网通道推荐使用 TCP + 自动 HTTPS + `*.nyat.app` 子域；不要为了方便把 `backupPublicBase` 配成明文 `http://` 公网地址，否则设备令牌可能在传输中泄露。
- SakuraFrp 访问密钥只在本机使用，不要写进 README、issue 或聊天记录。
- 视觉定位的截图会作为 DSH 附件落盘；不涉及 stdio 边界、绝不拼进提示词文本。

---

## ❓ FAQ

- **重启后手机显示 Cloudflare 报错**：临时隧道地址变了，改用固定入口（命名隧道 / Tailscale）。
- **SakuraFrp 创建 HTTP 建站隧道要求备案**：改用 TCP 隧道 + 自动 HTTPS + 免费 `*.nyat.app` 子域，按上文“备用公网通道”配置。
- **备用公网 `reachable=false`**：先确认 frpc 进程还在、日志显示隧道启动成功，再用公网域名访问应返回 DSH 页面或 401；都正常后重新发布 `backupPublicBase`。
- **连不上**：确认 edge 8787 可访问、通道地址正确、已绑定；手机端看无障碍服务是否开启。
- **APP 构建失败**：确认 JDK 21 + SDK 35 与 `ANDROID_HOME`，用 `cd android && ./gradlew assembleDebug`。
- **视觉定位报错「模型不支持图像」**：在会话里切换到支持 image 输入的模型。
- **教不会某个 App**：敏感页（支付 / 密码 / 通讯录等）被刻意列入禁学区，属预期行为。
- **桌面和 APP 开关不同步**：确认两端连的是同一 DSH 实例与同一会话；SSE 事件会即时推送，15 秒内也会轮询对齐。
- **重启后开关还在吗**：会，会话开关落盘保存；换会话则是独立开关。
- **点「应用自动学习」没反应**：先在侧边栏展开设置面板；窄屏下设置入口收在侧边栏里。

---

## 📂 目录结构

```
index.js / client.js        宿主入口 / 浏览器半身
lib/                        边缘网关、控制面、审批、会话级开关(phone-mode-store)、Star 节奏(star-cadence)、学习、视觉桥接等
locale/{en,zh}.json         多语言文案
android/                    Android 瘦客户端（Gradle wrapper + Kotlin）
scripts/install-deps.mjs    依赖安装 / 检查脚本
test/                       Node 单元测试
```

---

## 📄 License

本项目采用 **Apache License 2.0**（SPDX：`Apache-2.0`，详见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)）。可自由使用、修改和分发，包括商用；分发时需保留许可证与 NOTICE，修改文件需标注变更。专利授权与商标限制以 LICENSE 原文为准。

---

<div align="center">

**让 AI 学会操作你的手机，而不是只会聊天。** ⭐ [Star 一下](https://github.com/msz-legend/dsh-mobile-agent)

Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-agent>

</div>
