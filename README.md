<p align="center">
  <b>简体中文</b> · <a href="README.en.md">English</a> · <a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <img src="logo.png" alt="DSH Mobile Agent 标志" width="96">
</p>

<p align="center">
  <b>DSH Mobile Agent</b>：让 AI Agent 真正接管你的安卓手机——教一次，它就会自己操作。
</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases/latest"><img alt="Android 10+" src="https://img.shields.io/badge/Android-10%2B-4B67B4?style=flat-square&logo=android&logoColor=white&labelColor=2B3245"></a>
  <a href="https://nodejs.org"><img alt="Node v22+" src="https://img.shields.io/badge/Node-v22%2B-4B67B4?style=flat-square&logo=node.js&logoColor=white&labelColor=2B3245"></a>
  <a href="./LICENSE"><img alt="许可证 Apache-2.0" src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-Apache--2.0-4B67B4?style=flat-square&labelColor=2B3245"></a>
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases"><img alt="版本" src="https://img.shields.io/github/v/release/msz-legend/dsh-mobile-agent?style=flat-square&color=4B67B4&labelColor=2B3245"></a>
</p>

<p align="center">
  <sub>本项目是 <b>DSH Desktop 的插件</b>，不是独立 App：DSH Desktop 的 Web 界面只监听 <code>127.0.0.1</code>，手机无法直连。插件在电脑与手机之间架一道<b>边缘网关</b>——手机经它加载的仍是桌面同一份 Web UI（同源 WebSocket、同源 RPC、流式输出原样复用），功能零残缺，也不用维护第二套前端。在此之上，Agent 获得操作手机的能力。</sub>
</p>

<br>

<a id="download"></a>
<h3 align="center">下载安卓 APP</h3>

<p align="center">从 GitHub Releases 获取最新版 APK（Android 10+）。</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases/latest"><img alt="从 GitHub Releases 下载" src="https://img.shields.io/badge/GitHub%20Releases-%E4%B8%8B%E8%BD%BD%20APK-4B67B4?style=for-the-badge&logo=github&logoColor=white&labelColor=2B3245"></a>
</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/stargazers"><img alt="GitHub Star 数" src="https://img.shields.io/github/stars/msz-legend/dsh-mobile-agent?style=flat-square&logo=github&label=Star&color=4B67B4&labelColor=2B3245"></a>
</p>

<p align="center">
  <sub>APK 使用本项目自签名密钥，非 Google Play 上架版本；历史版本见 <a href="https://github.com/msz-legend/dsh-mobile-agent/releases">Releases</a>。插件（npm）与 APP（GitHub Releases）独立发版，版本号无需一致。</sub>
</p>

<br>

## 可以做什么

DSH Mobile Agent 由两部分组成：电脑端的边缘网关插件（本仓库）与 Android APP。运行在手机上的是 APP 的无障碍服务与前台连接服务；模型请求仍由 DSH Desktop 里你配置的模型提供方处理。

