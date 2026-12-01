# 社区宣发文案 · 审核稿（三平台）

> 状态：**待审核**。审核通过前不会执行任何发布操作。
> 所有内容基于仓库 README / 测试报告的真实功能，未编造 star 数、下载量或用户评价。
> Coati 的 86.5% 明确标注为论文基准，非本项目成绩。

---

## 平台一：小红书（生活化种草风）

### 标题候选（三选一）
1. 🤖让 AI 帮你操作手机！
2. 📱教一次，它就会自己操作
3. 🔒AI 动手机？先问你同不同意

### 正文（可直接复制）

最近挖到一个有点东西的开源项目 👀 DSH Mobile Agent：让电脑上的 AI Agent 真的能操作你的安卓手机，而且每一步都得你点头才动手。

✨ 爽点一 · 让 AI 帮你操作手机
把操作拆成 15 项原子能力——点击、输入、滑动、启动 App、返回主页、亮度音量、拨号、短信、截图，走安卓无障碍服务执行。手机浏览器/PWA 输绑定密码就能用桌面那套 Web UI，也能装 Android 瘦客户端扫码配对。

✨ 爽点二 · 教一次就会自己操作
AppMemory：录一遍示范 → 生成操作配方 → VerifyLoop 用宿主证据校验 → 升级成「已验证配方」就能复用。视觉定位走当前会话引用的视觉模型，不经外部识图网关。思路参考 Coati 论文（其 AndroidWorld 基准 86.5%）。

✨ 爽点三 · 审批闸门很安全
每一步强制人工审批：电脑弹确认卡，选「仅本次 / 始终允许 / 拒绝」，超时直接 fail-closed。解锁、关机、支付、删除等高危动作双层黑名单禁止自动放行；令牌密码只存本机 0600。在会话的输入框旁开「AI 控制手机」，审批倒计时降到 5 秒——只影响这一个会话，其它会话照旧。

🌐 双公网通道：Cloudflare 命名隧道 + Tailscale，手动切换、失败自动容灾；Wi-Fi↔4G/5G 切换由 NetworkMonitor 触发 WS+SSE 立即重连，心跳 20s。审批还能推到 ntfy / Bark / 企业微信自建应用 / 企业微信消息推送 / 飞书 / 钉钉 / Webhook。

Node.js>=22 + DSH>=0.1.0 插件，Android 端 Kotlin（minSdk29/targetSdk35），Apache License 2.0（详见仓库 LICENSE/NOTICE）。

刚大改版：更名、三语 README、蓝底白鲸鱼+手机 logo、依赖安装脚本 🐳

想自己试试的去看 https://github.com/msz-legend/dsh-mobile-agent ，觉得有意思顺手给作者 msz-legend 点个 Star ⭐，有问题也欢迎去提～

### 话题标签
#AI工具 #开源项目 #安卓 #AI操作手机 #自动化 #效率工具 #程序员日常

### 配图排列方案（6 张）
1. **cover.png** — 封面：新版蓝底白鲸鱼+手机 logo 作主视觉，叠标题钩子「让 AI 帮你操作手机」。
2. **mobile-new.png** — 会话界面：展示手机端复用桌面 Web UI 的实际对话，对应爽点一。
3. **06-m-pairing.png** — 绑定密码页：展示输密码即用 / APP 扫码配对，讲清多端接入门槛低。
4. **07-m-streaming.png** — 流式输出：展示 Agent 执行任务的流式过程，呼应「它真的在动手」。
5. **08-m-approval.png** — 审批卡：突出「仅本次 / 始终允许 / 拒绝」，对应爽点三。
6. **13-device-profile.png** — 设备能力画像：展示原子能力与配额（1 APP + 3 Web），收尾「可放心交给它」。

---

## 平台二：TrendShift（技术社区风）

### One-line pitch
DSH Mobile Agent 让 DSH Desktop 的 AI Agent 经 edge 网关同源反代与原子 Capability，在强制人工审批下安全操作安卓手机，并内置录制式自学习与双公网通道容灾。

### 标题
DSH Mobile Agent：带人工审批闸门的安卓 Agent 操作层与 AppMemory 自学习闭环

### 正文

**它解决什么**

让桌面端的 AI Agent 真正操控安卓手机，而不是停留在「只能聊天」。手机端既能复用桌面同一套 Web UI（浏览器 / PWA 接入），也有 Android 瘦客户端 APP 承载真实设备操作。

**架构要点**

- **edge 网关同源反代**：桌面 Web UI 与手机控制通道经同源反向代理汇聚，浏览器 / PWA 无需额外配置即可接入同一套会话；请求统一走 edge 网关，避免把控制面直接暴露到公网。
- **原子 Capability + PlanRouter**：把手机操作收敛为 15 项原子能力（点击、输入、滑动、启动应用、返回主页、亮度、音量、拨号、短信、截图等），由无障碍服务执行；PlanRouter 负责把任务编排到这些原子能力上，而不是让模型直接碰设备 API。
- **AppMemory 录制-校验-复用闭环**：录制式示范 → 生成操作配方 → VerifyLoop 用宿主证据校验 → 升级为「已验证配方」后复用。视觉定位走当前会话引用的视觉模型，不经外部识图网关；论文级思路参考 Coati（AndroidWorld 基准 86.5%）。
- **人工审批闸门**：所有操作强制审批——桌面弹确认卡，可选「仅本次 / 始终允许 / 拒绝」，超时 fail-closed；高危动作（解锁、关机、支付、删除等）走双层黑名单，禁止自动放行；令牌与密码仅存本机 0600。在某个会话里打开「AI 控制手机」后，该会话的 Agent 提示词切换为全走手机控制通道，审批倒计时降到 5 秒；其它会话不受影响。
- **双通道容灾**：Cloudflare 命名隧道 + Tailscale 同时配置，支持手动切换与失败自动容灾；Wi-Fi ↔ 4G/5G 切换由 NetworkMonitor 触发 WS+SSE 立即重连，心跳 20s。审批事件可外推至 ntfy / Bark / 企业微信 / 飞书 / 钉钉 / Telegram / Webhook。

**接入与工程**

设备按 app/web 分类配额（1 APP + 3 Web）；Node.js>=22 + DSH>=0.1.0 插件，Android Kotlin（minSdk29/targetSdk35），Apache License 2.0（详见仓库 LICENSE 与 NOTICE）。项目刚完成大改版：更名 DSH Mobile Agent、三语 README、新 logo 与依赖安装脚本。

源码在 https://github.com/msz-legend/dsh-mobile-agent ，如果你也在做 Agent 操作真实设备的方向，欢迎去读读实现，觉得有价值给 msz-legend 一个 Star 就是最直接的支持。

### 配图排列方案（4 张）
1. **cover.png** — 封面主视觉（新版鲸鱼+手机 logo）+ 项目名与一句话定位，建立第一印象。
2. **13-device-profile.png** — 设备能力画像：对应「原子 Capability + 配额」，直观展示可控的操作面。
3. **08-m-approval.png** — 审批卡：对应「强制人工审批 / fail-closed / 双层黑名单」，是安全模型的核心证据。
4. **09-desktop-bridge-settings.png** — 桌面桥接设置：对应 edge 同源反代与双通道容灾配置，收尾在「怎么接进来」。

---

## 平台三：dsh 插件广场（插件介绍风）

### 标题
DSH Mobile Agent｜让桌面 Agent 安全接管你的安卓手机

### 一句话简介
一个让 DSH Desktop 的 AI Agent 通过人工审批闸门操作安卓手机，并支持录制式自主学习的 DSH 插件。

### 功能列表
- **与 DSH Desktop 深度集成**：复用桌面同一套 Web UI，手机浏览器 / PWA 输绑定密码即用；Android 瘦客户端 APP 可扫码配对。设备按 app/web 分类配额（1 APP + 3 Web）。
- **审批联动，安全可控**：所有操作强制人工审批，桌面弹确认卡，支持「仅本次 / 始终允许 / 拒绝」，超时 fail-closed；高危动作（解锁、关机、支付、删除等）双层黑名单禁止自动放行，令牌密码只存本机 0600。审批可外推至 ntfy / Bark / 企业微信 / 飞书 / 钉钉 / Telegram / Webhook。
- **Agent 真正操作手机**：15 项原子能力（点击、输入、滑动、启动应用、返回主页、亮度、音量、拨号、短信、截图等），经无障碍服务执行；「AI 控制手机」开关可让**当前会话**的任务全走手机控制通道，审批倒计时降到 5 秒。
- **应用自主学习（AppMemory）**：录制示范 → 生成操作配方 → VerifyLoop 用宿主证据校验 → 升级为「已验证配方」复用；视觉定位走当前会话引用的视觉模型，不经外部识图网关。
- **连接稳、覆盖广**：Cloudflare 命名隧道 + Tailscale 双公网通道，手动切换、失败自动容灾；Wi-Fi↔4G/5G 由 NetworkMonitor 触发 WS+SSE 立即重连，心跳 20s。
- **工程信息**：Node.js>=22 + DSH>=0.1.0 插件；Android Kotlin（minSdk29/targetSdk35）；Apache License 2.0；刚完成更名、三语 README、新 logo 与依赖安装脚本的大改版。

开源地址：https://github.com/msz-legend/dsh-mobile-agent （作者 msz-legend）。如果这款插件对你有用，去仓库点个 Star ⭐ 就是最好的鼓励，也欢迎提 issue 一起完善。

### 配图排列方案（5 张）
1. **cover.png** — 封面：新版蓝底白鲸鱼+手机 logo + 插件名，一眼认出品牌。
2. **09-desktop-bridge-settings.png** — 桌面桥接设置：展示与 DSH Desktop 的集成入口和通道配置。
3. **08-m-approval.png** — 审批卡：展示「仅本次 / 始终允许 / 拒绝」，突出审批联动与安全。
4. **mobile-new.png** — 会话界面：展示手机端复用 Web UI 后的实际使用体验。
5. **13-device-profile.png** — 设备能力画像：展示原子能力与 app/web 配额，收尾在「能做什么、可管可控」。

---

## 事实与合规自检

- 三份文案均未编造 star 数、下载量、用户评价或任何未提供的功能数据。
- Coati 的 86.5% 明确标注为论文基准而非本项目成绩。
- 许可信息按 Apache License 2.0 表述，署名/NOTICE 要求以 LICENSE 与 NOTICE 原文为准。
- Star 请求均以自然语气放在结尾。
- 小红书标题均 ≤20 字、正文 ≤1000 字符、话题标签 7 个，符合平台格式要求。
