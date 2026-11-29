# 技术设计文档：PC 端运行 DSH（含模型）+ 手机端 App 执行设备控制

> 版本：2026-11-27（v1）
> 性质：**仅设计与评估，未做任何开发/编码**。本文是「PC 端跑 DSH 引擎与模型，手机端作为瘦客户端执行设备控制」这一路线的全链路技术设计；含接口与关键流程的代码示意（TypeScript / Kotlin），**不是可运行实现**。
> 前置调研：`../research/research-report-web-to-android.md`（v3，含第 7 节链路安全、第 8 节可执行建议、第 9 节 dsh-go 生态）。

---

## 0. 文档说明与事实更正（必读）

### 0.1 你在需求里列出的 Android 文件当前不存在

需求中把以下文件列为「现有文件」，但我在当前工作区核查后**未找到**（`glob android/**`、`glob **/*.{kt,java,kts}` 均无结果）：

- `android/app/src/main/java/.../MainActivity.kt`
- `android/app/src/main/java/.../AccessibilityServiceImpl.kt`
- `android/app/src/main/java/.../WebSocketManager.kt`

也就是说 **Android 侧是 greenfield，需要新建**。下面第 4 节按「从零设计」给出这三者的职责与接口，而非「改造现有文件」。

### 0.2 已存在并核实的文件（设计的地基）

| 文件 | 行数 | 关键结论 |
|---|---|---|
| `lib/approval-bridge.js` | 353 | 审批桥：SSE 下行 + POST 上行；`decide()` 词表 `once/reject/always`；宿主词表仅 `allowed-once/rejected/cancelled/unavailable`；`always.match()` 命中时**无人参与直接放行**（第 159-164 行）；超时 fail-closed `unavailable` |
| `lib/events.js` | 149 | 设备在线状态 + SSE 广播总线。注释（第 1-8 行）**明确说明审批不走 WebSocket**：宿主 `/api/remote.mux` upgrade 已被 API Gateway 占据 |
| `lib/edge.js` | 455 | 边缘网关：设备令牌闸门 + 反代到宿主 webServer + 透传 WS 升级；`upgradeHandler`（第 368-377 行）鉴权后把**所有** upgrade 转给宿主 |
| `lib/always.js` | 140 | always 规则表，`match()` 命中即放行（对人返回 `allowed-once`），`MAX_RULES=300` |
| `index.js` | 466 | 装配：`createApprovalBridge` + `ctx.on('approval/request', handler, {prepend:true, global:true})`（第 232-234 行）；`DEFAULTS.approvalTimeoutRemoteMs=30_000`、`offlineGraceMs=5_000`、`maxDevices=5` |

### 0.3 两个必须尊重的既有约束

1. **审批/通知走 SSE+POST，不走 WebSocket**（宿主 `/api/remote.mux` 已被 API Gateway 占用）。但 edge 有自己的 `http.createServer`，可以**在 edge 自有的路径上终结一条新的 WebSocket**，不与宿主 upgrade 冲突——这是本设计控制通道的落点。
2. **`always.match()` 会绕过人工**。设备控制的强制人工审核门（Human-in-the-loop Gate）必须**排除 always 规则**（见 3.3）。

---

## 1. 整体架构图（三层职责）

