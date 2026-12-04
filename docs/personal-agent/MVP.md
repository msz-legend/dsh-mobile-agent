# Personal Agent 方案选型与迭代链路（MVP）

本文回答两个问题：

1. 在当前 `dsh-mobile-bridge` 的约束下，Personal Agent **最多能安全地拿到哪些手机数据**；
2. 事件触发 + 熄屏/锁屏处理，按什么版本迭代落地，成本最低的 MVP 是什么。

所有关键结论都给出一手资料链接；不靠推测。

---

## 1. 硬约束（来自项目 handoff §16/§17，不可突破）

- C3 长期红线：不真实通话、不真实短信、不解锁/移除锁屏、不开设备管理员、不代授权限。
- C2 页面红线：blocklist 命中包/关键词不学习、不上报。
- Wi-Fi/移动网络相关操作不碰。
- 任何方案不能自动绕过 secure keyguard。`KeyguardManager.requestDismissKeyguard()` 官方明确：安全锁屏且非 trusted 时只弹凭据 UI，Activity 还必须是 showWhenLocked 或可见，否则 `onDismissError`（`https://developer.android.com/reference/android/app/KeyguardManager#requestDismissKeyguard(android.app.Activity,%20android.app.KeyguardManager.KeyguardDismissCallback)`）。

---

## 2. 最大安全数据面（选型边界）

| 数据 | 安全等级 | 依据 | 本 MVP 是否采集 |
|---|---|---|---|
| 屏幕 `on/off/dozing/unknown` | 低 | `Display.getState()`；官方 `PowerManager.isInteractive()` 文档明确不等于屏幕亮灭，要求用 Display 判断（`https://developer.android.com/reference/android/os/PowerManager#isInteractive()`） | ✅ |
| 前台包名 | 中 | 无障碍 `TYPE_WINDOW_STATE_CHANGED` 事件自带 packageName，无需读文本 | ✅ |
| 通知**元数据**（包名/渠道/id/时间/哈希标题） | 中-高 | `NotificationListenerService.onNotificationPosted()` 与 `StatusBarNotification.getPackageName()/getChannelId()/getKey()/getPostTime()`；服务必须声明 `BIND_NOTIFICATION_LISTENER_SERVICE` 且由用户特殊权限页授权，low-RAM/工作资料受限（`https://developer.android.com/reference/android/service/notification/NotificationListenerService`） | ✅（用户授权后） |
| 通知正文/窗口文本/输入框/剪贴板 | 高 | 属用户隐私内容，C2/C3 之外仍需单独授权 | ❌ |
| 整屏截图/录屏 | 极高 | 需 `MediaProjection` 或无障碍截屏，且用户授权 | ❌（手工指令才可用） |
| UsageStats/位置/健康 | 高 | 特殊权限，超出事件触发 MVP 需要 | ❌ |

**结论**：当前 MVP 采集屏幕状态、前台包名与用户授权后的通知元数据（不含正文）；这是“能拿到数据的最多安全范围”中风险最低且足够驱动自动化的部分。

---

## 3. 为什么这样设计事件与熄屏处理（网络证据）

### 3.1 事件来源

- 无障碍事件：`AccessibilityService.onAccessibilityEvent()` 在 XML 声明的 eventTypes 范围内回调，`canRetrieveWindowContent` + `FLAG_RETRIEVE_INTERACTIVE_WINDOWS` 才能读交互窗口（`https://developer.android.com/reference/android/accessibilityservice/AccessibilityService`）。本 MVP **不读节点文本**，只用 `TYPE_WINDOW_STATE_CHANGED` 的 packageName。
- 屏幕状态：不能靠 manifest 静态注册 `ACTION_SCREEN_ON/OFF`。Android Broadcast exceptions 文档说明 API 26+ 静态接收隐式广播受限，豁免列表不包含屏幕事件（`https://developer.android.com/guide/components/broadcast-exceptions`）。因此用 `DisplayManager.registerDisplayListener()` 动态监听，`Display.getState()` 取值。
- 后台任务：WorkManager 是官方推荐的可延迟后台任务方案，支持约束和链式任务（`https://developer.android.com/develop/background-work/background-tasks`）。本 MVP 的“熄屏延迟队列”在 PC 侧内存实现；若需跨进程重启存活，V1.1 改成 WorkManager + 本地持久化。

### 3.2 熄屏/锁屏为什么不能硬做

