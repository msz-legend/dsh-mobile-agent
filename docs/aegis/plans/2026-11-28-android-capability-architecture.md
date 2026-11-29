# 实施计划：安卓端「能力探测 + 能力路由」架构

> 日期：2026-11-28 | 依据：已批准 spec `docs/superpowers/specs/2026-11-28-android-capability-architecture-design.md`（用户 m04062 审核通过）
> 性质：**本文件是实施计划，不是实现**。执行需用户授权后按本计划逐任务落地；每任务完成才推进下一任务。
> 目录：手机端 Kotlin 代码在 `android/app/src/main/java/com/dsh/mobilebridge/`，PC 插件在仓库根 `lib/` + `index.js`。

## Aegis Visibility

引入新的 `Capability` 契约、新 owner（`capabilities/` 包 + Router + Probe）、DSL 计划入口与画像持久化，属于新 surface + 共享契约 + 审批门（安全边界）变更，需要可审计、可单测、有迁移与退休路径的耐久计划；因此写此计划而非 Planless Slice。

## 范围 / 验收 / 计划依据

- **来源**：approved spec（用户 4 项确认：声明式 DSL / 分级审批 / 画像可视化 UI / 四品牌降级矩阵）+ 用户 m03846「能力封装成方法、安装时学习、智能决策」+ m04062「审核通过，开始下一步」。
- **场景**：跨品牌安卓；首次配对学习画像；PC Agent 把高层意图拆成声明式计划；手机 Router 校验→分级审批→执行→降级→结构化回传。
- **验收证据**：每能力 probe/execute/fallback 单测；Router 分级审批 E2E；DSL schema 越权拦截测试；画像 UI 覆盖保留测试；四品牌 mock 降级测试；`npm test` + `npm run check` + Gradle 构建全绿；真机（HONOR Android 10）回归。
- **不在范围**：HarmonyOS NEXT 原生兼容；通用脚本沙箱；移除/削弱强制人工审批；改动静默契约文件却不同步断言与文案。

## Baseline / 授权引用

- `docs/superpowers/specs/2026-11-28-android-capability-architecture-design.md` — 唯一设计依据（159 行，用户已批准）。
- 现有代码事实（已核实）：`lib/phone-control.js` 15 个 action enum + 8 项最小禁止集；`lib/control-plane.js` 单指令 `execute` + 幂等 + fail-closed；`lib/approval-bridge.js` `requestDeviceApproval`/`decide`/fail-closed（noAlways 对 phone_control 生效）；`index.js:135-183` `createPhoneControlTool`；Android `InstructionExecutor.kt` 现为 `when(action)` 单文件分发，`MainActivity.kt` 含扫码/深链/配对/WebView cookie 同步；无 Kotlin 单元测试依赖（build.gradle.kts 无 testImplementation）。
-  infra 基线：`npm test` 全绿（approval 18 + index-inject 4 + control-plane 12 + gate 8 + e2e 9 + 其余）、`npm run check` 全绿；Gradle wrapper 8.6 + JDK21 + SDK35/minSdk29 可构建；真机 HONOR KKG-AN00 Android 10（YXDBB20902201027）USB + `adb reverse tcp:8787` 可用。

## 兼容边界

- 保留现有 `action` 名兼容映射：15 个 action 及 payload 字段不变；`phone_control` 单指令入口（`index.js` createPhoneControlTool + POST /phone-control/invoke）继续工作，已通过的 E2E 不打断。
- 审批门位置不变：复用 `approval-bridge`，Router 是新调用入口，不新开审批通道；分级审批只是同一 bridge 的多次/批量调用。
- DSL 是增量入口（新 action `run_plan` 或新端点，见任务 6 的决策记录），不替换单指令路径。
- 禁止集（8 项）在 Router 层硬拦截，不进能力注册表。

## Change Necessity

- 用户可见需求：跨品牌可用、安装时学习、智能决策、能力成方法。
- 无变更/仅文档不够：现有 `InstructionExecutor.kt` 是单体 `when`，无画像、无探测、无降级元数据、无分级审批编排，无法满足"按实测能力决策 + 原子化 + 可单测"。
- 最小代码边界：新增 Kotlin `capabilities/` 包（Capability 接口 + Registry + Probe + Profile + Router）、扩展 PC 端 DSL 校验/画像读取/计划入口、配套测试；保留旧 action 映射与单指令路径。

## Ripple Signal Triage

- 触发：新增公共契约（`Capability` 接口、DSL schema、画像字段）、持久化（画像本地存储 + PC 同步）、审批安全边界、producer/consumer（PC Agent 产计划 / 手机 Router 消费）。
- 规范 owner：`CapabilityRegistry` 是能力唯一真源；画像真源在手机 `DeviceCapabilityProfile`，PC 只读副本；DSL schema 真源在 PC `lib/phone-plan-schema.js`（新建）。
- 风险：双写画像、脚本伪装 riskLevel、旧 action 与新能力双 owner 并存。相应任务必须带兼容映射与退休触发（见任务 9）。