- **Agent 操作手机**：17 项原子能力（点击 / 输入 / 滑动 / 启动应用 / 返回 / 主页 / 最近任务 / 等待 UI / 读取 UI 树 / 截图 / 观察 / 设备状态 / 亮度 / 音量 / 拨号 / 短信 / 列表收集）经 Android 无障碍服务执行。电脑侧向 Agent 暴露 15 个一等原子工具（`phone_tap` … `phone_show_notification`），外加 `phone_flow` / `phone_profile` / `phone_learn` / `app_memory` / `skill_run` / `vision_locate` 与兼容别名 `phone_control` / `run_plan`；`agent_route` 用于委派前选人。
- **一次审批多步执行**：`phone_flow` 接收仅含 `intent` / `steps` / `on_failure` / `max_steps` 的计划（无控制流），单次审批内连续执行，步数默认上限 32、硬上限 64；高危能力不进入任何流程。
- **应用自主学习（AppMemory）**：录制示范 → VerifyLoop 用 UI 树、系统状态、截图取证验证 → 升级为已验证配方，同 App 同页面确定性重放（`skill_run` 直下发，不经模型）；自绘界面 / 游戏 / WebView 由视觉定位兜底，识别走当前会话引用的视觉模型。屏幕感知支持本地 OCR 与 Set-of-Marks 标注（可选）。
- **Agent 路由表**：委派子任务前由 `agent_route` 按任务关键词查表选人。出厂名单：DSH 内置 subagent · Claude Code · Codex · OpenCode · pi · Hermes · Cospan；桌面设置页可视化编辑，落盘 `<storeDir>/agent-router.json`。路由表只存「怎么接」的说明，不存凭证，也不代为执行。
- **会话级手机模式**：输入框旁开关只对当前会话生效——追加手机工具、审批倒计时降到 15 秒；状态落盘 `<storeDir>/phone-mode.json`，双端经 SSE 同步，子代理不继承。
- **个人智能体（Personal Agent）**：独立于会话级手机模式的常驻事件自动化。Android 通知 / 屏幕 / 电池与网络事件经 Outbox 可靠上行，进入本机 SQLite 事件库，由规则 v2 匹配后触发通知、单轮模型任务、确定性工作流或受控工具动作；新规则默认 shadow 试运行、自动化授权显式授予、写操作 fail-closed 审批，全过程留审计链与记忆。详见下文「个人智能体」。
- **随时随地接入**：主公网（Cloudflare 快速 / 命名隧道）、备用公网（SakuraFrp TCP + 自动 HTTPS）、Tailscale、局域网按序自动回切；Wi-Fi ↔ 蜂窝切换秒级完成，PC 地址变化主动广播；QUIC 被管制时自动降级 http2，健康看护卡死自动重启。
- **通知直达**：审批请求、会话完成、需要澄清经控制通道直推已配对 APP 的系统通知栏，点通知直达对应会话。无需配置任何第三方推送服务。

当前边界：拨号与短信只在 APP 侧实现，没有对应的电脑工具，也不会进入自动放行与流程执行；支付、密码、通讯录等敏感页被列入禁学区，不截图、不落盘、不进 AppMemory；手机模式只对当前会话生效，子代理不继承。

## 截图

<p align="center">
  <img src="docs/screenshots/01-home.png" width="170" alt="手机端主页">
  <img src="docs/screenshots/06-m-pairing.png" width="170" alt="扫码配对">
  <img src="docs/screenshots/07-m-streaming.png" width="170" alt="手机端流式执行">
  <img src="docs/screenshots/08-m-approval.png" width="170" alt="手机端审批卡">
</p>

<p align="center">
  <img src="docs/screenshots/09-desktop-bridge-settings.png" width="480" alt="桌面设置页：配对码与设备管理">
</p>

## 连接可靠性（现状）

连接是本项目持续投入的重心：手机要随时够得着，断了要自己愈合。以下是连接层的现状与真机实测结果（OPPO / 华为，2026-12，完整测试矩阵见 [docs/reconnect-test-matrix.md](./docs/reconnect-test-matrix.md)）。

- **四渠道并行，自动择优**：局域网直连、主公网（Cloudflare 命名 / 快速隧道）、备用公网（SakuraFrp）、Tailscale。连接与故障时手机端按可达性扫描评估，无需人工干预。
- **故障期 failover 有记账**：一轮故障内所有试过的通道都被记录，后续扫描跳过——可达通道不再被不可达通道乒乓饿死；恢复后保持当前通道不回切，避免二次抖动。
- **网络变更秒级响应**：Wi-Fi ↔ 蜂窝互切、VPN 上/下线等系统网络事件即时触发重连，不等心跳超时。
- **热启不断线**：后台冻结、息屏瞬断、通道容灾不再让回前台时整页刷新——页面保留当前会话；连接真死时回前台即时探测、跳过退避一次重连到位；WebView 渲染进程与宿主同优先级钉住（Android 11+），杜绝「进程活着、页面被回收」。
- **隧道看门狗**：cloudflared 服务被异常停止 ≤60s 自动拉起；「隧道故障 / 已恢复」通知走可靠队列——断线期间暂存、重连后补发、按通知 id 去重，不误报不漏报。
- **入站防火墙守卫**：设置页一键检出并移除第三方软件对服务端口静默添加的入站阻断规则（真实事故驱动的回归场景）。
- **实测重连时间**：局域网恢复 1–2s；蜂窝冷启动到公网 3.2s；隧道服务被停 7.6s 切到可达渠道、可靠通知 20s 内送达；入站被阻断 44s 完成公网迁移且单次切换无风暴；手机侧 Tailscale 断联 / 重连 1–2s。
- **已知边界**：国产 ROM 激进后台管理会杀 APP 与 Tailscale 进程（ColorOS 实测 signal 9），两者都需加入电池白名单，APP 内置引导横幅；Tailscale MagicDNS 域名在蜂窝网络下无法解析，由 IP 直连兜底；进程死亡后顶栏状态文案可能短暂滞后，以服务端连接状态为准。

