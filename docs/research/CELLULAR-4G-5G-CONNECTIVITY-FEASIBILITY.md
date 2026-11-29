# 手机流量（4G/5G）场景稳定性调研报告

日期：2026-11-29
需求来源：用户追加「不仅仅是局域网，还必须得是流量」——即在手机使用移动数据（蜂窝网络）、完全不依赖 Wi-Fi 的情况下，瘦客户端 APP 也要能稳定连接电脑上的插件网关。
性质：**纯调研，未改任何代码**。此前综合报告（docs/qa/APPROVAL-COPY-LEARNING-ENTRY-WIFI-REPORT.md）的免 USB 部分只覆盖局域网 Wi-Fi，本报告是流量场景的专项补充。

调研方式说明：联网检索通道（agent-reach）在中途被平台限流，后半程改用 Jina Reader 直读官方文档（与 agent-reach `web read` 同一后端）。以下标注「未找到权威数据」的地方即为无一手证据支撑的推测，请勿当作定论。

---

## 0. 一句话结论

**可行，但需要"公网可达通道 + APP 侧网络切换重连"两件事同时到位**。核心长连接协议（WS/SSE）本身没问题；真正的难点在四个字：**找到地址、切网不断**——手机在流量下没有固定公网入口，Wi-Fi↔4G 切换时 TCP 必然断开。默认推荐的组合是「国内 frp/Cloudflare 命名隧道提供固定 HTTPS 地址 + APP 用 NetworkCallback 监听网络变化立即重连」。

---

## 1. 运营商 CGNAT 下，手机主动连电脑可行吗？

**可行**。运营商级 NAT（CGNAT）只阻断"从公网主动连进来"，手机作为**客户端**发起出站 TCP/TLS 连接时会建立 NAT 映射，回包被放行。这是 RFC 6888 要求的基本行为（Paired 映射、保持传输协议语义）。反向内网穿透工具正是靠这一点工作。

**例外与风险**（二手证据，非运营商官方）：
- 部分严格网络只放行 80/443 端口，非标准端口连不通；
- 低端口常被拦截；
- 有资料称移动网空闲连接"一两分钟"就被 NAT 表遗忘（但缺乏权威实测）。

**明确的信息空白**：中国移动 / 联通 / 电信对出站长连接、非 443 端口的具体封锁策略与 QoS 行为，**未找到权威数据**。这一点只能靠真机实测，不能凭文档断言。

---

## 2. 让电脑对公网可达：五种方案对比（纯流量场景）

| 方案 | 纯流量稳定性 | 成本 / 公网 IP | 地址是否固定 | 关键风险 |
|------|------------|---------------|------------|---------|
| **cloudflared quick tunnel**（`*.trycloudflare.com`） | 低，仅测试级 | 免费 / 无需 | **每次启动都变** | 无 SLA、进程停即失效、200 并发上限、**官方明确不支持 SSE**（WS 可用）。地址一变手机就得重配 |
| **Cloudflare 命名隧道 + 自有域名** | 高 | 免费 + 需自有域名 / 无需公网 IP | **固定**自有域名 | 需 Cloudflare 账号与域名；国内到 CF 边缘的连接质量**未找到权威数据**，需实测 |
| **Tailscale**（装客户端，走虚拟局域网） | 中–高 | 免费 Personal 档（设备数充足）/ 无需 | 固定 100.x 地址 | 优先直连，UDP 被封时走 DERP（HTTPS 中继，延迟高但更稳）；两端都要装客户端；国内 control / DERP 服务器可达性**未找到权威数据** |
| **SakuraFrp / frp 国内穿透** | 高（国内链路最好） | 免费档 10Mbps / 2 隧道 / **5GiB 月流量**，需大陆实名认证；固定地址看套餐 | 可固定 | 免费档流量与速率限制、端口白名单、暴力破解风险 |
| **自建公网 VPS 反代 / 家宽公网 IP** | 最高、最可控 | VPS 付费；家宽公网 IP 稀少且多为动态 | VPS 固定；家宽需 DDNS | 跨境质量、备案；家宽 80/443 常被封锁 |