- AOSP `PhoneWindowManager.interceptMotionBeforeQueueingNonInteractive()`：Display off 且 `shouldDispatchInputWhenNonInteractive()` 为 false 时直接 `return 0`，motion 不会进入普通窗口；`shouldDispatchInputWhenNonInteractive()` 对 `Display.STATE_OFF` 直接返回 false。只有屏亮+keyguard 显示时输入才送给 keyguard。源码镜像：`https://cs.android.com/android/platform/superproject/main/+/main:frameworks/base/services/core/java/com/android/server/policy/PhoneWindowManager.java`
- `InputDispatcher.injectInputEvent()` 本身没有 “screen off → drop” 判断，问题出在策略层。源码：`https://cs.android.com/android/platform/superproject/main/+/main:frameworks/base/services/inputflinger/dispatcher/InputDispatcher.cpp`
- scrcpy 虚拟显示：`--new-display` 可创建独立显示并在其中启动 App；但 issue #6787 记录物理屏熄屏后虚拟显示约 10 秒变黑，`--stay-awake` 仅插电有效（`https://github.com/Genymobile/scrcpy/issues/6787`）。PR #7019 记录 Android 17 从 Dozing 启动 `--new-display` 完全无帧，需主动注入 POWER 唤醒（`https://github.com/Genymobile/scrcpy/pull/7019`）。这说明虚拟显示不是零成本银弹。
- Shizuku：通过 root/ADB 启动 server，让普通 App 以 binder 代理方式调用系统 API；ADB 权限有限且随版本不同，隐藏 API 限制需绕过（`https://github.com/RikkaApps/Shizuku`）。只能作为可选提权通道，不能作为默认。

**结论**：熄屏时默认不执行坐标/截图/UI 树类动作；排队等亮屏。锁屏必须停在当前安全边界，等用户解锁；不自动解锁、不尝试 Device Owner/Root 绕过。

---

## 4. 迭代链路与选型

### V0.1 — 最小成本 MVP（当前已搭建）

- 目标：事件可观测 + 可复盘，零权限扩张、零外部服务。
- 成本：约 2–3 人天；云成本 ¥0。
- 选型：
  - 触发源：屏幕状态 + 前台包名。
  - 执行姿态：**shadow 默认**。规则命中后只产出决策并入 SSE，不真正操作手机。
  - 数据外发：仅本机 PC；不上传云端、不写通知正文。
- 依据：上述 ACL + 广播限制 + Display 文档；shadow 模式来自审批门既有设计（`lib/plan-runner.js`）。
- 已实现：`EventEnvelope` 白名单、规则存储（默认空）、规则引擎（C2/C3 二次校验、cooldown、screen gate、deferred queue）、control-plane 事件入口、Android 侧 DisplayManager 事件发送、单元测试。

### V0.2 — 白名单自动执行（需用户选择）

- 目标：在明确白名单内允许自动执行低风险计划。
- 成本：+3–5 人天；仍需人工审批首轮。
- 选型分歧 A：是否把 `mode: execute` 用于某些规则？
  - 推荐：只对用户在规则里显式写 `mode: 'execute'` 且包名在白名单才执行；继续走 planRunner 审批。
  - 不推荐：全局默认 execute。

### V1.0 — 通知元数据触发（需用户选择）

- 目标：通知到达时按包名/渠道触发，例如“收到某 App 通知 → 记录/Planning”。
- 成本：+5–8 人天（新增 `NotificationListenerService` 授权引导 + 元数据哈希）。
- 依据：NotificationListenerService 官方权限模型同上。
- 风险：用户需手动开特殊权限；正文一律不上报，只做哈希。

### V1.1 — 熄屏可靠性增强：延迟队列（已实现）

- 目标：熄屏/Doze 下不硬做坐标手势，把依赖屏幕的步骤排队，亮屏后自动放行；语义动作照常执行。
- 成本：已包含在 V1.0 实现中，0 新增权限、¥0 云成本、约 +1 人天。
- 实现要点：
  - 能力标记与 `CapabilityCatalog.kt` 对齐：`swipe/screenshot/observe/get_ui_tree/wait_ui` 延后；坐标 `tap` 延后；selector `tap`、`input_text`、`launch_app` 不延后（走 `performAction` / intent）。
  - 队列最长保留 5 分钟，过期直接丢弃，避免解锁后补做陈旧动作。
  - 亮屏事件自动触发 `drainDeferred()`；放行前重新做 C2/C3 与 screenState 校验。
  - 决策经 SSE 广播：`deferred-screen-off` / `released` / `deferred-expired`。
- 依据：`PhoneWindowManager` 在 Display off 时丢弃 motion；`InputDispatcher` 本身没有 screen-off 硬拦截（见 §3.2）。WorkManager 只用于后续跨进程持久化版本，不作为本版本依赖。

### V1.2 — 延迟队列持久化（未实现）

- 目标：把 PC 内存队列改成持久化 + WorkManager，避免 PC 重启丢任务。
- 成本：+5–10 人天。
- 依据：WorkManager 官方定位为可延迟后台任务首选（`https://developer.android.com/develop/background-work/background-tasks`）。

### V1.3 — 虚拟显示 / Shizuku（不默认推荐）

- 目标：尝试在物理屏熄屏时于虚拟显示内执行 UI 自动化。
- 成本：+15–30 人天，且需处理 scrcpy issue #6787 / PR #7019 的黑色帧与唤醒问题；Shizuku 需 ADB/Root 授权。
- 结论：作为实验分支，不纳入主线 MVP。

---

## 5. 用户已确认的选择（2026-12-02 09:07）

| 分歧 | 用户选择 | 落地动作 |
|---|---|---|
| 触发范围 | **+通知元数据** | 新增 `NotificationEventService`，上报包名/渠道/key/时间/标题哈希；正文一律不上报 |
| 执行姿态 | **白名单 execute** | 规则需显式 `mode:'execute'` 且命中 `packageAllowlist`；仍走 `planRunner` 审批门 |
| 数据外发 | **本机+SSE 元数据** | 规则只存本机 PC；事件决策经现有 SSE 广播，不含正文/截图 |

> 未选方案：UsageStats/位置（特殊权限，超出 MVP）；全局 execute（违背审批门）；云端+原文（超出安全范围）。

---

## 6. 当前实现文件

- `lib/personal-agent/event-envelope.js`：事件白名单与归一化。
- `lib/personal-agent/rules-store.js`：规则校验与本机持久化。
- `lib/personal-agent/rule-engine.js`：匹配、C2/C3、cooldown、screen gate、deferred。
- `lib/personal-agent.js`：组装入口。
- `lib/control-plane.js`：`type:'event'` 接入 Personal Agent。
- `index.js`：创建并注入 Personal Agent。
- `android/app/src/main/java/com/dsh/mobilebridge/InstructionExecutor.kt`：`Display.getState()` 上报。
- `android/app/src/main/java/com/dsh/mobilebridge/AccessibilityServiceImpl.kt`：屏幕状态/前台包名事件。
- `android/app/src/main/java/com/dsh/mobilebridge/NotificationEventService.kt`：通知元数据事件（V1.0）。
- `android/app/src/main/AndroidManifest.xml`：声明通知使用权与监听服务。
- `android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt`：`DmbNative.openNotificationAccess()` 授权入口 + eventSender 接线。
- `test/personal-agent.test.mjs`：6 个单元测试（含 V1.1 延迟队列/过期/语义动作分支）。

验证：`node --check` 全部通过；`node --test test/personal-agent.test.mjs` 6/6 通过；`:app:compileDebugKotlin` 与 `:app:assembleRelease` 均通过；Release APK 已验签：`dist/dsh-mobile-agent-0.8.1-personal-agent-v1.1-release.apk`。

### 6.1 白名单 execute 规则示例

规则文件：`~/.dsh/dsh-mobile-agent/personal-agent-rules.json`。默认空；下面示例需用户自行写入，且仍会经过 `planRunner` 审批门。

```json
{
  "version": 1,
  "rules": [
    {
      "id": "notify-plan",
      "mode": "execute",
      "trigger": { "event": "notification_posted", "packageName": "com.example.app" },
      "conditions": {
        "screenState": "on",
        "packageAllowlist": ["com.example.app"]
      },
      "action": {
        "type": "plan",
        "steps": [
          { "cap": "observe", "args": {} }
        ]
      },
      "cooldownMs": 60000
    }
  ]
}
```

> `make_call` / `send_sms` / C3 能力即使写进规则也会被 `validateRule()` 与规则引擎双重拒绝。

---

## 7. 手机工具表面迭代（2026-12-02 09:50）

用户要求把工具列表拆细、封装并减少调用次数；依据 Anthropic《Writing effective tools for AI agents》（https://www.anthropic.com/research/writing-tools-for-agents）、《Define tools》（https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools）、《Building effective agents》（https://www.anthropic.com/research/building-effective-agents）与本机 `tool-design.md`：少量高价值工具、把相关操作合并为有界 action、内部封装多步、返回语义稳定标识。用户选择四项都做：原子工具展开、`phone_flow` 一次审批跑多步、`screenshotRef`、`app_memory` 纳入手机模式门控。

### 7.1 新工具表面