```
┌─────────────────────────────── PC 端（决策层） ───────────────────────────────┐
│  DSH Agent（LLM 决策）                                                        │
│    │  调用工具                                                               │
│    ▼                                                                         │
│  ┌────────────────────────────────────────────────────────────┐              │
│  │ phone_control 工具（新增）                                  │              │
│  │  1) 进入 approval/request waterfall                        │              │
│  │  2) approval-bridge 推审批卡 → 人工 once/reject            │              │
│  │  3) 获 allowed-once 后 → control-plane.execute()          │              │
│  └──────────────────────────────┬─────────────────────────────┘              │
│                                 │ WS（控制指令下行 / 结果上行）               │
└─────────────────────────────────┼─────────────────────────────────────────────┘
                                  │
┌─────────────────────────────────┼── 边缘网关层（dsh-mobile-bridge edge） ─────┐
│  lib/edge.js                    │                                            │
│    requestHandler: 反代 HTTP    │                                            │
│    upgradeHandler: 路由升级      │                                            │
│      ├─ /api/remote.mux ────────► 透传给宿主（不动）                          │
│      └─ /plugins/dsh-mobile-bridge/control ──► 本地终结（新增，control-plane）│
│                                  │                                            │
│  lib/control-plane.js（新增）    │  设备令牌鉴权 · 指令路由 · pending 幂等     │
└─────────────────────────────────┼─────────────────────────────────────────────┘
                                  │  WS over (LAN / Tailscale / cloudflared / SakuraFrp)
                                  ▼
┌─────────────────────────────── 手机端（执行层，greenfield） ──────────────────┐
│  WebSocketManager.kt        设备令牌 + 控制通道客户端（心跳/重连/帧编解码）   │
│  InstructionExecutor.kt     action → AccessibilityService 调用映射            │
│  AccessibilityServiceImpl.kt  读 UI 树 · dispatchGesture · performAction ·    │
│                               takeScreenshot · launch_app                    │
│  MainActivity.kt             WebView（复用 DSH Web UI）+ 控制生命周期         │
└──────────────────────────────────────────────────────────────────────────────┘
```

**职责边界**：PC 端做「想做什么」；网关做「可信转发 + 幂等 + 目标路由」；手机端做「在本机执行 + 回传结果与状态」。手机端**不跑模型、不跑 Node.js/PRoot**。

---

## 2. 通信协议设计

### 2.1 传输选择

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **专用 WebSocket（edge 本地终结）** | 双向、低延迟、原生二进制帧（截图）；与宿主 `/api/remote.mux` 无冲突 | 新增一条升级路径 + 心跳/重连逻辑 | **推荐（默认）** |
| SSE 下行 + POST 上行（沿用审批） | 与现有代码一致、风险最低 | 截图走 POST 是 base64 JSON，无流式；双向不自然 | 备选 Plan B |

> 采用 WS 时注意：edge 的 `upgradeHandler` 目前**无条件透传**给宿主。需要在 `upgradeHandler` 里按 pathname 分流：`/plugins/dsh-mobile-bridge/control` 本地终结，其余仍透传。

### 2.2 帧结构

统一 JSON 文本帧；截图用二进制帧（`binaryType='arraybuffer'`），首个字节为类型标记：

- `0x01` = PNG 截图二进制帧，后接 16 字节 big-endian `instructionId 长度` + instructionId + 图片字节。
- 其余为 UTF-8 JSON 文本帧。

#### PC → 手机：指令帧（Instruction）

```json
{
  "type": "instruction",
  "instructionId": "ctl_3f2a_176…",       // 幂等键，手机侧按此去重
  "sessionId": "sess_…",                   // 发起会话（审计用）
  "deviceId": "dev_…",                     // 目标设备（v1 单设备可省略，见 §6.3 待确认）
  "action": "tap",                         // 见 §2.3 action 表
  "payload": { },                          // action 专属参数
  "timeoutMs": 15000,                      // 单条指令执行超时
  "issuedAt": 176…                         // epoch ms
}
```

#### 手机 → PC：结果帧（Result）

```json
{
  "type": "result",
  "instructionId": "ctl_3f2a_176…",
  "status": "ok",                          // ok | error | cancelled | timeout
  "data": { },                             // action 专属返回值
  "error": { "code": "node_not_found", "message": "未找到目标控件" },
  "finishedAt": 176…
}
```

#### 手机 → PC：异步事件帧（Event，不绑定 instruction）

```json
{
  "type": "event",
  "event": "accessibility_disabled",       // accessibility_disabled | permission_lost |
                                           // screen_locked | app_changed | battery_saver | low_memory
  "payload": { }
}
```

#### 心跳

WS 协议层 ping/pong + 应用层 `{"type":"ping"}` / `{"type":"pong"}`；边沿 `heartbeat` 20s（沿用 `index.js` 现有节拍），应用层 ping 超时 2 次视为断线。

### 2.3 action 表（v1 范围）

| action | 说明 | payload | 返回 data |
|---|---|---|---|
| `tap` | 点击控件或坐标 | `{ selector? , x?, y? }` | `{ matchedNode, appPackage }` |
| `input_text` | 输入文本 | `{ text, selector? }` | `{ focusedNode }` |
| `swipe` | 滑动 | `{ fromX, fromY, toX, toY, durationMs }` | `{ }` |
| `launch_app` | 打开应用 | `{ package }` | `{ package }` |
| `back` / `home` / `recents` | 系统键 | `{ }` | `{ }` |
| `wait_ui` | 等待控件出现 | `{ selector, timeoutMs }` | `{ matched, elapsedMs }` |
| `get_ui_tree` | 读屏幕结构 | `{ maxDepth?, compact? }` | `{ tree }` |
| `screenshot` | 截图 | `{ format?, maxWidth? }` | 二进制帧（PNG） |
| `get_state` | 查询服务状态 | `{ }` | `{ accessibilityOn, canScreenshot, screenOn }` |

> selector：`{ by: "text"|"resourceId"|"description"|"class"|"package", value, matchIndex? }`。多匹配时 `matchIndex` 缺省=0；匹配数为 0 返回 `node_not_found`，匹配数>1 且未指定 index 返回 `ambiguous_match`（宁可失败，不做启发式猜测）。

### 2.4 重连 / 幂等 / 超时

- **重连**：手机端指数退避 + 抖动（1s→2s→4s… 上限 30s）；重连成功后 PC 端 `control-plane.replayPending(deviceId)` 重发未决指令（复用 approval-bridge `replayRequests` 同款思路，按 `instructionId` 幂等去重）。
- **幂等**：手机端维护最近 N（如 256）条已收 `instructionId`；重复指令直接返回上次结果（成功）或 `duplicate`（进行中）。
- **超时**：PC 端按 `timeoutMs` 计时，超时判定 `timeout`，**不重试**有副作用的 action（tap/input/swipe/launch），只允许重试幂等 action（get_ui_tree/screenshot/get_state）。

---

## 3. PC 端改造

### 3.1 区分「设备控制」与「普通工具调用」

新增工具分类与风险标签：

```ts
// lib/phone-control.js（新增，或并入 approval-bridge.js）
export const PHONE_CONTROL_TOOLS = new Set([
  'phone_control', 'phone_tap', 'phone_input', 'phone_swipe',
  'phone_screenshot', 'phone_ui_tree', 'phone_launch', // v1 可选细粒度或统一 phone_control
])
export const isPhoneControl = (toolName) => PHONE_CONTROL_TOOLS.has(String(toolName ?? '').toLowerCase())
```

推荐 **v1 用一个统一工具 `phone_control`**（`action` 作为第一个参数），理由：DSH Agent 只需学一个工具契约、审批卡文案集中、后续新增 action 不用改工具集。细粒度拆分留到需要差异化审批/权限时再做。

```ts
// phone_control 工具签名（给 Agent 看）
// { action: "tap"|"input_text"|"swipe"|"launch_app"|"back"|"home"|"wait_ui"|
//           "get_ui_tree"|"screenshot"|"get_state",
//   payload: {...}, deviceId?: string }
```

### 3.2 在 approval-bridge 基础上扩展「流式指令下发」

审批层与执行层分离：

```
approval/request waterfall
        │
        ▼
[审批层] approval-bridge.handler  ── 推审批卡 ──► 手机/桌面人工 once/reject ──► allowed-once / rejected
        │（人工通过）
        ▼
[执行层] phone_control 工具实现  ── control-plane.execute(deviceId, instruction) ──► 手机执行 ──► Result
```

- **审批层**：复用现有 `approval-bridge`，但把 `phone_control` 的 `riskOf()` 固定为 `high`，审批卡额外显示 `action` 与 `selector` 摘要（扩展 `summarize()`）。
- **执行层**：`control-plane` 是**独立于审批桥**的模块；审批通过后，工具实现调用它发指令并等待 Result。

### 3.3 Human-in-the-loop Gate 设计（强制人工，排除 always）

这是本设计的**红线**，对应需求「所有任务触发（语音/点击）都必须人工确认，禁止自动绕过」。

```ts
// approval-bridge.js handler 顶部，在 always.match 之前插入：
const handler = (req, next) => {
  const toolName = String(req?.toolName ?? '').toLowerCase()
  // 设备控制：永不走 always 记忆放行，每条都必须人工 once/reject
  if (isPhoneControl(toolName)) {
    return startDeviceFlowPromise(req, next)   // 与现有 startDeviceFlow 同构，但禁 always
  }
  // ... 原有 always.match 逻辑不变 ...
}
```

配套两处收紧：

1. `decide()` 中对 `phone_control` **拒绝 `always` 决策**，返回 `{ ok:false, error:'always-not-allowed-for-phone-control' }`；手机端审批卡对 phone-control **不渲染「始终允许」按钮**。
2. `always.add()` 增加 `denyPhoneControl` 保护：`phone_control` 永不落库。

**审批超时**：沿用 `approvalTimeoutRemoteMs=30_000`（远程会话）→ 超时 `unavailable` fail-closed（不执行）。`offlineGraceMs=5_000` 宽限逻辑保持不变。

### 3.4 control-plane（新增，PC 端）

```ts
// lib/control-plane.js（新增）
export function createControlPlane({ config, log, pairing, hub }) {
  const connections = new Map()      // deviceId -> WebSocket
  const pending = new Map()          // instructionId -> { resolve, timer, deviceId }

  return {
    // edge.upgradeHandler 调用：把控制路径的 socket 交给这里
    handleUpgrade(req, socket, head),

    // 手机端接入：校验设备令牌，登记连接，回放 pending
    register(deviceId, ws),

    // 下发指令并等结果（Promise）
    execute(deviceId, instruction) -> Promise<Result>,

    // 手机离线时把 pending 全部 fail-closed（同 approval-bridge.onOffline）
    onDeviceOffline(deviceId),

    replayPending(deviceId, send),   // 重连回放
    pendingCount(),
  }
}
```

`execute()` 关键语义：写入 WS 后挂 `setTimeout(timeoutMs)`；收到同 `instructionId` 的 Result 即 resolve；超时 resolve `{status:'timeout'}`；目标设备离线 resolve `{status:'error', error:{code:'device_offline'}}`。

---

## 4. 手机端改造（greenfield 设计）

### 4.1 目录结构（建议）

```
android/
  app/src/main/
    AndroidManifest.xml
    java/<pkg>/
      MainActivity.kt               // WebView 宿主 + 生命周期 + 控制通道启动
      WebSocketManager.kt           // 控制通道客户端
      InstructionExecutor.kt        // action → AccessibilityService 映射
      AccessibilityServiceImpl.kt   // 无障碍服务实现
      DeviceAuthStore.kt            // 设备令牌持久化（SharedPreferences/EncryptedSharedPreferences）
      control/
        FrameCodec.kt               // JSON 帧 + 二进制截图帧编解码
        PendingInstructionStore.kt  // instructionId 幂等去重
    res/xml/accessibility_service_config.xml
```

### 4.2 WebSocketManager（控制通道客户端）

职责：持有 WS、重连、心跳、帧编解码、把 `instruction` 帧交给 `InstructionExecutor`、把 Result/Event 帧回传。

```kotlin
class WebSocketManager(
    private val wsUrl: String,          // wss://<publicBase>/plugins/dsh-mobile-bridge/control
    private val deviceToken: String,
    private val executor: InstructionExecutor,
    private val pending: PendingInstructionStore,
) {
    fun connect()                       // 带令牌建立连接，指数退避重连
    fun disconnect()
    private fun onInstruction(frame: InstructionFrame) {
        if (pending.alreadyHandled(frame.instructionId)) {
            send(pending.lastResult(frame.instructionId))   // 幂等：回放结果
            return
        }
        pending.markInFlight(frame.instructionId)
        val result = executor.run(frame)                     // 阻塞/挂起到完成
        pending.store(frame.instructionId, result)
        send(ResultFrame(frame.instructionId, result))
    }
    private fun onPing() = send(PongFrame)
    // 应用层心跳：连续 2 次未收 pong → 主动断开触发重连
}
```

> 注：`executor.run()` 内部经 `AccessibilityService` 执行，多数 action 需要主线程 post + 回调，用 `suspendCoroutine` 包装，避免阻塞 WS 读线程。

### 4.3 AccessibilityServiceImpl（执行与感知）