## 安装

安装要求：电脑端 Node.js ≥ 22 与 DSH Desktop ≥ 0.2.3；手机端 Android 10 及以上。公网隧道工具（cloudflared / frpc / Tailscale）与 Android 构建工具（JDK 21 + Android SDK 35）均为可选，按需准备。

1. **安装插件**：任选一种装法，装完重启 DSH Desktop——

   从 npm 安装（免构建授权，推荐）：

   ```sh
   dsh plugin --profile desktop add dsh-mobile-agent
   ```

   刚发布的版本 pnpm 会等满 24 小时才解析到（`minimumReleaseAge`），要立刻装就在 profile 的 `pnpm-workspace.yaml` 里加一行 `minimumReleaseAgeExclude: dsh-mobile-agent@<版本>`。

   从源码安装：先装运行依赖，再向 DSH Desktop 注册插件目录——

   ```sh
   node scripts/install-deps.mjs              # Windows 可双击 scripts\install-deps.bat
   node scripts/install-deps.mjs --check-only # 只检查不改动
   ```

   ```text
   plugin_manager action=install_bundle target=<本仓库绝对路径>
   ```

   「plugin_manager …」是在 DSH Desktop 对话里让 Agent 执行的**工具调用**，不是终端命令。

   运行只依赖 `ws`、`qrcode` 与 `yaml`；插件以 `cordis.patch.yml` 追加一行配置的方式接入宿主，不覆写已有配置。重启后边缘网关自动拉起（默认 `tunnelEnabled: false`，先走局域网）。

2. **查看绑定密码**：桌面 **设置 → DSH Mobile Agent**，可复制或重新生成。
3. **连接手机**：手机浏览器打开访问地址，输入绑定密码即完成绑定，长期免登录；或安装上面的 APP，在设置页点「扫码连接」扫桌面生成的 `dshmobile://pair/` 二维码。APP 首次使用需勾选知情同意，并**手动开启无障碍服务**（系统不允许程序代开）。

## 配置

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-agent'
  config:
    enabled: true
    edgeHost: '127.0.0.1'        # 'auto' 自动选 LAN + loopback
    edgePort: 8787
    publicBase: ''               # 主公网地址；留空自动探测
    backupPublicBase: ''         # 备用公网地址（SakuraFrp/TCP+自动HTTPS）
    tunnelEnabled: false
    tunnelMode: 'quick'          # quick | token | sakura
    enableLan: true
    maxDevices: 5                # APP 1 台 + Web 3 台
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true   # 手机模式会话自动降到 5s
    storeDir: ''                 # 默认 ~/.dsh/dsh-mobile-bridge
```

`id` 是插件身份（路由前缀、状态目录都跟着它），升级时不要改；`name` 是被加载的包名，npm 安装时为 `dsh-mobile-agent`。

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

1. **建隧道**：在 https://www.natfrp.com/tunnel/ 创建 TCP 隧道（不要选 HTTP 建站隧道），本地地址 `127.0.0.1`、端口 `8787`，远程端口留空由系统分配，自动 HTTPS 选「自动」。
2. **绑子域**：在 https://www.natfrp.com/tunnel/domain/ 申请 Hash 前缀并绑定该隧道，得到形如 `https://api.<你的Hash前缀>.nyat.app:<远程端口>` 的地址。
3. **本机启动 frpc**：从 https://www.natfrp.com/tunnel/download 下载，用面板访问密钥运行：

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

