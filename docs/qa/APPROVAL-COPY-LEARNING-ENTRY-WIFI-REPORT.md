# 审批弹窗文案改进 + 手机学习入口方案 + 免 USB 稳定性调研 —— 综合报告

日期：2026-11-29
需求来源：m10360（用户原文三段：①审批弹窗文案生硬，每个工具加简短说明+风险+选项，倒计时前加"超时自动通过"文案；②APP 上找不到触发自动学习其他应用操作的 UI，提几个方案供选择；③提前调研不通过 USB 时手机操作工具能否稳定运行及准备清单）

---

## 一、审批弹窗文案改进（已实施）

### 改动（PC 插件侧：client.js + test/static-contracts.test.mjs）

1. **每个工具三种说明**：新增 `TOOL_INFO` 映射表（20 个工具：pwsh/bash/shell/terminal/run_code/subprocess/write/edit/delete/move/apply_patch/phone_control/run_plan/app_memory/phone_learn/phone_profile/vision_locate/web_fetch/web_search/fetch/present），每个工具给出：
   - **用途**：白话说明它在做什么（如「在电脑上执行 PowerShell 命令」「在手机上执行操作（点击、输入、滑动等）」）；
   - **风险**：说明可能的后果（如「会实际运行命令，可能改动系统或文件」「会真实控制你的手机屏幕；必须逐次确认，没有『始终允许』」）；
   - **选项**：解释每个按钮的含义（「仅本次 = 只放行这一次；始终允许 = 同类操作不再询问；拒绝 = 不执行」；phone_control/run_plan 因 noAlways 自动省略「始终允许」说明）。未收录的工具用兜底文案，不会显示空白。
2. **倒计时前缀**：`timeoutAutoAllow` 文案改为「倒计时结束将自动通过（仅本次）：」，放在秒数**前面**（用户明确要求"倒计时前面"），即审批卡底部显示「倒计时结束将自动通过（仅本次）：28秒」。
3. **样式**：新增 `.dmb-toolinfo/.dmb-ti-row/.dmb-ti-risk/.dmb-ti-opt`，含暗色主题适配；保留了原有 `.dmb-badge` 风险等级角标和 `.dmb-sum` 参数摘要。
4. **静态契约 C20**：守住 TOOL_INFO 映射、用途/风险/选项三行、倒计时文案前缀位置。

### 验证

- `node --check client.js`、`npm test`（全量，含 C20）、`npm run check` 全绿；
- 插件禁用→启用重载成功；
- 用无头浏览器渲染审批卡视觉预览（`D:\AgentHome\temp\opencode\ux\uireview\approval-card-preview.png`）：三段说明清晰、风险红字/选项蓝紫字、倒计时前缀正确显示，窄屏自动换行不截断。

### 如实说明

- 倒计时自动放行是**后端既有行为**（approval-bridge.js:236-247，`approvalTimeoutAutoAllow:false` 可退回 fail-closed），本改动只增强前端文案，不改变行为。
- `noAlways`（phone_control/run_plan）的卡不显示「始终允许」按钮，选项说明也相应省略。

---

## 二、手机自动学习入口（调研完成，等你决断）

### 现状缺口（已核实）

后端学习能力已完整：`lib/learning-orchestrator.js`、`demonstration-recorder.js`、`app-memory-store.js`、`recipe-matcher.js`、`verify-loop.js`、`phase-policy.js` + 6 个 Agent 工具（phone_profile/phone_control/run_plan/app_memory/phone_learn/vision_locate）。但：
- `client.js` 设置面板（`SettingsPanel` :2138-2226）**没有任何学习入口**；
- `phone_learn` 工具**没有 HTTP 路由**，前端无法直接发起 plan/record/finalize；
- 手机端 `ProfileActivity` 的"重新学习"实际是**设备能力画像重探测**，不是 App 操作学习，文案还会误导；
- 用户只能靠自然语言对 Agent 说"学这个 App"，且需自己知道 `record_start → 手点 → record_stop → phone_learn record → finalize` 这套内部流程。

### 4 个候选方案（供决断）

