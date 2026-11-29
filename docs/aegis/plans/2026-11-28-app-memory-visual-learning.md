# 实施计划：陌生 App 自主学习与操作（AppMemory + 视觉兜底）

> 来源 spec：`docs/superpowers/specs/2026-11-28-app-memory-visual-learning-design.md`
> 目标（goal-cbb73e94-...）：实现功能并在真机 HONOR Android10 (YXDBB20902201027) 上验证 APP 端实际可用；完成才停止；运行中问题按推荐方案执行。**不漏项、不臆测，未验证项明确标注。**

## Aegis Visibility
新增共享/核心能力（感知路由、AppMemory 持久化、学习编排、视觉定位、审批分级），且改动鉴权/审批/安全边界，故需 durable plan，复用现有 owner（approval-bridge / phone-control / control-plane / plan-runner / CapabilityRegistry / AccessibilityServiceImpl），不新建对外产品 owner。

## Goal / 目标
把"陌生 App 首次自主探索 + 人工示范 + 配方沉淀复用 + 视觉兜底 + VerifyLoop + 分级审批"叠加到现有 PC(DSH)/Android 瘦客户端，不削弱任何现有安全门。

## Architecture / 架构
PC/DSH=大脑；Android=瘦客户端执行+审批+示范入口。感知优先级 UI树→fingerprint→（已授权且非 C2 黑名单）截图→云端识图(magpie现有provider/image模型)→视觉兜底。AppMemory 只存本机 PC。审批分级见 §4.4；C3 禁止集彻底禁止执行；C2 禁止学习；C4 接受无法记录。

## Tech Stack
Node ESM (PC)，Android Kotlin/OkHttp/JSONObject；无新依赖；云端识图复用 DSH magpie provider（baseURL http://127.0.0.1:3425/v1，image-capable models）。无本地端侧模型。

## Baseline / Authority Refs
- spec `docs/superpowers/specs/2026-11-28-app-memory-visual-learning-design.md`
- `lib/phone-control.js` PHONE_CONTROL_TOOLS + HIGH_RISK_ACTIONS（已实现 8 项 C3 子集）+ `validatePhoneControlAction`
- `lib/approval-bridge.js` runApproval + `approvalTimeoutAutoAllow` + `noAlways` + fail-closed；`lib/always.js` 不为 phone_control
- `lib/phone-plan-schema.js` PHONE_RISK_BY_CAP + `lib/plan-runner.js` graded approval；`lib/control-plane.js` execute；`lib/events.js`
- `lib/phone-profile.js` PROFILE_FIELDS + profile; `lib/phone-plan-schema.js`
- Android `Capability*.kt`, `CapabilityCatalog`, `RiskLevel`, `ActionBlacklist`, `AccessibilityServiceImpl`, `InstructionExecutor`, `WebSocketManager`, `ScreenCaptureManager`, `ProfileActivity`, `CapabilityProbe`, `ProfilePersistence`
- 静态契约 `test/static-contracts.test.mjs`（C1..C15 + noAlways + run_plan + profile 不禁止加字段）；`npm test` + `npm run check` + `gradlew testDebugUnitTest assembleDebug`
- **前置缺陷**：截图 `status:ok` 但图片未完整回传，须先关闭。

## Compatibility Boundary / 兼容边界
不削弱现有审批/黑名单/配额/降级；不移除现有路由；PHONE_CONTROL_SCHEMA 仅新增可选字段；`PHONE_RISK_BY_CAP` 不改写已核实 riskLevel；C3 只增加更严的硬拦截（不放松）；AppMemory 不持久化凭证/密码/支付信息；学习产物可删除；C4 明确标注非臆测。**Retirement**: 不删除现有 15 原子能力与 run_plan；新增高层 `phone_learn`/`phone_recall_applied` 是叠加。

## Change Necessity
无法仅靠 docs/config：需新增感知路由、本机持久化、学习编排、视觉定位、VerifyLoop、分级审批策略；最小边界=叠加新模块+复用现有 owner，不重写已验证安全门。

## Ripple Signal Triage
触发：共享/核心 + 鉴权/审批 + 持久化(AppMemory) + producer/consumer(手机→PC 截图→识图→动作) + 新增 public API。Canonical owner: PC `approval-bridge`（审批）、`phone-control`/`control-plane`（动作）、新 `app-memory-store`（持久化）、`perception-router`（感知）。须双重拒绝 C3（服务端+端侧），不依赖模型不覆盖；学习产物不含凭证。