要点：
- **纯流量下最稳**：国内 frp（付费固定地址）或 Cloudflare 命名隧道；
- **免费但易掉线**：quick tunnel（地址每次变、无 SLA、且不支持 SSE——而本项目的审批卡走 SSE，会直接失效）；
- **地址会变**：quick tunnel、家宽 DDNS、部分免费 frp 端口。

---

## 3. Wi-Fi ↔ 4G/5G 切换（handover）

TCP 连接的四元组含 IP，网络切换导致 IP 变化，**长连接必然断开**——这是协议层事实，无法通过调参避免。业界方案：

- **重连新地址**（最现实）：IP 变了就用新网络重新建立 WS+SSE；
- **MPTCP**（Android 11+ 系统级透明迁移）：需服务端与网络双方支持，实际部署有限；
- **QUIC 连接迁移**（RFC 9000 §9）：靠 Connection ID 跨网存活，但要换掉 WebSocket 协议栈，工程量大；
- Connection Options 仍属 IETF 提案，**未找到广泛部署证据**。

**在"普通 Android APP + WebSocket"约束下最现实的做法**：
用 `ConnectivityManager.registerDefaultNetworkCallback()` 监听 `onAvailable`、`onCapabilitiesChanged`、`onLinkPropertiesChanged`，一旦网络变化就触发 WS+SSE 统一重连（带指数退避、重放 cookie、按 instructionId 事件去重）；用 `NetworkCapabilities.hasTransport(TRANSPORT_WIFI / TRANSPORT_CELLULAR)` 和 `NET_CAPABILITY_VALIDATED` 判断当前网络是否可用（Android 官方指南）。

注意：Doze 低电耗模式会**暂停网络访问**，必须靠前台服务 + 电池优化白名单缓解（Android 官方 Doze 文档）。

---

## 4. NAT 超时与心跳

- RFC 4787 REQ-5：UDP 映射保持时间**不少于 2 分钟、推荐 5 分钟以上**，并要求出站流量刷新映射。
- 三大运营商的具体 NAT 超时实测值：**未找到权威数据**。
- 现有配置：WS 应用层心跳 20s / 超时 40s、SSE 20s ping。这属于**保守设置**，理论上足以维持 NAT 映射；但纯流量下后台 Doze、弱信号、中继缓冲会造成"假超时"。
- **建议**：纯流量场景可把心跳放宽到 60–90s 以减少流量与假超时，同时靠 NetworkCallback 在网络恢复时**立即重连**（而不是等心跳超时）。注意这是待决断的优化项，本报告不实施。

长时间后台运行**不能保证不断**——Android 待机策略与运营商 NAT 都会回收连接，重连机制是必需的兜底。

---

## 5. 流量消耗估算（按 8 小时连续在线）

| 项目 | 计算 | 流量 |
|------|------|------|
| WS 心跳 | 8h=28800s，20s 一次 → 1440 次 × 100–200B（含 TCP/TLS 开销） | ~0.15–0.3 MB |
| SSE ping | 同上，1440 次 × 100–200B | ~0.15–0.3 MB |
| 截图 | JPEG 200–300KB 经 base64（×4/3）→ 267–400KB/张；30 张 ≈ 8–12MB，60 张 ≈ 16–24MB | 大头 |
| **合计** | | **约 8–25 MB / 8h**（截图占 95%+） |

按月推算：每天约 30 张截图 → 约 0.3–0.7 GB / 月。特别注意 **SakuraFrp 免费档 5GiB/月** 的限额——若截图频繁，可能触及上限。结论：心跳本身几乎不耗流量，**流量预算取决于截图频率**。

---

## 6. HTTPS + Cookie（流量场景的硬性要求）

带 `Secure` 标志的 cookie **只在 HTTPS 请求中发送**，HTTP 站点不能设置该标志（MDN Set-Cookie 文档）。因此：