- 15 个非 C3 原子工具（`lib/atomic-phone-tools.js`）：`phone_tap`、`phone_input_text`、`phone_swipe`、`phone_launch_app`、`phone_back`、`phone_home`、`phone_recents`、`phone_wait_ui`、`phone_get_ui_tree`、`phone_screenshot`、`phone_observe`、`phone_get_state`、`phone_set_brightness`、`phone_set_volume`、`phone_show_notification`。`make_call`/`send_sms` 不提供独立工具，C3 继续硬拦。
- `phone_flow`：一次 `validatePlan` + 一次设备审批 + 一次 `run_plan` 下发完整计划；`make_call`/`send_sms` 在审批前被拒绝。原 `phone_control` / `run_plan` 保留为兼容别名。
- `vision_locate`：优先接收 `screenshotRef`（`screenshot://sha256`，由 `phone_screenshot` / `phone_observe` 在本进程返回），无需把 base64 带进对话；仍兼容 `imageBase64 + width + height`。无效/过期 ref 返回 `screenshot-ref-invalid`。
- 手机模式门控 `PHONE_MODE_TOOL_NAMES` 加入全部原子工具、`phone_flow`、`app_memory`、`vision_locate`；原有 `phone_control` / `run_plan` 只是兼容别名。

### 7.2 验证

- `npm run check` 与 `npm test` 全通过；新增 `test/phone-tool-surface.test.mjs` 4 用例（15 原子工具、C3 审批前拦截、一次审批一次下发、screenshotRef 进程内解析）。
- `test/static-contracts.test.mjs` 新增 C17b：验证原子工具/`phone_flow` 注册、`app_memory` 门控与 C3 硬拦。
- 结果：常见单步操作从「打开大 tool schema + 选 action」变为直连原子工具；多步流程从每步审批收敛为一次 `phone_flow` 审批；视觉定位不再传大 base64。

---

## 8. 备注

本方案刻意不实现“熄屏自动唤醒”“自动解锁”“Device Owner/Root 绕过”。这些都有明确系统边界或项目红线，属于 V1.2 实验分支，不进 MVP。

---

## 9. PC 控制台落地（2026-12-02 22:05）

### 9.1 用户决定
- 通知与通道卡：收成半宽（与「应用自动学习」竖排并置）。
- 设置面板：保持全宽，不做 ~640px 设置抽屉压缩。
- 最近决策：加结果筛选 + 导出 JSON。
- 界面风格沿用 `原型\PC-整体UI-设计稿.html`（纸底 + 双层边框卡片 + mono eyebrow + 重绿强调）。

### 9.2 实现
- 服务端（`lib/routes.js`，全部 loopback-only）：
  - `GET /plugins/dsh-mobile-bridge/personal-agent/state.json` → rules / decisions / whitelist / screenState / deferredCount / rulesPath / skills。
  - `POST /personal-agent/rules`（upsert 单条规则）、`POST /personal-agent/rules/delete`（按 id 删除）。
- 决策留痕（`lib/personal-agent/rule-engine.js:102-116`）：内存环形数组，上限 50 条，`emitDecision` 时先记录再广播；`history()` 只读返回；不落盘、不含通知正文。
- 正文白名单（`lib/personal-agent/event-envelope.js`）：`notificationContentPackages()` 暴露 PC 侧过滤名单，来源 `DSH_PERSONAL_AGENT_CONTENT_PACKAGES`。
- 前端（`client.js`）：新增 `usePersonalAgent` / `PaBoundary` / `PersonalRulesCard` / `PersonalSkillsCard` / `PersonalWhitelistCard` / `PersonalDecisionsCard`，作为桌面端第 06–09 组接在「通知与通道」之后，复用分组自动编号。
- 样式仍走 CSS 覆盖层（不改组件结构）：新增 `.dmb-pa-row`/`.dmb-tag`/`.dmb-filter`/`.dmb-decision`/`.dmb-pa-empty`/`.dmb-btn.small`。

### 9.3 边界
- 白名单在面板里只读：真正决定「是否上报 title/text」的是手机端 `NotificationEventService.CONTENT_PACKAGES`（Kotlin 常量），PC 侧只是第二道过滤；改 PC 名单不会让手机多上报。
- Skill 卡只提供「验证（promote）」，不提供手动运行：重放必须有事件带来的包名/指纹上下文，否则严格匹配必然失败。
- 决策卡只读，不提供「重放这条决策」，避免绕过审批。

### 9.4 验证
- `npm run check` 通过；`npm test` 142/142 通过（新增 `test/personal-agent-routes.test.mjs` 2 用例：状态聚合 + 规则增删；非 loopback 403；C3 规则被 `blocked-cap` 拒绝）。
- 前端为语法/结构级验证；真实面板需重启一次 DSH 让新路由生效后再人工确认。