## Plan Pressure Test

- owner/contract/retirement：能力 owner 明确，旧 `when` 分发迁移后退休为兼容薄适配层；vanilla 通过。
- 架构一致性：三层与 spec §1 对齐；品牌不写死分支，仅探测字段驱动；通过。
- 验证范围：JS 单测 + Kotlin 单测 + 真机 E2E 全覆盖；通过。
- 任务可执行：每任务有确切文件与命令；通过。结果：**proceed**。

## TDD Route

- mode：`auto`；decision：`strict`；authority：用户已批准 spec §8 明确要求每能力单测 + Router 审批门 E2E + DSL 越权测试，且涉及审批安全边界与共享契约（strict 信号成立）。
- test posture：行为/契约/权限/持久化任务先写失败测试（RED）→ 最小实现（GREEN）→ 必要重构；纯配置/文档任务可 light。
- verification：`node --test`/`npm test`、`npm run check`、Gradle `test`/`assembleDebug`、真机 E2E。

---

## 任务分解（按顺序，逐任务验证后推进）

### 任务 1 — Kotlin `Capability` 契约 + `CapabilityRegistry`（能力原子化骨架）

- 文件（新建）：`android/app/src/main/java/com/dsh/mobilebridge/capabilities/Capability.kt`、`CapabilityRegistry.kt`、`CapResult.kt`、`ExecContext.kt`、`RiskLevel.kt`。
- 目的：把 spec §2 接口落成代码，`id`/`minSdk`/`requiredPermissions`/`riskLevel`/`probe`/`execute`/`fallback` 可见；Registry 以 id 索引，重复 id 注册报错。
- 最小变更：仅接口 + 注册表 + 值对象；不接旧分发。
- 兼容：不影响现有 15 action。
- TDD（RED→GREEN）：先写 `CapabilityRegistryTest`（同 id 重复注册抛错、按 id 取出、未知 id 返回 null）；再实现。
- 验证：`gradlew test` + `assembleDebug`；**任务 1 与任务 2 需一起执行**（任务 2 先加 kotlin test 依赖，否则任务 1 的测试跑不起来）。
- 退休：无。

### 任务 2 — Kotlin 单元测试基础设施

- 文件（修改）：`android/app/build.gradle.kts` 加 `testImplementation(kotlin("test"))` + `testOptions { unitTests.isReturnDefaultValues = true }`。
- 目的：让任务 1/3/4/5/6 的 Kotlin 单测可运行。
- 验证：`gradlew test` 至少执行到任务 1 的 registry 测试。
- 风险：`kotlin("test")` 需 `kotlin-android` 插件已应用（已是）；若离线依赖缺失，走 aliyun 镜像（既有 init script 已配）。

### 任务 3 — 15 个原子能力类（含 4 新增）+ 旧 action 兼容映射

- 文件（新建，按职责分文件避免单文件膨胀）：`capabilities/actions/` 下 `TapCapability.kt`、`InputTextCapability.kt`、`SwipeCapability.kt`、`LaunchAppCapability.kt`、`GlobalActionCapability.kt`（back/home/recents 三 id）、`WaitUiCapability.kt`、`GetUiTreeCapability.kt`、`ScreenshotCapability.kt`、`GetStateCapability.kt`、`SetBrightnessCapability.kt`、`SetVolumeCapability.kt`、`MakeCallCapability.kt`、`SendSmsCapability.kt`；`capabilities/CapabilityMapping.kt`（旧 action→能力 id + 参数透传）。
- 目的：spec §2「每能力一类」；风险分级写进类（HIGH：tap/input_text/make_call/send_sms + 删除类；LOW：其余）；`fallback` 给可读原因；`probe` 只读检查前置。
- 最小变更：把 `InstructionExecutor.kt` 里现有 handler 逻辑**迁移**到能力类，不在原处复制第二份。
- 兼容：`CapabilityMapping` 保留 15 action 名，Old `when` 改为「查映射→Registry→execute」薄适配层（任务 9 退休点）。
- TDD：每个能力至少 1 个 probe/execute/fallback 单测（权限缺失、SDK 不足、降级原因）；先 RED 后实现。
- 验证：`gradlew test` 全绿；`assembleDebug`；真机 smoke（旧 action 路径仍 work）。

### 任务 4 — 安装时学习：`CapabilityProbe` + `DeviceCapabilityProfile` + 本地持久化