| 方案 | 入口与交互 | 优点 | 缺点 | 成本 |
|------|-----------|------|------|------|
| **A. PC 设置面板「应用学习」向导（推荐）** | 设置→手机分身→新增卡片：配方列表 + 开始示范/结束并生成/验证升级 | 零 APK 改动；配置留在 PC（符合现有架构）；状态可见；不破坏 C2/C3/审批 | PC 需保持打开；包名/指纹需自动取或选择；要加少量后端路由 | 低–中 |
| **B. 对话式引导（零成本过渡）** | 无新按钮：手机模式提示 + 设置面板加一行"想教手机新操作？直接说：教我在 XX App 里…" | 小时级改动；完全复用现有工具链；无新鉴权面 | 入口隐蔽；强依赖模型遵循；无录制状态/进度提示 | 极低 |
| **C. 手机端原生录制页** | MainActivity 增加"应用示范"入口 + 前台服务悬浮状态条 | 最符合"在手机上操作就在手机上开始/停止"的直觉；状态可见 | 需 APK 发版 + 真机回归；权限/ROM 兼容；新增 WS 协议面 | 高 |
| **D. 手机 WebView 内录制浮层** | WebView 非 loopback 时渲染"示范录制"大按钮 + 新设备授权路由 | 不用重编 APK，入口就在手机 | 新增鉴权面；录制浮层与审批卡 SSE 共存易冲突；复杂度不比 C 低多少 | 中–高 |

**建议（不替你决定）**：正式方案选 **A**，同时做 **B** 作为零成本过渡（几行文案）；**不建议先做 C/D**。顺带把 ProfileActivity 的"重新学习"改成"重新探测设备能力"消除误解。所有方案都必须保留 phone_control 逐次审批与 C2/C3 硬拦截，不为 UI 便利开旁路。

---

## 三、免 USB 稳定性调研（只读核查，未改代码）

### 核心结论

**可行（有条件）**——核心长连接设计上能支撑免 USB 稳定运行；短板不在 WS 协议本身，而在地址/发现、切网恢复、OEM 保活、首次授权门槛。

### 关键事实（纠正早期不准确说法）

- 插件边缘网关 **8787 端口固定，不随重启变化**；之前反复变化的 52611→52038→51941→62198 是**宿主 Web GUI 端口**，两者不同。
- WS(TCP)+SSE 双通道：应用心跳 20s/超时 40s，指数退避 1s→30s+抖动、单飞连接（NEW-3 已修复连接风暴）、pending 指令重放+按 instructionId 去重、offlineGrace 5s。
- WAN 可达优先级：手动 publicBase → SakuraFrp → cloudflared quick → Tailscale DNS → LAN IP → 127.0.0.1。**无 mDNS/组播发现**（局域网靠手输或二维码携带 base），**无 STUN/TURN**（非 P2P 不需 ICE）。
- 配对：一次性码 5 分钟纯内存（宿主重启失效）；cookie 1 年有效期；手机端加密首选项持久化 deviceToken+public_base → **已配对设备无需每次重扫**；APP 单槽位（新顶旧）、Web 最多 3、全局 5。
- 手机端无障碍权限系统强制手动开，但**只在 force-stop/重装/pm clear 后重置**，正常运行不重置。MediaProjection 截图令牌是内存态，每次进程重启要重点一次系统授权弹窗。

### 准备清单（无 USB）

1. 手机与 PC 同 LAN Wi-Fi，PC 放行 8787；手机填 PC 的 LAN IP:8787。
2. 首次扫码（5 分钟内）或手输绑定密码配对一次，之后 1 年免重扫。
3. 系统设置里手动开无障碍服务（Android 13+ 走"设置→无障碍→已下载的应用"）。
4. 截图授权：每次 App 进程重启重点一次 MediaProjection 授权 + 常驻前台通知。
5. HONOR/EMUI 关电池优化 + 允许自启动（PowerGenie 约 30 分钟杀后台）。
6. 避免 pm clear / force-stop（会重置无障碍与配对）。

### 场景评估

| 场景 | 结论 |
|------|------|
| 局域网 Wi-Fi 直连 | 可行（有条件）：协议稳定，但无自动发现、切网需手改地址、OEM 杀后台风险 |
| 互联网隧道 | 可行但偏困难：需自建隧道；cloudflared quick 地址易变、Secure cookie 错配风险 |
| 完全免人工长期运行 | 目前困难：首次授权门槛 + OEM 保活 + 切网手动介入 |

### 两条关键建议

1. 补「地址持久化 + 自动发现 / 切网自动重连」，让首次与切网免人工介入（quick-link 码跨重启有效）。
2. 落地弱网 P0-4（幂等键、离线队列上限/淘汰、切网重连）+ OEM 保活一键引导。

---

## 待你决断的开放项

1. **手机学习入口选哪个方案**：A（推荐）/ B / C / D？确认后我再实施，不会在你决断前动手机端 UI。
2. 是否需要把免 USB 调研正式写成 `docs/research/` 报告，并按两条建议做进一步方案设计？
3. 审批卡改动已实施并通过验证——若你想微调文案（如工具说明的措辞），告诉我即可。

未做 git commit。
