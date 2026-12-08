# Linux.do · 分享创造/技术分享

标题：DSH Mobile Agent：自建边缘网关让 AI Agent 操作安卓手机（审批 + 确定性重放）

正文：

给自建党分享一个刚发 v0.8.5 的玩法。痛点很具体：DSH Desktop 的 Web UI 只听 127.0.0.1，手机连不上；Agent 的工具也到不了手机。

做法是在 PC 上起一个边缘网关，手机经它访问桌面同一份 Web UI，同源 WebSocket / RPC / 流式输出全部复用，不维护第二套前端；Android 侧用无障碍服务暴露 17 项原子能力（点击、输入、滑动、启动应用、返回/主页/最近任务、等待 UI、读 UI 树、截图、观察、设备状态、亮度、音量、拨号、短信、列表收集）。

网络这块应该是本坛最关心的：

- 主公网：Cloudflare quick（随机 *.trycloudflare.com）或 token 命名隧道，token 只存本机。
- 备用公网：SakuraFrp TCP 隧道 + 自动 HTTPS，免费 *.nyat.app 子域，frpc 独立进程跑，填到 backupPublicBase。注意建的是 TCP 隧道，不是 HTTP 建站隧道。
- 私网：Tailscale 固定域名；局域网自动探测回切。
- QUIC 被管制自动降 http2，PC 地址变化由 channels_changed 广播，健康看护卡死自动重启。

安全边界写得很死：多步流程一次审批（默认 32 步 / 硬上限 64，DSL 无控制流）；拨号、短信、删除、付款、关机、锁屏、恢复出厂属于 C3 永久禁止；支付/密码/通讯录页 C2 禁学习禁截图；设备配额 5（APP 1 + Web 3）；配对码 6 位 / 5 分钟 / 单次 / 内存态。通知走控制通道直推手机通知栏，不碰任何第三方推送。

实拍三张：

![多步流程的审批卡：用途 / 风险 / 选项写得很直白，底部倒计时 + 仅本次 / 拒绝](docs/screenshots/promo-v08/08-m-approval.png)

![绑定页：手机浏览器里输入电脑显示的绑定密码（二维码与地址已打码）](docs/screenshots/promo-v08/06-m-pairing.png)

![实拍序列：审批卡出现 → 倒计时 → 自动放行 → Agent 打开系统设置](docs/screenshots/promo-v08/demo.gif)

AppMemory 是另一个亮点：录制示范 → VerifyLoop 用 UI 树 + 系统状态 + 截图取证 → 已验证配方确定性重放，同 App 同页面 skill_run 直下发不过模型；自绘/游戏/WebView 用会话视觉模型定位兜底。

装：Node ≥ 22 → node scripts/install-deps.mjs → plugin_manager action=install_bundle target=路径 → 重启 → 设置页拿绑定密码 → 手机 APK（Android 10+）扫码绑定，无障碍服务手动开。Apache-2.0。

https://github.com/msz-legend/dsh-mobile-agent

操作步骤：
1. 打开 https://linux.do/ ，进入对应分类（分享创造 / 技术分享）。
2. 标题填上面，正文粘贴；Linux.do 用 Markdown。
3. 上面三张拖进编辑器上传（Linux.do 会换成 img 外链）；配置页那张旧图是早期构建产物，别用。
4. 停点：Linux.do 需要登录/邀请码；若跳登录页请人工处理。