桌面 **设置 → DSH Mobile Agent → Agent 路由表（委派前选人）** 可视化编辑，落盘 `<storeDir>/agent-router.json`。会话 Agent 在委派前调用 `agent_route` 查询：规则按任务关键词选首选，首选停用则退备选，未命中走兜底。

- **出厂名单**：DSH 内置 subagent · Claude Code · Codex · OpenCode · pi · Hermes · Cospan（跨 harness 统一派活入口，八目标 `cospan ask --to <target>`）。
- **扩展**：新增 Agent 填名称、接入方式（`builtin` / `cli` / `custom`）、说明与关键词；再配关键词 → 首选/备选规则。支持启停、删除、试路由、恢复出厂默认。
- **生效**：保存后 `agent_route` 下次查询即读新表。路由表只存「怎么接」的说明（如 `claude -p "{task}"`），不存凭证，本插件只做建议、不代为执行 CLI。

### 审批通知

审批请求 / 会话完成 / 需要澄清经控制通道**直推 Android APP** 系统通知栏，点通知直达对应会话。无需配置任何第三方服务。

> v0.8.2 起已移除 ntfy / Bark / 企业微信 / 飞书 / 钉钉 / Webhook 外部推送。

## 个人智能体

个人智能体是随插件启动的本地常驻管道（事件 → 持久化 → 规则 → 授权 → 模型 / 工具 → 审计 → 记忆），与「会话级手机模式」的对话内操作相互独立。新规则默认 shadow 模式，只记决策不执行副作用；要真正自动化，需在授权表显式授予对应工具与风险级别，写操作一律 fail-closed 审批。

- **手机端入口**：在系统设置里开启「通知使用权」与「无障碍服务」，并把 APP 加入电池白名单；通知正文默认只上报元数据，仅包名白名单保留正文（默认 `com.coloros.alarmclock,com.dsh.mobilebridge`）。APP 的「个人智能体」原生页可查看通知使用权与 WebSocket 状态，直接审批或取消运行。事件经落盘 Outbox 发送、收到 ACK 后清理，断线重连续传。
- **管理台**：电脑本机访问 `http://127.0.0.1:<DSH Web 端口>/plugins/dsh-mobile-bridge/personal-agent/`（仅 loopback；页面与 `/personal-agent/*` JSON 端点均不对外暴露），可管理规则与版本回滚、试运行与事件回放、待审批与收件箱、记忆、技能、运行时间线、成本与诊断导出，以及 kill switch。
- **数据与保留**：事件、决策、运行与记忆存于 `<storeDir>/personal-agent.sqlite`，超长模型输出落成 `<storeDir>/artifacts`；事件与已结束运行默认保留 14 天，Episode 记忆 90 天，事件表上限 50000 条。连接器凭据可选 AES-256-GCM 加密库（scrypt 派生密钥，口令由环境变量注入）。
- **连接器**：入站 webhook（HMAC 验真、仅本机端口）、出站 HTTPS 公网 webhook、只读 HTTPS GET 轮询、ICS 日历轮询、只读 IMAP 邮件（仅头部，正文与附件不落盘）、Telegram 只读入站（出站默认关闭），以及通过环境变量配置的 MCP stdio 服务。
- **安全边界**：规则模板与模型上下文中的不可信正文统一转义；全局速率上限与事件去抖抑制风暴；高危动作仍走现有审批黑名单，不自动放行。规则触发的自动化不等于会话级手机模式，子任务也不会继承会话权限。