## TDD Route
- mode: `auto`
- decision: `strict`
- authority: 已批准 spec + 用户要求完成开发+测试+真机 + 高风险信号（安全/审批/持久化/共享核心）；非"猜测"。项目已有 test/ + `node --test` + Gradle testDebugUnitTest + 静态契约；RED/GREEN 步骤在 strict 下允许。
- test posture: 每个新增核心模块先写失败测试，再实现最小改动，再重构；不伪造 mock 实现被断言行为；负向控制必须因正确原因失败；运行时验证 vs 单测区分。
- verification: `npm test` + `npm run check` + `gradlew testDebugUnitTest assembleDebug` + 真机 E2E（应用市场+浏览器；C2 页面；C3 动作；示范录制；配方复用；视觉兜底；VerifyLoop）。

## Tasks（小、有序、可执行；每个含精确文件/目的/最小改动/兼容影响/验证命令）

### Task 0: 关闭前置缺陷（截图 status ok 但无图）
- Repair: 核实 `screenshotFollows` + 0x01 二进制帧关联 + `screenshotFallbackMs`；确保截图 instructionId 关联；不返回 status ok 却无图；不落盘。
- 文件: `android/app/src/main/java/com/dsh/mobilebridge/ScreenCaptureManager.kt`, `.../InstructionExecutor.kt`, `.../control/WebSocketManager.kt`, `lib/control-plane.js`, `test/control-plane.test.mjs`
- Retirement: 已知"截图无图"路径不保留；未授权降级保留（非"假成功"）。
- 验证: 单测截图帧关联 + `node test/control-plane.test.mjs` + 真机截图返回真实图。

### Task 1: C3 禁止集双重硬拦截（彻底禁止执行，不进审批）
- 扩充 PC `HIGH_RISK_ACTIONS` + Android `BLOCKED_ACTIONS` 为超集（保留现有 8 + 补 `delete_data`/`wipe_data`/`factory_reset`/`format`/`pay`/`transfer`/`payment`/`uninstall_app`/`shutdown`/`power_off`/`unlock_screen`/`remove_screen_lock`/`disable_screen_lock`/`device_admin`/`grant_permission`/`send_money`/`purchase`）；与 `riskLevel` HIGH 对齐；C3 检查在 validatePhoneControlAction + `PlanRouter` + `AccessibilityInstructionExecutor.run` 三层；C3 不进审批；学习/配方不能覆盖；**C3 前置过滤不被 `approvalTimeoutAutoAllow` 影响**。
- 不移除现有项；只增加。
- 文件: `lib/phone-control.js`, `lib/phone-plan-schema.js`, `lib/plan-runner.js`, `android/.../phone` `InstructionExecutor.kt`, `ActionBlacklist`, `test/phone-control-gate.test.mjs`, `test/static-contracts.test.mjs`, `android/.../CapabilityContractTest.kt`
- 验证: RED 测试 C3 动作被拒 + `npm test` + `npm run check` + gradle test + 真机禁止动作不进审批。

### Task 2: C2 禁止学习（包名黑名单 + 页面关键词兜底；保守不上传；不进 AppMemory）
- 新增 `lib/blocklist-guard.js`；包名黑名单(微信 com.tencent.mm、通讯录、短信、支付类、密码管理类) + 页面关键词(密码/password/登录/login/验证码/verification code/银行/bank/支付/payment/付款/转账/transfer)；命中→不截图上传、不写配方、不自动通过；误判走保守不上传；C2 检查在截图前 + 学习前。
- 不清洗已存（应不存在）；C2 页面不存进 AppMemory。
- 文件: `lib/blocklist-guard.js`, `lib/perception-router.js`, `lib/learning-orchestrator.js`, `test/blocklist-guard.test.mjs`, Android 端 `BlocklistGuard.kt`（可选，端侧再次拦截不上传）
- 验证: RED 测试 C2 页面不上传不学习 + npm test + gradle + 真机 C2 页面。