```kotlin
class AccessibilityServiceImpl : AccessibilityService() {
    override fun onAccessibilityEvent(event: AccessibilityEvent?) { /* 触发回调唤醒 wait_ui 等 */ }
    override fun onInterrupt() {}
    override fun onServiceConnected() {
        // 通知 WebSocketManager 发送 {event: accessibility_enabled}
    }
    override fun onUnbind(intent: Intent?): Boolean {
        // 发送 {event: accessibility_disabled}；由 PC 端 fail-closed
        return super.onUnbind(intent)
    }

    fun findNode(selector: Selector): AccessibilityNodeInfo?      // 遍历 rootInActiveWindow 匹配
    fun tap(selector: Selector?, x: Float?, y: Float?)            // performAction(ACTION_CLICK) 或 dispatchGesture
    fun inputText(text: String, selector: Selector?)              // ACTION_SET_TEXT / 聚焦后 setText
    fun swipe(f: Float, t: Float, duration: Long)                 // dispatchGesture + GestureDescription
    fun launchApp(pkg: String)                                    // 有 LAUNCHER intent 权限时 startActivity
    fun takeScreenshot(cb): Bitmap?                               // takeScreenshot()（API 30+，需 capability）
    fun getUiTree(maxDepth: Int, compact: Boolean): String        // 遍历 AccessibilityNodeInfo → JSON
    fun performGlobalAction(action: Int)                          // GLOBAL_ACTION_BACK/HOME/RECENTS
}
```

**无障碍配置** `res/xml/accessibility_service_config.xml`：

```xml
<accessibility-service
    android:accessibilityEventTypes="typeWindowStateChanged|typeWindowContentChanged|typeViewClicked"
    android:accessibilityFeedbackType="feedbackGeneric"
    android:accessibilityFlags="flagReportViewIds|flagRetrieveInteractiveWindows|flagIncludeNotImportantViews"
    android:canRetrieveWindowContent="true"
    android:canPerformGestures="true"
    android:canTakeScreenshot="true"
    android:description="@string/accessibility_desc" />
```

**权限声明**（AndroidManifest）：`BIND_ACCESSIBILITY_SERVICE`（服务内）；`FOREGROUND_SERVICE`（控制通道保活，必要时）。截图能力：Android 11+（API 30+）用 `AccessibilityService.takeScreenshot()`；更低版本需 `MediaProjection`（需用户投屏授权，交互重），**建议最低 API 30**（见 §6.3 待确认）。

### 4.4 屏幕结构 / 截图回传

- **get_ui_tree**：把 `AccessibilityNodeInfo` 树序列化为紧凑 JSON（`text/resourceId/class/clickable/bounds` 五个字段，默认 `compact=true` 丢弃非关键节点）。这是**最省带宽**的感知方式，PC 端据此做选择器决策。
- **screenshot**：仅在 UI 树不足以判断（Canvas/自绘 UI）时按需拉取，`maxWidth` 默认 1080，JPEG/PNG，走二进制帧。

### 4.5 MainActivity（WebView 宿主）

复用 DSH Web UI：`WebView` 加载 `publicBase`（同现有手机浏览器行为），并承载控制通道生命周期（`onStart/onStop` 触发 WS connect/disconnect）。**不重写前端**；PWA 相关 meta 由 `lib/index-inject.js` 已注入（本方案不改）。

---

## 5. 安全性设计

### 5.1 指令来源验证

| 层 | 机制 | 说明 |
|---|---|---|
| 传输 | WSS（TLS） | 复用现有 `publicBase` HTTPS；同 §7 调研：TLS1.3/RFC9846、HSTS |
| 会话 | 设备令牌 Cookie | edge 的 `authenticate()`（`lib/edge.js:143-146`）对控制路径同样生效 |
| 通道 | 单设备单连接 | 一个 deviceId 同时只允许一个控制连接，新连接顶替旧连接 |
| 方向 | PC 只发指令，手机只发结果/事件 | 手机不接受「回令」；手机发来的 `instruction` 帧一律丢弃 |

### 5.2 权限与知情同意

- 首次启用时：App 内**明示披露**（"本应用会用无障碍服务读取屏幕并模拟点击，仅在你确认后逐条执行"）+ 引导用户去系统设置开启受限设置与无障碍（Android 13+ 受限设置路径见调研报告 §5.1）。
- **人工 Gate 不可绕过**：`always` 对 phone-control 关闭（§3.3）；审批卡显示 action/目标/风险。

### 5.3 敏感操作额外保护

维护**高危 action 黑名单**（默认全部拒绝，需用户显式配置才开放）：

```
锁屏(ACTION_LOCK)、卸载应用、发短信、拨打电话、付款/转账相关 UI、
删除联系人/相册、修改系统设置、读/写其他应用私有数据
```

`phone_control` 的审批卡对黑名单 action 标注「高危」并**双重确认**（先 allow 一次，再弹一次最终确认）。黑名单具体项需用户决断（§6.3）。

### 5.4 纵深

- 手机端不落地 PC 下发的任意脚本，只执行白名单 action（**非通用 shell**）。
- 设备令牌失效/撤销：edge 的 `disconnectDevice`（`lib/events.js:101-115`）同时踢掉控制连接。
- 审计：PC 端把 instruction/result/approval 决策写入现有 `approval/asked`/`approval/decided` log 通道（`approval-bridge.js` 第 16 行说明是 log-only，恰好用于审计）。

---

## 6. 错误处理与容错

### 6.1 指令执行失败上报

手机端把所有失败统一成 `Result{status:error, error:{code,message}}`，错误码表：

| code | 含义 | PC 端处理 |
|---|---|---|
| `node_not_found` | 目标控件不存在 | 回传 UI 树让 Agent 重新选择器 |
| `ambiguous_match` | 多匹配且未指定 index | 回传候选节点列表 |
| `permission_lost` | 无障碍被关/受限 | fail-closed，提示用户重新开启 |
| `screen_locked` | 锁屏无法操作 | 提示用户解锁 |
| `screenshot_unsupported` | 系统不支持 takeScreenshot | 降级 get_ui_tree |
| `device_offline` | 设备离线 | fail-closed，通知用户 |
| `timeout` | 单条指令超时 | 不重试有副作用 action |

### 6.2 网络中断 / 服务被回收

- **网络中断**：手机端缓冲**最多 1 条**进行中的 instruction 结果，重连后由 PC `replayPending` 重发未决指令；`get_ui_tree/screenshot/get_state` 可安全重试，有副作用 action 不自动重试。
- **AccessibilityService 被系统禁用/回收**：`onUnbind` 发 `accessibility_disabled` 事件；PC 端 `control-plane` 收到后把所有 pending 设备指令 fail-closed，并在 DSH 会话中提示用户重新开启。
- **保活**：受 OEM 杀后台影响（前文调研：小米/华为/OPPO/vivo 均需引导白名单），v1 用 `FOREGROUND_SERVICE` + 引导「电池无限制/自启动/后台活动」；**不做** root/静默保活。

### 6.3 待确认（本设计的前提条件，未决项）

| # | 待确认项 | 原因 / 默认建议 |
|---|---|---|
| 1 | **Android 侧是 greenfield**，需求中三个 .kt 文件不存在 | 需你确认接受「从零新建 Android 工程」 |
| 2 | 控制通道走 **edge 自有 WS** 还是沿用 SSE+POST | 默认 WS（§2.1），需你确认 |
| 3 | **最低 Android API level** | 默认 API 30（截图免 MediaProjection），低于 30 需另做投屏授权 |
| 4 | **单设备 vs 多设备目标选择** | 默认 v1 单设备（会话发起设备）；多设备需 deviceId 显式传入，需你确认 |
| 5 | **高危 action 黑名单**（锁屏/卸载/短信/支付等） | 需你确认完整清单 |
| 6 | **分发方式**（Play vs 侧载/企业分发） | 决定受限设置引导与 Play 无障碍政策合规文案（见调研报告 §5） |
| 7 | 控制通道端口复用 edge `edgePort` 还是独立端口 | 默认复用 edge（含隧道穿透），需你确认 |

---

## 7. 性能与边界