常用环境变量（完整清单见 [docs/design/IMPLEMENTATION-STATUS-PERSONAL-AGENT.md](./docs/design/IMPLEMENTATION-STATUS-PERSONAL-AGENT.md)）：

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `DSH_PERSONAL_AGENT_CONTENT_PACKAGES` | `com.coloros.alarmclock,com.dsh.mobilebridge` | 允许保留通知正文的包名白名单 |
| `DSH_PERSONAL_AGENT_WEBHOOK_SECRET` | 空 | 入站 webhook 的 HMAC 密钥，留空则关闭 |
| `DSH_PERSONAL_AGENT_SECRETS_VAULT` | 空 | AES-256-GCM 加密凭据库路径，口令取 `DSH_PERSONAL_AGENT_SECRETS_PASSPHRASE` |
| `DSH_PERSONAL_AGENT_RATE_LIMIT_PER_MINUTE` | 60 | 规则动作全局速率上限（0 关闭） |
| `DSH_PERSONAL_AGENT_DEBOUNCE_WINDOW_MS` | 0 | 连发事件去抖窗口（毫秒） |
| `DSH_PERSONAL_AGENT_QUIET_HOURS` | 空 | 免打扰时段，格式 `HH:MM-HH:MM`，只静音手机推送 |

## 数据与权限

- **发送给模型的**：开启手机模式后，任务需要的屏幕文字与截图会发送给当前会话引用的模型；视觉识别使用会话的视觉模型，不依赖外部识图网关。
- **留在本地的**：令牌、绑定密码、隧道 token 只存本机 `0600` 文件，不进仓库；视觉定位截图作为 DSH 附件落盘，不拼进提示词文本；敏感页（支付 / 密码 / 通讯录等）不截图、不落盘、不进 AppMemory。
- **设备配额**：APP 1 台 + Web 3 台，共 5 台；超出时需先在桌面端撤销旧设备。
- **宿主路由准入**：插件注册的 HTTP 路由按路径向宿主声明准入档位（DSH ≥ 0.2.3 的 `webServer.register({ auth })`）——只有配对入口 `/pair*` 与 PWA 安装清单 / 图标可匿名到达，其余一律 `required`；细粒度的设备令牌与本机限定在网关与路由内继续各自把关。

## 风险提示与免责声明

- **已绑定设备等同 owner 权限**：公网暴露 ≈ 远程 shell，只绑自己的设备。
- **保护机制**：设备令牌闸门 → 绑定密码 → 按 IP 限流熔断 → 强制审批（fail-closed）。确认与拦截机制不能保证消除所有风险。
- **高危动作不自动放行**：解锁 / 关机 / 恢复出厂 / 清除数据 / 支付 / 删除 / 拨号 / 短信等双层黑名单，禁止自动放行——即使在 15 秒自动放行的手机模式下也不越过，也不进入流程执行与学习。
- **入口要自己管好**：不要把别人的域名配成默认入口；不要配明文 `http://` 公网地址，否则设备令牌可能泄露。
- **使用前做好防护**：备份重要数据，不要让 Agent 无人值守处理不可逆任务。本软件按「现状」提供，无担保与责任限制见 [LICENSE](./LICENSE)。

## 常见问题

<details>
<summary><b>重启后手机显示 Cloudflare 报错？</b></summary>
<br>

临时隧道地址变了——trycloudflare 临时地址每次重启都会重新分配。固定入口请改用 Cloudflare 命名隧道或 Tailscale。

</details>

<details>
<summary><b>SakuraFrp 创建 HTTP 隧道要求备案？</b></summary>
<br>

改用 TCP 隧道 + 自动 HTTPS + 免费 <code>*.nyat.app</code> 子域，无需备案，见上文备用公网通道步骤。

</details>

<details>
<summary><b>备用公网 reachable=false？</b></summary>
<br>

确认 frpc 进程还在且日志显示隧道启动成功，公网域名访问应返回 DSH 页面或 401，然后重新发布 <code>backupPublicBase</code>。

</details>

<details>
<summary><b>连不上？</b></summary>
<br>

确认 edge 8787 可访问、通道地址正确、已完成绑定；手机端检查无障碍服务是否开启。仍未恢复时运行 [scripts/repair-connection.ps1](./scripts/repair-connection.ps1)（用法见 [docs/repair-connection.md](./docs/repair-connection.md)），完整排查矩阵见 [docs/reconnect-test-matrix.md](./docs/reconnect-test-matrix.md)。

</details>

<details>
<summary><b>防火墙 / 第三方安全软件拦截？</b></summary>
<br>

