# DSH Mobile Agent

**让 AI Agent 真正接管你的安卓手机——教一次，它就会自己操作。**

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](./LICENSE) [![Node 22+](https://img.shields.io/badge/node-v22-blue)](https://nodejs.org) [![Android 10+](https://img.shields.io/badge/Android-10-blue)](https://github.com/msz-legend/dsh-mobile-agent/releases)

[English](./README.en.md) · [日本語](./README.ja.md) · 中文

DSH Desktop 的 Web 界面只监听 `127.0.0.1`，手机无法直连。本项目在两者之间架一道**边缘网关（edge）**：手机经它加载的仍是桌面同一份 Web UI（同源 WebSocket、同源 RPC、流式输出原样复用）——功能零残缺，也不用维护第二套前端。在此之上，Agent 获得操作手机的能力。

> 本项目是 DSH Desktop 的插件，不是独立 App。先在电脑装好 DSH Desktop，再按下面步骤安装插件、配对手机。

---

## 目录

- [下载安卓 APP](#-下载安卓-app)
- [核心能力](#-核心能力)
- [快速开始](#-快速开始)
- [配置](#️-配置)
- [安全](#-安全设计)
- [开发](#-开发)
- [FAQ](#-faq)
- [License](#-license)

---

## 📥 下载安卓 APP

**[下载 APK（v0.8.3 正式签名版）](https://github.com/msz-legend/dsh-mobile-agent/releases/download/v0.8.3/dsh-mobile-agent-v0.8.3.apk)** · Android 10+ · 14 MB · [历史版本](https://github.com/msz-legend/dsh-mobile-agent/releases)

1. 手机下载 APK 并安装；提示「未知来源」时选**允许**（首次需在设置里开启「安装未知应用」权限）。
2. 打开 APP，勾选知情同意，并**手动开启无障碍服务**（系统不允许程序代开）。
3. 在电脑 DSH → 设置 → DSH Mobile Agent 获取绑定密码或扫码，完成配对。

> APK 使用本项目自签名密钥，非 Google Play 上架版本。

---

## ✨ 核心能力

### 🤖 Agent 操作手机

- **16 项原子能力 + 规划执行**：点击 / 输入 / 滑动 / 启动应用 / 返回 / 主页 / 最近任务 / 等待 UI / UI 树读取 / 截图 / 设备状态 / 亮度 / 音量 / 拨号 / 短信 / 系统通知，由 Android 无障碍服务执行；复杂任务用 `run_plan` 编排多步。
- **Agent 工具**：`phone_profile` / `phone_control` / `run_plan` / `app_memory` / `phone_learn` / `skill_run` / `agent_route` 等，经工具注册对 DSH Agent 可见。
- **强制人工审批**：每条操作先在电脑弹确认卡（用途 / 风险 / 选项），可选「仅本次 / 始终允许 / 拒绝」；超时与离线一律 fail-closed。
- **AI 控制手机模式（会话级）**：输入框旁开关只对当前会话生效，操作审批倒计时降到 5 秒；会话间互不影响，子代理不继承。状态写入 `<storeDir>/phone-mode.json`，重启保留，双端经 SSE 同步。
- **Agent 路由表**：委派子任务前 `agent_route` 按任务关键词查表选人（内置 subagent / Claude Code / Codex / OpenCode / pi / Hermes，可增删），桌面设置页可视化编辑；只存接入说明、不存凭证，也不代为执行 CLI。详见[配置](#agent-路由表)。

### 🧠 应用自主学习（AppMemory）

- **录制式示范**：你手动操作一遍，Agent 记录每步（目标控件 / 动作 / 页面指纹）。
- **VerifyLoop 校验**：用宿主侧证据（UI 树、系统状态、截图）验证动作真的生效。
- **配方沉淀与复用**：校验通过后升级为「已验证配方」，同一 App、同一页面直接确定性重放；`skill_run` 不经模型直接下发 plan。
- **视觉兜底**：自绘界面 / 游戏 / WebView 用视觉定位补位；识别走当前会话引用的视觉模型，不依赖外部识图网关。

> 这套「宿主取证 + 混合感知 + 配方记忆」的思路与 2026 年 Coati 论文同构（AndroidWorld 116 项任务 86.5% 成功率）。

### 📱 Android APP

- **两维状态灯**：左上角圆点 + 文案同时表达「连接状态 × 可操作状态」，例如「已连接 · 可操作手机」/「已连接 · 无障碍未开启」/「正在重新连接…」。
- **无障碍提示**：未开启时黄色 banner 直接给开启入口。
- **通知直达**：审批请求、会话完成、需要澄清经控制通道直推 APP 系统通知栏，点通知即可在手机上处理。

### 🌐 随时随地接入

- **多通道容灾**：主公网通道（Cloudflare 隧道 / 自定义入口）、备用公网通道、Tailscale、局域网，按顺序自动回切。
- **换网秒级重连**：Wi-Fi ↔ 蜂窝切换秒级完成（网络状态回调 + 实时重选路）；PC 侧地址变化主动广播 `channels_changed`。
- **隧道自愈**：cloudflared 的 QUIC 被管制时自动降级 `--protocol http2`（TCP 443）；健康看护卡死自动重启。
- **多端**：手机浏览器 / PWA 输绑定密码即用；Android APP 扫码配对；APP 1 台 + Web 3 台配额。
- **Star 与反馈**：欢迎卡最多展示 2 次；设置页常驻 Star / issue 入口，可折叠。

---

## 🚀 快速开始

### 1. 环境要求

| 项目 | 要求 | 用途 |
| --- | --- | --- |
| Node.js | **≥ 22** | 插件宿主运行时 |
| DSH Desktop | **≥ 0.1.0** | 插件宿主 |
| npm / pnpm | 任一 | 安装依赖 |
| cloudflared / frpc / Tailscale | 可选 | 公网隧道 |
| JDK 21 + Android SDK 35 | 可选 | 仅构建 Android APP 时需要 |

### 2. 安装依赖

运行只依赖 `ws` 与 `qrcode`：

```sh
node scripts/install-deps.mjs              # Windows 可双击 scripts\install-deps.bat
node scripts/install-deps.mjs --check-only # 只检查不改动
```

脚本自动检查 Node 版本与依赖并按需安装；隧道工具只提示不强装。手工等价：`npm install ws qrcode`。

### 3. 安装插件

```
plugin_manager action=install_bundle target=<本目录绝对路径>
```

重启 Desktop，边缘网关自动拉起（默认 `tunnelEnabled: false`，先走局域网）。

### 4. 绑定手机

1. 桌面 **设置 → DSH Mobile Agent** 查看绑定密码（可复制 / 重新生成）。
2. 手机浏览器打开访问地址，输入绑定密码即完成绑定，长期免登录。
3. Android APP：设置页点「扫码连接」，扫 PC 生成的 `dshmobile://pair/` 二维码；首次需勾选知情同意并手动开启无障碍服务。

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
    backupPublicBase: ''         # 备用公网地址（SakuraFrp/TCP+自动HTTPS）
    tunnelEnabled: false
    tunnelMode: 'quick'          # quick | token | sakura
    enableLan: true
    maxDevices: 5
    maxAppDevices: 1
    maxWebDevices: 3
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true   # 手机模式会话自动降到 5s
    storeDir: ''                 # 默认 ~/.dsh/dsh-mobile-bridge
```

### 公网地址（`publicBase`）怎么填

`publicBase` 是**你自己电脑**的入口地址，不是公共中继。示例域名仅说明格式，务必替换成自己的。

| 场景 | `tunnelMode` | `publicBase` 示例 | 说明 |
| --- | --- | --- | --- |
| 同 WiFi / 本机 | `quick`（可关隧道） | `''` | 留空自动探测 LAN/loopback |
| 临时公网 | `quick` | `''` | 从设置页读取随机 `*.trycloudflare.com` 地址 |
| 固定域名 | `token` | `https://dsh.example.com` | 自己的 Cloudflare 命名隧道；`tunnelToken` 只存本机 |
| Tailscale 私网 | — | `https://<machine>.<tailnet>.ts.net` | 自己的 tailnet 固定地址 |
| SakuraFrp 主通道（旧方式） | `sakura` | `''` 或自己的域名 | 留空自动识别节点地址 |
| 独立 frpc 备用通道（推荐） | — | `https://<你的子域>:<远程端口>` | 填到 `backupPublicBase`，frpc 自己运行 |

### 备用公网通道（SakuraFrp + frpc + 自动 HTTPS）

主公网不可达时兜底。推荐 **TCP 隧道 + 自动 HTTPS + 免费 `*.nyat.app` 子域**：无需备案，手机端拿到标准 HTTPS/WSS。

1. **建隧道**：在 `https://www.natfrp.com/tunnel/` 创建 TCP 隧道（不要选 HTTP 建站隧道），本地地址 `127.0.0.1`、端口 `8787`，远程端口留空由系统分配，自动 HTTPS 选「自动」。
2. **绑子域**：在 `https://www.natfrp.com/tunnel/domain/` 申请 Hash 前缀并绑定该隧道，得到形如 `https://api.<你的Hash前缀>.nyat.app:<远程端口>` 的地址。
3. **本机启动 frpc**：从 `https://www.natfrp.com/tunnel/download` 下载，用面板访问密钥运行：

   ```powershell
   & "C:\path\to\frpc.exe" -f "<你的访问密钥>:<你的隧道ID>" --disable_log_color -n
   ```

   frpc 是独立进程，不随 Desktop 启动；电脑重启后需重新启动。

4. **发布地址**：配置 `backupPublicBase`，或从已登录的 DSH Web 同源环境调用：

   ```sh
   POST /plugins/dsh-mobile-bridge/backup-public/pin
   Content-Type: application/json

   {"backupPublicBase":"https://<你的子域>:<远程端口>"}
   ```

5. **验证**：`GET /plugins/dsh-mobile-bridge/backup-public.json` 的 `reachable` 应为 `true`；`GET /plugins/dsh-mobile-bridge/channels.json` 应出现 `public-backup`；APP 顶栏可手动切到「备用公网」。

> 不要把别人的域名配成默认值：指向别人的实例会导致手机连不上（没有对方的绑定密码）；若对方分享了密码，等于把 owner 级控制权交出去。

### Agent 路由表

桌面 **设置 → DSH Mobile Agent → Agent 路由表（委派前选人）** 可视化编辑，落盘 `<storeDir>/agent-router.json`。会话 Agent 在委派前调用 `agent_route` 工具查询：规则按任务关键词选首选，首选停用则退备选，未命中走兜底。

- **出厂名单**：DSH 内置 subagent · Claude Code · Codex · OpenCode · pi · Hermes。
- **扩展**：新增 Agent 填名称、接入方式（`builtin` / `cli` / `custom`）、说明与关键词；再配关键词 → 首选/备选规则。支持启停、删除、试路由、恢复出厂默认。
- **生效**：保存后 `agent_route` 下次查询即读新表。路由表只存「怎么接」的说明（如 `claude -p "{task}"`），不存凭证，本插件只做建议、不代为执行 CLI。

### 审批通知

审批请求 / 会话完成 / 需要澄清经控制通道**直推 Android APP** 系统通知栏，点通知直达对应会话。无需配置任何第三方服务。

> v0.8.2 起已移除 ntfy / Bark / 企业微信 / 飞书 / 钉钉 / Webhook 外部推送。

---

## 🔐 安全设计

- 已绑定设备等同 **owner 权限**；公网暴露 ≈ 远程 shell，只绑自己的设备。
- 四道防线：设备令牌闸门 → 绑定密码 → 按 IP 限流熔断 → 强制审批（fail-closed）。
- **高危动作**（解锁 / 关机 / 恢复出厂 / 清除数据 / 支付 / 删除等）双层黑名单，禁止自动放行——即使在 5 秒自动放行的手机模式下也不越过。
- 令牌、密码、隧道 token 只存本机 `0600` 文件，不进仓库。
- 备用通道用 TCP + 自动 HTTPS；不要配明文 `http://` 公网地址，否则设备令牌可能泄露。
- 视觉定位的截图作为 DSH 附件落盘，不拼进提示词文本。

---

## 🛠 开发

见 [DEVELOPMENT.md](./DEVELOPMENT.md)：环境、安装依赖、运行测试、插件加载与调试、Android 构建、目录结构说明。

---

## ❓ FAQ

- **重启后手机显示 Cloudflare 报错**：临时隧道地址变了，改用固定入口（命名隧道 / Tailscale）。
- **SakuraFrp 创建 HTTP 隧道要求备案**：改用 TCP 隧道 + 自动 HTTPS + 免费 `*.nyat.app` 子域。
- **备用公网 `reachable=false`**：确认 frpc 进程还在且日志显示隧道启动成功，公网域名访问应返回 DSH 页面或 401，然后重新发布 `backupPublicBase`。
- **连不上**：确认 edge 8787 可访问、通道地址正确、已绑定；手机端检查无障碍服务是否开启。
- **APP 构建失败**：确认 JDK 21 + SDK 35 与 `ANDROID_HOME`，用 `cd android && ./gradlew assembleDebug`。
- **视觉定位报「模型不支持图像」**：在会话里切换到支持 image 输入的模型。
- **教不会某个 App**：敏感页（支付 / 密码 / 通讯录等）被刻意列入禁学区，属预期行为。
- **桌面和 APP 开关不同步**：确认两端连同一 DSH 实例与会话；SSE 即时推送，15 秒内轮询对齐。
- **重启后开关还在吗**：会，会话开关落盘保存；换会话是独立开关。
- **点「应用自动学习」没反应**：先在侧边栏展开设置面板；窄屏下设置入口收在侧边栏里。

---

## 📄 License

本项目采用 **Apache License 2.0**（SPDX：`Apache-2.0`，详见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)）。可自由使用、修改和分发，包括商用；分发时需保留许可证与 NOTICE，修改文件需标注变更。

---

<div align="center">

**让 AI 学会操作你的手机，而不是只会聊天。** ⭐ [Star 一下](https://github.com/msz-legend/dsh-mobile-agent)

Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-agent>

</div>