| 指标 | 目标值 | 依据 / 备注 |
|---|---|---|
| 端到端延迟 P99（Agent 决策 → 手机执行完成 → 结果回传） | **内网 < 500ms；隧道 < 1.5s** | 不含 LLM 决策时间；指令执行本身（tap）通常 < 100ms |
| 截图回传带宽 | 单帧 ≤ 200KB（JPEG maxWidth 1080） | 按需拉取，不推流 |
| 手机端内存占用 | 峰值 ≤ 150MB | 无 Node/PRoot，仅 WebView + 无障碍 |
| 手机端前台 CPU | 平均 < 5%（无指令时 < 1%） | 无本地推理 |
| 电量 | 不高于普通 WebView 前台应用 | 不做静默保活，避免后台常驻耗电 |

> 结论：本方案手机端是**瘦客户端**，性能/发热问题显著优于「手机本机跑 Ubuntu+Node+DSH（dsh-Go 本机模式）」；瓶颈仍在**链路（隧道/长连接）**而非手机算力（沿用 `../research/research-report-web-to-android.md` §7 结论）。

---

## 8. 核心接口定义（签名，非实现）

### 8.1 PC 端 `lib/control-plane.js`（新增）

```ts
export interface ControlInstruction {
  instructionId: string
  sessionId: string
  deviceId?: string
  action: 'tap'|'input_text'|'swipe'|'launch_app'|'back'|'home'|'recents'|'wait_ui'|'get_ui_tree'|'screenshot'|'get_state'
  payload?: Record<string, unknown>
  timeoutMs: number
  issuedAt: number
}
export interface ControlResult {
  instructionId: string
  status: 'ok'|'error'|'cancelled'|'timeout'
  data?: Record<string, unknown>
  error?: { code: string; message: string }
  finishedAt: number
}
export function createControlPlane({ config, log, pairing, hub }): {
  handleUpgrade(req, socket, head): void
  execute(deviceId: string|undefined, instruction: ControlInstruction): Promise<ControlResult>
  onDeviceOffline(deviceId: string): void
  replayPending(deviceId: string, send: (m: unknown) => void): void
  pendingCount(): number
}
```

### 8.2 PC 端 `phone_control` 工具（供 Agent）

```
工具名: phone_control
参数:  { action: string, payload: object, deviceId?: string }
返回:  { status, data?, error? }
```

审批卡摘要（复用 `summarize()`，扩展 action/selector 展示）：

```
phone_control · tap "设置" (com.android.settings)  [高危/普通]
```

### 8.3 手机端 `InstructionExecutor`（greenfield）

```kotlin
sealed class ActionResult {
    data class Ok(val data: Map<String, Any?>) : ActionResult()
    data class Fail(val code: String, val message: String) : ActionResult()
}
interface InstructionExecutor {
    suspend fun run(frame: InstructionFrame): ActionResult
}
class AccessibilityInstructionExecutor(private val svc: AccessibilityService?) : InstructionExecutor
```

---

## 9. 未来扩展预留

- **多设备同时控制**：`deviceId` 已入帧结构；`control-plane.connections` 已按 deviceId 分桶；仅需在 PC 端加目标选择 + 并发批处理。v1 单设备即可。
- **跨网络（4G/5G）**：控制通道与现有 Web UI 同走 `publicBase`（cloudflared/SakuraFrp/Tailscale），天然可跨网；4G 下需评估延迟抖动（可复用 §7 隧道可靠性：双隧道 failover 为 P1 建议）。
- **语音唤醒**：手机端后续加「手动触发 + SpeechRecognizer 转文字」入口，语音结果作为**任务触发源**进入同一人工 Gate（不改本设计架构）；系统级免唤醒词（HotwordDetectionService）为 `@SystemApi`，不纳入 v1。
- **MCP 化**：控制通道成熟后，可把 `phone_control` 暴露为 MCP 工具，让外部 Agent 复用（本设计预留 action 表即 MCP schema 雏形）。
- **回退到 SSE+POST**：若 WS 在特定隧道（SakuraFrp 免费档）上不可用，控制通道可整体切换为 SSE 下行 + POST 上行，帧结构不变。

---

## 附：一句话结论

> 手机端作为「WebView（复用 DSH Web UI）+ AccessibilityService（本机执行）+ WebSocket 控制通道」的瘦客户端，PC 端 DSH Agent 通过强制人工 Gate 下发 `phone_control` 指令，是本路线在**最小改动、最大复用、可控风险**下的推荐组合；其前提是确认 §6.3 的 7 个待确认项。