部分安全软件会静默添加服务端口的入站阻断规则，手机会突然连不上。设置页的「入站防火墙守卫」可一键检出并移除这类规则（见上文「连接可靠性」）；确认没有这类规则仍不通，再按「连不上？」条目排查。

</details>

<details>
<summary><b>APP 构建失败？</b></summary>
<br>

确认 JDK 21 + Android SDK 35 与 <code>ANDROID_HOME</code>，然后 <code>cd android && ./gradlew assembleDebug</code>。

</details>

<details>
<summary><b>视觉定位报「模型不支持图像」？</b></summary>
<br>

在会话里切换到支持 image 输入的模型。

</details>

<details>
<summary><b>教不会某个 App？</b></summary>
<br>

敏感页（支付 / 密码 / 通讯录等）被刻意列入禁学区，属预期行为，无法通过配置绕过。

</details>

<details>
<summary><b>桌面和 APP 的手机模式开关不同步？</b></summary>
<br>

确认两端连同一 DSH 实例与会话；状态经 SSE 即时推送，15 秒内轮询对齐。

</details>

<details>
<summary><b>重启后开关还在吗？</b></summary>
<br>

在。会话开关落盘保存；换个会话就是独立开关，互不影响，子代理不继承。

</details>

<details>
<summary><b>点「应用自动学习」没反应？</b></summary>
<br>

先在侧边栏展开设置面板；窄屏下设置入口收在侧边栏里。

</details>

<details>
<summary><b>个人智能体的通知正文为什么没进来？</b></summary>
<br>

默认只上报通知元数据。需要正文的规则请把包名加入 <code>DSH_PERSONAL_AGENT_CONTENT_PACKAGES</code> 白名单；支付、密码、通讯录等敏感页仍不落盘、不进模型上下文。

</details>

<details>
<summary><b>个人智能体管理台打不开？</b></summary>
<br>

管理台只监听 <code>127.0.0.1</code>，需要从电脑浏览器打开 <code>http://127.0.0.1:&lt;DSH Web 端口&gt;/plugins/dsh-mobile-bridge/personal-agent/</code>；手机端请改用 APP 的「个人智能体」原生页。

</details>

## 从源码构建

面向开发者的最小指南见 [DEVELOPMENT.md](./DEVELOPMENT.md)：环境与依赖、插件加载与调试、运行测试、目录结构与提交检查。

构建 Android APP 需要 JDK 21 与 Android SDK 35：

```sh
cd android && ./gradlew assembleDebug
```

## 目录

| 路径 | 内容 |
| --- | --- |
| `index.js` | 插件入口：边缘网关、手机模式、工具注册与默认配置 |
| `lib/` | 通道容灾、审批桥、感知（UI 树 / OCR / Set-of-Marks）、AppMemory、Agent 路由表、个人智能体（规则 / 调度 / 执行器 / 连接器）等实现 |
| `android/` | Android APP（Kotlin）：无障碍服务、前台连接服务、通知事件服务、个人智能体原生页与可靠 Outbox |
| `locale/` | 手机绑定页文案 |
| `scripts/` | 依赖安装、连接修复等辅助脚本 |
| `test/` | 单元与集成测试 |
| `docs/` | 设计文档、个人智能体 MVP 与实现状态、发布材料与截图 |

## 参与贡献

问题反馈和改进建议提交到 [Issues](https://github.com/msz-legend/dsh-mobile-agent/issues)；改代码前请先读 [DEVELOPMENT.md](./DEVELOPMENT.md) 与 [NOTICE](./NOTICE)。

## License

本项目采用 **Apache License 2.0**（SPDX：`Apache-2.0`，详见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)）。可自由使用、修改和分发，包括商用；分发时需保留许可证与 NOTICE，修改文件需标注变更。

<br>

<p align="center">
  <b>让 AI 学会操作你的手机，而不是只会聊天。</b> ⭐ <a href="https://github.com/msz-legend/dsh-mobile-agent">Star 一下</a>
</p>

<p align="center">
  <sub>Issues / Discussions：<https://github.com/msz-legend/dsh-mobile-agent></sub>
</p>