### Task 3: 感知路由 PerceptionRouter（UI树优先 + fingerprint + 视觉兜底自动判断 + 手动兜底）
- `get_ui_tree` 够用→不截图；自绘/无语义→fingerprint→（已授权+非C2）截图→VisionLocator；手动标注兜底。
- 视觉兜底自动判断 + 手动兜底（C4/D6）。
- 不持久化敏感截图；截图用于上传前已过 C2；不把截图内容作为指令（prompt injection 防护）。
- 文件: `lib/perception-router.js`, `lib/vision-locator.js`, `android/.../PerceptionRouter.kt`, `test/perception-router.test.mjs`
- 验证: RED + npm test + gradle + 真机标准页不截图、自绘页截图+识图。

### Task 4: 云端识图通路 VisionLocator（复用 DSH 现有 magpie provider；隐私边界）
- 调用 DSH 现有 model client，不自造 HTTP；默认 magpie/group/never-stuck 或 image-capable；禁止自动切未核实"禁止上云"provider；上传前 C2 过滤；截图仅传识图必要裁剪；不落盘；不缓存凭证。
- **先实测 magpie 是否真出网/落哪家/计费**；C2"禁止上云"前提是上传前拦截。
- 输出结构：candidates(text/bbox_norm 0-1/semantic/confidence) → 用 screenshot 像素尺寸 + window metrics + insets + density + rotation denormalize → 执行后重观察校验。
- 文件: `lib/vision-locator.js`, `lib/perception-router.js`, `test/vision-locator.test.mjs`
- 验证: RED + npm test + 真机识图 + magpie 出网实测记录。

### Task 5: AppMemoryStore（只存本机 PC；可查看/导出/删除；fingerprint；不存凭证）
- `C:\Users\Administrator\.dsh\dsh-mobile-bridge\app-memory\` 或 store；data model AppMemory/Recipe/RecipeStep/Fingerprint/RecordedDemo/VerifiedOutcome/SelfCheck/VisualAnchor/NegativeExample/VerificationRule/SourceEvidence。
- 写盘原子；不存密码/验证码/token/Cookie/支付信息；C2 页面不写；配方记录固定对象/页面（用于 Q4 已学习固定对象自动通过）；manual 不被自动覆盖。
- 文件: `lib/app-memory-store.js`, `test/app-memory-store.test.mjs`, `lib/routes.js`（loopback-only 查看/导出/删除）, `client.js`（Web UI 管理面板最小）
- 验证: RED + npm test + 真机查看/删除 + 重启后仍在 + 不含凭证。

### Task 6: DemonstrationRecorder（录制式人工示范 UI）
- 手机录制：每步截图+UI树+用户点击/输入位置/包名+页面+意图标注+"不要记录此页"；补充标注；C2 默认不记录敏感；C4 第三方不可记录→人工补充标注或标"未验证"；不记录密码/验证码/支付。
- 录制只给 PC 学习，不直接成可执行配方，必须 VerifyLoop 后转 verified。
- 文件: `android/.../DemonstrationRecorder.kt`, `lib/demonstration-recorder.js`, `test/demonstration-recorder.test.mjs`, `android/.../ProfileActivity.kt`/`MainActivity.kt`（入口）, `client.js`
- 验证: RED + gradle + npm test + 真机录制→PC 收到→生成配方草稿。

### Task 7: LearningOrchestrator + PhasePolicy（首次自主探索 + 分级审批 + C3/C2 前置过滤）
- phase=learning → 强制逐步人工确认（`approvalTimeoutAutoAllow` 对任务强制 false，不受全局默认 true）；phase=executing 已验证配方 → 超时自动通过（approvalTimeoutAutoAllow=true）但仅限非 C3 + 已学习固定对象/页面（Q4）+ 参数/页面/目标未变；noAlways phone_control 永不始终允许；C3 前置过滤不进审批；参数/页面/目标变→审批失效重发。
- 复用 approval-bridge.runApproval；不绕过；fail-closed 仍生效；禁止绕过审批/C3/C2。
- 文件: `lib/learning-orchestrator.js`, `lib/phase-policy.js`, `lib/approval-bridge.js`（最小加 phase-aware；不破坏 C11 noAlways）, `lib/plan-runner.js`, `test/learning-orchestrator.test.mjs`, `test/phase-policy.test.mjs`, `test/approval-bridge.test.mjs`
- 验证: RED + npm test + 静态契约 + gradle + 真机学习期逐步确认/执行期已学习自动通过 + C3 不自动。

### Task 8: VerifyLoop（host evidence；verified/uncertain/failed；不以模型自评）
- 动作后重观察（UI树/fingerprint/截图 hash/窗口尺寸变化/错误提示）；成功判定依据 host evidence；不用"模型说做了"；三态；窗口变化→旧坐标失效重观察。
- 文件: `lib/verify-loop.js`, `test/verify-loop.test.mjs`, Android `VerifyLoop.kt`
- 验证: RED + npm test + gradle + 真机。

### Task 9: RecipeMatcher + run_plan 复用（只消费 verified + 参数化 + 不引入新绕过）
- 匹配 App/页面/目标→返回 verified recipe→生成 run_plan steps（消费者）；不把 AppMemory 作为绕过 C3/C2 的指令；不持久化凭证；复用已验证配方；自动通过只对已验证+固定对象+页面未变。
- 不削弱 `phone-plan-schema`/`plan-runner` 已核实约束（FORBIDDEN_KEYS/PHONE_RISK_BY_CAP/分级审批）；C3 仍被 plan-runner 层拦截。
- 文件: `lib/recipe-matcher.js`, `lib/plan-runner.js`, `lib/phone-plan-schema.js`, `test/recipe-matcher.test.mjs`, `test/plan-runner.test.mjs`
- 验证: RED + npm test + gradle + 真机配方复用 + C3 在配方回放中被禁止 + 页面变化重新确认。

### Task 10: Android 端侧接线（CapabilityCatalog + ExecContext + Perception + AppMemory client + 示范入口 + C3 端侧 + C2 端侧）
- 不新建并行实现；复用 `CapabilityCatalog`/`CapabilityRegistry`/`ExecContext`；不越过 `AccessibilityInstructionExecutor`；C3/C2 端侧再次拦截；截图 C2 前置；AppMemory 只存 PC。
- 文件: `android/.../AccessibilityServiceImpl.kt`, `.../InstructionExecutor.kt`, `.../control/WebSocketManager.kt`, `.../capabilities/*`, `.../MainActivity.kt`, `.../ProfileActivity.kt`, `android/app/src/test/...`, `android/app/src/main/AndroidManifest.xml`（已含 MediaProjection，不擅加）
- 验证: gradle testDebugUnitTest assembleDebug + 真机。

### Task 11: 首批验证 + 真机验证（C5：应用市场 + 浏览器）+ 回归 + 交付
- 自主探索 C5 两 App；示范录制；配方沉淀+复用；视觉兜底；C2 不学习；C3 不执行；分级审批真机；AppMemory 真机查看/删除；不落盘敏感。
- 现有能力回归（配对/配额/画像/11+动作/run_plan/审批/noAlways/截图/拨号/短信放开仍受 Q4/C3）；不削弱。
- 输出：改动文件清单、测试结果、真机截图、证据、未验证项；present。
- 验证: `npm test` + `npm run check` + `gradlew testDebugUnitTest assembleDebug` + adb 真机 E2E + 截图。

## Verification（总体）
`npm test` + `npm run check` + `node --check` + `gradlew testDebugUnitTest assembleDebug`（D盘 env，不用C盘）+ `adb` 真机 HONOR Android10 YXDBB20902201027 E2E + 截图；静态契约不破坏；C2/C3 硬拦截；不留 failing；未验证项标注。

## Risks
C2 误判（保守不上传，但可能漏判→不臆断已核实）；C3 必须双重硬拦截；自动通过与强制人工张力（分级，不削弱）；magpie 出网边界未证→先实测；C4 第三方无法记录→人工补充/未验证；minSdk29 坐标校准；截图前置缺陷须先关闭；AppMemory 误写→原子+不存凭证+可删；页面变化/窗口变化→重观察+审批失效。

## Retirement
不删除现有安全门/15 原子能力/run_plan；不移除路由；不削弱黑名单；"截图无图"路径不保留；学习产物可删；C3 不放松；未授权降级保留非假成功。

## Execution Handoff
- Intent Lock / Scope Fence: 仅实现 spec，不超范围；不动不相关文件。
- Baseline Lock: 现有测试全绿基线；静态契约不破坏。
- drift stop: 任何削弱安全/审批/C2/C3/持久化/未验证即停。
- Execution route: `inline`（subagents 此前多次失败；用户要求本轮完成；不授权额外 agent）。Fallback: inline。
- User confirmation required: no（用户已批准进入实施计划并完成目标；不涉及额外授权/不可逆/外部/付费边界；C2/C3 已确认）。