- 文件（新建）：`capabilities/DeviceCapabilityProfile.kt`（data class：brand/oem/api/accessibility/screenshot/writeSettings/webView/keepAlive/installedApps/uiTreeReadability + manual 覆盖标记）、`capabilities/CapabilityProbe.kt`（只读探测，产出画像）、`capabilities/ProfileStore.kt`（本地 JSON + 手动值保留规则）。
- 文件（修改）：`MainActivity.kt` 配对成功后调用一次 probe 并存画像（挂到既有 effect，不新开通道）。
- 目的：spec §3；探测只读、不可用标 unavailable+原因、manual 标记不被探测刷新抹掉。
- 兼容：不改配对/审批；probe 失败不阻塞连接（记录原因）。
- TDD：probe 各字段单测（mock Context/权限）、manual 覆盖保留/清除测试；先 RED。
- 验证：`gradlew test`；真机首次配对生成画像（logcat 可查）。

### 任务 5 — PC 端画像同步 + Agent 可读入口

- 文件（新建）：`lib/phone-profile.js`（PC 侧画像只读缓存 + 校验，接受手机上报的结构）。
- 文件（修改）：`lib/control-plane.js`（`handleMessage` 增 `profile` 事件帧，写入缓存而非当成指令结果）；`index.js`（注入 profile store；把画像注册为 agent 可读：优先 `ctx.tools.register` 一个只读 `phone_profile` 工具 + `ctx.systemPrompt.section` 一行说明，disposer 放插件 effect 内）；`lib/routes.js` 增加 loopback-only `GET /phone-profile.json`（供 UI/调试）。
- 决策记录（spec §10 待决项）：PC Agent 读画像 = **agent 工具入参 + 一行 systemPrompt 提示**（工具返回画像 JSON，不把整份画像塞进每段 system prompt）；disposer 随插件 effect 回收。使用 `defineTool` 时作者 schema 每个 object 节点必须显式 `additionalProperties`。
- 目的：让 PC Agent 能拿画像做决策；不新开审批通道。
- 兼容：未上报画像时 Agent 工具返回 unavailable，不阻塞。
- TDD：profile 帧解析/校验、重复上报覆盖、未上报默认、工具 schema 合法性（`assertSupportedJsonSchema`）；先 RED。
- 验证：`node test/phone-profile.test.mjs`；`npm test`；`npm run check`；HMR 后真机上报画像，PC 工具可读到。

### 任务 6 — DSL 计划 schema + 分级审批编排（PC 侧 `run_plan` 入口）

- 文件（新建）：`lib/phone-plan-schema.js`（声明式 DSL 校验：仅 steps{call,args} + on_failure + 步数上限；拒绝条件/循环/代码/未知字段/改写 riskLevel）、`lib/plan-runner.js`（按能力 riskLevel 分组：连续 LOW 合并一批调用一次 `requestDeviceApproval`，HIGH 先提交 LOW 批再单独弹卡；批内失败按 on_failure）。
- 文件（修改）：`lib/phone-control.js` 增 `run_plan` action + payload.plan；`index.js` createPhoneControlTool 的 invoke 识别 run_plan → 走 plan-runner（仍经 bridge，不绕过）；`PHONE_CONTROL_SCHEMA` 增 `plan` 字段描述。
- 决策记录（spec §10 待决项）：DSL 传输 = **复用现有 phone_control 单指令通道 + 新 action `run_plan`**，不新开 HTTP 端点，沿用 loopback/鉴权/审批；手机 Router 解析 plan。
- 目的：spec §4/§5；风险分级由能力静态属性决定，脚本无法伪装。
- 兼容：旧单 action 路径不变。
- TDD：DSL 非法字段/超步/循环/注入/伪装 riskLevel 被拒；分级审批顺序（LOW 批一次、HIGH 单独、批内失败 stop_and_report）；先 RED。
- 验证：`node test/phone-plan.test.mjs`；gate/e2e 全绿；`npm test`/`npm run check`。

### 任务 7 — 手机端 PlanRouter（校验→降级→执行→结构化回传）

- 文件（新建）：`capabilities/PlanRouter.kt`（解析 plan JSON；逐 step：禁用集拦截 → Registry 查 cap → available/权限前置校验 → execute → fallback；组装 `{ok,capability,data,error,suggestion}` 结构化结果；步数上限/超时）。
- 文件（修改）：`InstructionExecutor.kt` 的 `when` 增 `run_plan` 分支交由 PlanRouter；`WebSocketManager.kt` 无需改（同一 result 帧通道）。
- 目的：spec §4 手机侧执行与降级；失败带修复建议，不静默。
- 兼容：禁用集校验同时存在于 PC（任务 6）与 Router（双保险）。
- TDD：禁用集拦截、未注册 cap 拦截、前置失败降级、结构化错误含 suggestion、步数上限；先 RED。
- 验证：`gradlew test`；真机 E2E 跑一个两份 LOW + 一份 HIGH 的 plan。

### 任务 8 — 画像可视化 UI（APP 内）

- 文件（新建）：`android/app/src/main/res/layout/activity_profile.xml`、`ProfileActivity.kt`（展示画像各项 + 重新学习按钮 + 逐项手动开关/值覆盖 + 清除覆盖）。
- 文件（修改）：`AndroidManifest.xml` 注册 Activity；设置页/状态条加入口按钮；`strings.xml` 文案。
- 目的：spec §3 用户确认⑤；manual 标记与保留规则落到 UI。
- 兼容：入口不影响配对与审批。
- TDD：manual 覆盖在重新学习后保留/清除回探测值（ProfileStore 单测，任务 4 已覆盖核心，UI 加 instrumented 或纯逻辑测试）。
- 验证：`assembleDebug`；真机打开画像页、改一项、重新学习后值仍在。

### 任务 9 — 品牌降级矩阵落地（探测字段驱动，不写死品牌分支）

- 文件（修改）：`capabilities/CapabilityProbe.kt` 增华为/小米/OPPO/vivo 已知限制的探测项（keepAliveReliability、restrictedSettingsRequired、bgNetworkRestricted、oem）；`fallback` 文案按画像字段给路径提示；`lib/phone-profile.js` 同步字段；README 更新。
- 目的：spec §6 四品牌专项；代码无 `if (brand == huawei)`。
- TDD：mock 画像测各降级路径（四品牌 + 通用项）；先 RED。
- 验证：`gradlew test` + JS 单测；真机 HONOR 走 keepAliveReliability=low 路径。

### 任务 10 — 迁移收尾 / 退休旧 owner

- 文件（修改）：`InstructionExecutor.kt` 旧 `when` 收敛为「CapabilityMapping 查表 → Registry → execute」薄适配层，删除已迁出的重复 handler；`lib/phone-control.js` 注释更新；`docs/qa/APP-FEATURE-PARITY-REPORT.md` 增本次变更表。
- 退休触发：15 action 全部经新能力路径且真机 E2E 通过后，旧 handler 才可删；否则保留兼容。
- 验证：`npm test` + `npm run check` + `gradlew test` + `assembleDebug` 全绿；旧 E2E（get_ui_tree/tap/screenshot-unsupported/高危拦截）回归通过。

### 任务 11 — 真机部署与逐项回归验收

- 步骤：HMR 重载（cordis.patch.yml 备份→追加注释→探针→还原）；Gradle `assembleDebug` + `adb install -r`；重开无障碍 + 配对；跑画像页、plan E2E、分级审批卡、禁用集拦截、四品牌 mock；记录到 `docs/qa/CAPABILITY-ARCH-E2E-REPORT.md`。
- 验收：spec §8 全部条目有证据；无新增 regression；TODO（微信/日程未安装或未登录）保留。

---

## Verification（全局）

- JS：`npm test`（含新 `phone-profile.test.mjs` / `phone-plan.test.mjs`）、`npm run check`（新增文件加入 --check 列表）。
- Kotlin：`gradlew test`、`gradlew assembleDebug`；classpath 依赖全部本地 D 盘（见 infra 基线）。
- 真机：HONOR Android 10；每任务涉及 UI/通道的需真机确认；HMR 重载流程沿用既有备份→追加→探针→还原。
- 安全：分级审批卡显示 LOW 批/ HIGH 单独；脚本伪装 riskLevel 被拒；8 项禁止集 PC+Router 双层拦截；无自动绕过。

## 风险

- 分级审批的 LOW 批内累积副作用：靠批展示列出全部动作与参数 + 批内失败即停缓解；真机评估体验。
- 画像 manual 覆盖与探测刷新竞态：ProfileStore 单测覆盖保留/清除；UI 明示 manual 标记。
- 四品牌探测项为已调研事实，具体机型需真机校正（画像手动覆盖已为此准备）。
- `ctx.tools.register` 的 executor 需在 deployment/preset/agent scope 挂载；若宿主未挂 native executor，phone_profile 工具调用会 ToolExecutorUnavailableError —— 任务 5 需真机验证，失败则退化为 `systemPrompt.section` 内嵌画像摘要（仍不用 HTTP body 注入）。
- DSL 通道复用 phone_control：审批桥同一入口，`plan` 大 payload 需确认 64KB body 上限与 WS 帧大小；任务 6 加长度上限校验。

## 完成 /  Retirement

- 完成定义：任务 1–11 全绿 + spec §8 验收证据齐 + 报告落盘；由用户确认，不由本计划授权。
- 退休：旧 `InstructionExecutor.when` 直连 handler 在任务 10 迁移确认后删除；未确认前保留为兼容层并标注 retirement trigger。
- 本计划不产生 git commit；执行结束由用户决定是否提交。