- 如果手机端手输的是 **http 公网地址**，设备 cookie 会以明文跨公网/蜂窝传输，可被嗅探或劫持；`ws://` 同样无加密，WebView 还可能拦截混合内容；
- **必须用 HTTPS/WSS 或隧道**（Cloudflare/frp/自建 VPS 都能提供 HTTPS）。
- 现有代码"按 publicBase 是否 https 决定给 cookie 加 Secure"的逻辑本身正确，但前提是用户填的地址必须是 https。

---

## 7. 需要准备什么 & 不可避免的人工干预

**准备清单**：
1. PC 常开，frpc / cloudflared / Tailscale 客户端开机自启；
2. 域名 / 账号 / 实名认证（视方案而定）；
3. 手机一次性录入或扫码配置 **https 固定地址**（配对后令牌持久化，1 年免重扫）；
4. Android 前台服务常驻 + 电池优化白名单；
5. APP 侧实现 NetworkCallback 网络切换重连（**当前尚未实现，属待决断的开发项**）。

**不可避免的人工干预**：
- PC 重启或隧道进程退出后需自动拉起，拉起失败要人工排查；
- quick tunnel 每次重启都要重配地址（这正是不推荐它做正式方案的原因）；
- 运营商/路由器变更、Tailscale 密钥过期、隧道服务方故障，均需人工介入；
- 家宽断电断网无法远程自愈。

---

## 8. 推荐排序（手机纯流量 + 家宽无公网 IP + 求稳）

1. **国内 frp（SakuraFrp 付费固定地址）+ APP 重连机制** —— 国内链路、地址固定、受跨境影响最小；需实名与小额付费。
2. **Cloudflare 命名隧道 + 自有域名** —— 固定域名、原生支持 WS/SSE；需域名账号，国内连接质量需真机实测。
3. **自建国内 VPS + 反向隧道** —— 最可控、地址固定，成本与运维最高。
4. **Tailscale** —— 地址固定、直连快、DERP 兜底；国内 control/DERP 可达性需先验证。
5. **quick tunnel** —— 仅供临时测试（地址变、无 SLA、不支持 SSE），不推荐正式使用。

---

## 9. 需要你决断的关键选项

1. **公网通道选哪个**：frp（国内最稳、需付费实名）/ Cloudflare 命名隧道（需自有域名）/ 自建 VPS / Tailscale / quick tunnel（仅测试）？
2. **是否开发"网络切换自动重连"**（NetworkCallback 触发 WS+SSE 重连）：这是流量场景下避免 Wi-Fi↔4G 掉线的关键，当前代码没有；要不要列入下一阶段实施？
3. **心跳是否调整为 60–90s**（省流量、减少假超时），还是保持现有 20s？
4. **学习入口方案**仍待你决断：A（PC 设置面板向导，推荐）/ B（对话式引导）/ C（手机原生录制页）/ D（WebView 浮层）。
5. 是否把本报告与前面的局域网调研合并为一份正式的《全场景连接方案设计》，并据此进入实施规划？

在你决断前，我不会修改任何与"公网通道 / 网络重连 / 学习入口"相关的代码。

---

## 参考来源（一手/可核查）

- RFC 6888（CGNAT 行为）：https://www.rfc-editor.org/info/rfc6888/
- RFC 4787（NAT 映射超时 REQ-5）：https://www.rfc-editor.org/rfc/rfc4787.txt
- RFC 9000 §9（QUIC 连接迁移）：https://www.rfc-editor.org/rfc/rfc9000.txt
- Cloudflare Quick Tunnels 文档：https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/
- Cloudflare Tunnel 设置文档：https://developers.cloudflare.com/tunnel/get-started/
- Tailscale 工作原理：https://tailscale.com/blog/how-tailscale-works
- Tailscale 定价：https://tailscale.com/pricing
- SakuraFrp 官网：https://www.natfrp.com/
- Android 网络状态读取指南：https://developer.android.com/training/basics/network-ops/reading-network-state
- Android Doze 文档：https://developer.android.com/training/monitoring-device-state/doze-standby
- MDN Set-Cookie（Secure 属性）：https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie
