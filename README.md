# DSH Phone Mirror

<p align="center">
  <img src="icon.svg" width="72" alt="DSH Phone Mirror logo" />
</p>

<p align="center">
  <img alt="MIT License" src="https://img.shields.io/badge/license-MIT%20%2B%20attribution-green" />
  <img alt="Node >= 22" src="https://img.shields.io/badge/node-%E2%89%A522-blue" />
  <img alt="DSH >= 0.1.0" src="https://img.shields.io/badge/dsh-%E2%89%A50.1.0-blue" />
</p>

> 用手机安全接入本机 **DSH Desktop**：复用桌面同一套 Web UI，不维护第二套前端；
> 另提供 Android 瘦客户端，让 DSH 的 Agent 在**人工审批**下操作手机（点击 / 输入 / UI 树 / 截图）。
>
> [English](./README.en.md) | [日本語](./README.ja.md) | 中文

---

## 一、这是什么

DSH Desktop 的 Web 界面只监听 `127.0.0.1`，手机无法直接访问。本插件在两者之间加一道**边缘网关（edge）**：手机经它加载的仍是桌面那份 Web UI（同源 WebSocket、同源 RPC、流式输出全部原样复用），因此没有「移动端功能残缺」，也不用维护第二套前端。在此之上，插件提供：

- **手机浏览器 / PWA 接入**：输绑定密码即绑、长期免登录；工具审批卡片搬到手机（仅本次 / 始终允许 / 拒绝）。
- **Android 瘦客户端**（`android/`）：手机上的轻量 APP，通过 WebSocket 接收 PC 端 DSH 下发的设备控制指令，由无障碍服务执行；所有指令强制人工审批，高危动作双层黑名单。
- **AI 控制手机模式**：设置里的 📱 开关打开后，Agent 的提示词会切换为「所有任务走手机控制通道」，审批倒计时降到 5 秒。
- **应用自主学习**：录制式示范 → 生成配方 → VerifyLoop 校验 → 升级为已验证配方，之后可复用；视觉定位走**当前会话引用的视觉模型**，不依赖任何外部识图网关。
- **双公网通道**：Cloudflare 命名隧道 + Tailscale 可同时配置，设置面板手动切换，失败自动容灾；Wi-Fi ↔ 流量切换时自动重连。

## 二、截图

<p align="center">
  <img src="docs/screenshots/cover.png" width="600" alt="主流程：绑定 · 复用桌面 Web UI · 工具审批" />
</p>

<p align="center">
  <sub><b>手机端</b></sub><br/>
  <img src="docs/screenshots/06-m-pairing.png" width="180" alt="绑定密码" />
  <img src="docs/screenshots/07-m-streaming.png" width="180" alt="流式输出" />
  <img src="docs/screenshots/08-m-approval.png" width="180" alt="工具审批卡" />
  <img src="docs/screenshots/mobile-new.png" width="180" alt="会话界面" />
</p>

<p align="center">
  <sub><b>桌面端</b></sub><br/>
  <img src="docs/screenshots/09-desktop-bridge-settings.png" width="380" alt="手机分身设置" />
  <img src="docs/screenshots/10-desktop-device-management.png" width="380" alt="设备管理" />
</p>

## 三、安装（开箱即用）

### 1. 环境要求

| 项目 | 要求 | 用途 |
|---|---|---|
| Node.js | **>= 22** | 插件宿主运行时 |
| DSH Desktop | **>= 0.1.0** | 插件宿主 |
| npm / pnpm | 任一 | 安装依赖（脚本自动识别） |
| cloudflared（可选） | 任一 recent 版本 | 临时 / 命名公网隧道 |
| frpc（可选） | >= 0.51.0-sakura-14 | SakuraFrp 免费穿透 |
| Tailscale（可选） | 官方客户端 | 私网 / Funnel 通道 |
| JDK 21 + Android SDK 35（可选） | 仅构建 Android APP 时需要 | `./gradlew assembleDebug` |

### 2. 安装依赖（缺依赖时脚本兜底）

仓库运行只依赖两个 npm 包：`ws` 与 `qrcode`。**在仓库根目录执行**：

```sh
# Windows: scripts\install-deps.bat   或直接   node scripts/install-deps.mjs
node scripts/install-deps.mjs
```

脚本会检查 Node 版本与 `ws`/`qrcode` 是否已安装，缺失时自动用检测到的包管理器安装；`--check-only` 只检查不改文件。cloudflared / frpc / Tailscale 仅做提示，不会静默安装。手工安装等价命令：`npm install ws qrcode`。

### 3. 安装插件

把本目录作为 bundle 装进 DSH Desktop：

```
plugin_manager action=install_bundle target=<本目录绝对路径>
```

然后重启 Desktop。插件自动拉起边缘网关；默认 `tunnelEnabled: false`，先走局域网 / 隧道按下面配置。

### 4. 绑定手机

1. 桌面 **设置 → 手机分身** 查看绑定密码（可复制 / 重新生成 / 自定义）。密码只存本机 `binding.json`（0600），不上传、不进仓库。
2. 手机浏览器打开访问地址（桌面提供只含地址的二维码），输入绑定密码即完成绑定，长期免登录。
3. Android APP：设置页点「扫码连接」，扫 PC 生成的 `dshmobile://pair/` 二维码一键配对；首次需勾选知情同意并手动开启无障碍服务（系统不允许程序代开）。

## 四、主要功能

- **会话与审批**：会话列表、发送、流式、停止、模型选择、文件预览等全部复用桌面；审批卡可选仅本次 / 始终允许 / 拒绝，超时与离线为 fail-closed。
- **设备管理**：按 `kind` 区分 app / web；默认最多 1 台 APP + 3 台 Web（全局硬上限 5）；支持逐台撤销、全部撤销、清除历史。
- **多通道接入**：SakuraFrp 免费穿透（国内推荐）、cloudflared 临时隧道 / 命名隧道、Tailscale（私网 / Serve / Funnel，仅国外用户）、局域网直连；双通道可同时配置、手动切换、失败自动容灾。
- **移动网络**：Wi-Fi ↔ 4G/5G 切换由 `NetworkMonitor` 触发 WS + SSE 立即重连；心跳 20s。HTTPS/WSS 下可纯流量使用。
- **工具审批外部推送**：ntfy / Bark / 企业微信 / 飞书 / 钉钉 / Telegram / 通用 Webhook；含任务结束态通知。
- **端侧能力**：原子 Capability + 设备画像 + PlanRouter；截图 API>=30 用系统 API，API29 走 MediaProjection 授权。
- **视觉定位**：`vision_locate` 使用**当前会话引用的视觉模型**（经 DSH `ctx.llm` / `ctx.attachments`），截图会作为 DSH 附件落盘；模型不支持图像输入时明确报错并提示换模型。

## 五、配置

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-bridge'
  config:
    enabled: true
    edgeHost: '127.0.0.1'   # 'auto' 自动选 LAN + loopback
    edgePort: 8787
    publicBase: ''          # 对外地址；留空自动探测
    tunnelEnabled: false
    tunnelMode: 'quick'     # quick | token | sakura
    enableLan: true
    maxDevices: 5
    maxAppDevices: 1
    maxWebDevices: 3
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true  # 手机模式开启时自动降到 5s
    taskNotifyEnabled: true
    storeDir: ''            # 默认 ~/.dsh/dsh-mobile-bridge
```

## 六、安全

- 已绑定设备等同 **owner 权限**；公网暴露 ≈ 远程 shell，只绑自己的设备。
- 防线：设备令牌闸门 → 绑定密码 → 按 IP 限流熔断 → 强制审批（fail-closed）。
- 高危动作（解锁 / 关机 / 恢复出厂 / 清除数据 / 支付 / 删除等）双层黑名单，禁止自动放行。
- 令牌、密码、隧道 token 只存本机 0600 文件，不进仓库。SakuraFrp 明文 HTTP 档有中间人风险，敏感环境请用 HTTPS/WSS 通道。

## 七、FAQ

- **重启后手机显示 Cloudflare 报错**：临时隧道地址变了，改用固定入口（命名隧道 / Tailscale / SakuraFrp）。
- **连不上**：确认 edge 8787 可访问、通道地址正确、已绑定；手机端看无障碍服务是否开启。
- **APP 构建失败**：确认 JDK 21 + SDK 35 与 `ANDROID_HOME`，用 `cd android && ./gradlew assembleDebug`。
- **视觉定位报错「模型不支持图像」**：在会话里切换到支持 image 输入的模型。

## 八、目录结构

```
index.js / client.js        宿主入口 / 浏览器半身
lib/                        边缘网关、控制面、审批、配对、学习、视觉桥接等
locale/{en,zh}.json         多语言文案
android/                    Android 瘦客户端（Gradle wrapper + Kotlin）
scripts/install-deps.mjs    依赖安装 / 检查脚本
test/                       Node 单元测试
docs/screenshots/           README 截图
```

## 九、License

本项目采用 **MIT 协议**（含附加署名条款，详见 [LICENSE](./LICENSE)）：任何引用本项目代码的行为，必须严格在引用方的 README 中注明引用了本库代码并给出项目地址；否则项目作者有权要求对方删除仓库。

---

Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-bridge>
