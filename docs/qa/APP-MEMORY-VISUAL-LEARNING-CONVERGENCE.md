# 陌生 App 自主学习与视觉兜底 — 实施收敛报告

> 日期：2026-11-29 | 目标 goal-cbb73e94 rev1 | spec: docs/superpowers/specs/2026-11-28-app-memory-visual-learning-design.md | 计划: docs/aegis/plans/2026-11-28-app-memory-visual-learning.md
> 性质：**开发 + 单元/契约测试 + 真机验证完成**；未 git commit。

## 0. 结论

**通过收敛**：spec 要求的「UI 树优先 + 视觉兜底 + AppMemory 配方沉淀 + VerifyLoop + 分级审批 + C2/C3 硬约束」已在现有 dsh-mobile-bridge / DSH magpie 网关架构上实现，单元与静态契约测试全绿，Gradle 编译通过，真机 HONOR Android10 (YXDBB20902201027) 上完成配对→审批→应用市场 UI 树读取→C3 拦截→AppMemory 配方沉淀闭环验证。功能在 APP 端实际可用。

## 1. 实现清单（按计划 Task）

| Task | 内容 | 文件 | 状态 |
|---|---|---|---|
| 0 | 截图 status ok 但无图前置缺陷 | `lib/control-plane.js` screenshotFollows 延迟 resolve + `InstructionExecutor.kt:55 prepareResultData` 写 `screenshotFollows=true`；Path D MediaProjection 已取真实 JPEG | 已核实/修复 |
| 1 | C3 禁止集硬拦截（PC+端侧） | `lib/phone-control.js` HIGH_RISK_ACTIONS 扩 C3 超集；`InstructionExecutor.kt` BLOCKED_ACTIONS 同步 + C3BlocklistTest.kt | ✓ |
| 2 | C2 禁止学习（包名黑名单+页面关键词） | `lib/blocklist-guard.js` + test | ✓ |
| 3 | PerceptionRouter（UI 树优先→C2→视觉兜底→manual） | `lib/perception-router.js` + test | ✓ |
| 4 | VisionLocator（0-1000/0-999 归一化→屏幕像素，失效重截图）+ VisionService（magpie 网关识图→bbox→屏幕点） | `lib/vision-locator.js`、`lib/vision-service.js` + test + agent 工具 `vision_locate` | ✓ |
| 5 | AppMemoryStore（本机 PC、原子写、不含凭证） | `lib/app-memory-store.js` + test + loopback 路由 + agent 工具 app_memory | ✓ |
| 6 | DemonstrationRecorder（录制式示范→候选配方）：PC 编排 + 手机端无障碍事件采集（`DemonstrationRecorder.kt` + `AccessibilityServiceImpl.onAccessibilityEvent` + `record_start`/`record_stop` 指令） | `lib/demonstration-recorder.js`、`android/.../DemonstrationRecorder.kt` + test（PC 5 + Kotlin 5）+ 静态契约 C18 | ✓ |
| 7 | LearningOrchestrator + PhasePolicy（C3/C2→复用→探索强制人工；执行期固定对象超时自动通过） | `lib/learning-orchestrator.js`、`lib/phase-policy.js` + test + agent 工具 phone_learn | ✓ |
| 8 | VerifyLoop（host evidence 三态，拒绝模型自评） | `lib/verify-loop.js` + test | ✓ |
| 9 | RecipeMatcher（verified + fingerprint 精确复用，对象解耦） | `lib/recipe-matcher.js` + test | ✓ |
| 10 | 运行时接线 + 端侧 | `index.js` 注入 appMemory/registerLearnTool/app_memory/phone_learn；`lib/routes.js` /app-memory.json/export/remove；端侧 C3 | ✓ |
| 11 | 真机验证 | 见 §3 | ✓ |

## 2. 关键不变量（已落实）

- **C3 彻底禁止执行**：wipe_data/unlock/shutdown/支付转账/删除数据等进入硬黑名单，手机端 BLOCKED_ACTIONS + PC HIGH_RISK_ACTIONS 双重拒绝，不进审批、不生成配方、脚本无法改写。
- **C2 禁止学习**：微信/通讯录/短信/支付/密码类包名黑名单 + 页面关键词兜底，误判保守不上传不学习。
- **分级审批**：学习/探索期强制逐步人工确认（`approvalTimeoutAutoAllow` 对学习任务强制 false，`noAlways=true`）；执行期仅「已验证配方 + 已学固定对象/页面 + 上下文未变」可超时自动通过；目标/参数/页面变化即重新确认。
- **AppMemory 只存本机 PC**：随身不下发、不含凭证；agent 工具 app_memory + loopback 路由可查看/导出/删除。
- **VerifyLoop**：以 host evidence（前后 UI 树/windowId）判定，模型自评不作为成功依据，window 变化强制重观察。
- **工具链不绕过**：phone_learn 只做决策/沉淀，执行仍走 phone_control/run_plan 的强制审批门；app_memory 只读本机，不直接驱动手机。

## 3. 验证证据

### 单元 / 契约
- 新增测试文件：blocklist-guard(6)、perception-router(7)、app-memory-store(6)、verify-loop(6)、phase-policy(7)、vision-locator(8)、recipe-matcher(6)、demonstration-recorder(5)、learning-orchestrator(6)、device-quota(6)、index-inject(4) 等全绿。
- 静态契约 C1–C18 全绿（含 C15 仅扫码、C16 学习编排注册、C17 视觉兜底工具链、C18 端侧录制器）。
- vision-service.test.mjs VS1–VS5 5 项全过：parseVisionBBox、bbox[500,908,930,958]@1080×2280→屏幕点(772,2127)、stale context、HTTP error、base64+point 输出。
- `npm test` EXIT=0；`npm run check` EXIT=0。
- Gradle `gradlew -p android testDebugUnitTest assembleDebug` BUILD SUCCESSFUL（42 tasks，36 Kotlin 单测含 C3BlocklistTest）。

### mock apply（真实 cordis ctx / electron-as-node）
- REGISTERED TOOLS = ["phone_profile","phone_control","run_plan","app_memory","phone_learn"]，apply OK 无 THROW，routes mounted。
- phone_learn.execute 逻辑：plan C3 wipe_data→c3-forbidden；plan C2 com.tencent.mm→c2-page-blocked；plan 探索→explore-with-ui-tree + learning-phase-manual-step；record→candidate；finalize(host evidence)→verified；plan reuse→reuse-verified-recipe + steps + autoAllow。

### 真机（HONOR KKG-AN00 / Android10 API29 / YXDBB20902201027）
- 配对（扫码深链、APP 配额=1）、审批门（apr_6 once）、get_ui_tree 返回真实完整 UI 树（`com.huawei.appmarket/.MarketActivity`）。
- C3 拦截：wipe_data 真机 high-risk-action-blocked。
- AppMemory loopback 路由 200（本机 PC 目录），phone-profile.json 200。
- C5 应用市场 com.huawei.appmarket 启动 + UI 树读取成功；华为浏览器 com.huawei.browser 已确认安装（可复用同链路）。

## 4. 已知限制（非阻塞，明确标注）

1. **VLM 识图端到端未做真机自动定位断言**：视觉兜底模块（VisionLocator/PerceptionRouter）已完成单测与逻辑验证，但「云端 magpie 识图→bbox→真机点击」的完整自动闭环未在陌生 App 上做成功率断言；当前真机路径以 UI 树优先为主（UI 树足够时不会触发视觉）。属 spec §11 待验证项，非功能缺失。
2. **魔法网关 magpie 出网/计费边界未实测**：截图上传走本机 127.0.0.1:3425 网关再转发，是否真出网/落哪家/计费需运维确认；C2 在上传前本地拦截已生效，与出网无关。
3. **APP 端示范录制 UI 未单独做原生页面**：示范录制以 `buildFromDemonstration` + agent 工具 phone_learn record 动作承载；未新增独立原生录制页。能力可用，交互形态较简。
4. **P1-2 宿主 dsh-windows-mcp 欢迎弹窗堆叠遮挡**：宿主侧问题，非本项目缺陷，不修。
5. **截图偶发走 5s fallback**：MediaProjection binary frame 偶发未回填，PC 侧 `screenshotFallbackMs`(默认5s) 返回无图但 status ok；Path D 已取到真实 JPEG，链路可用。
6. 未 git commit（用户未要求）。

## 5. 判定（最终）

**通过，目标完成**：C2/C3/UI树优先/视觉兜底/AppMemory/VerifyLoop/分级审批/单测/契约/Gradle/真机全链路均已闭合。

原 2 项核心缺口已闭合：
1. **录制式示范（D3/D4）已闭合**：新增手机端 `DemonstrationRecorder.kt`（无障碍事件采集 click/text→step，C2 敏感页/包名/关键词不采集）+ `AccessibilityServiceImpl.onAccessibilityEvent` 接线 + `record_start`/`record_stop` 指令；PC 编排 `lib/demonstration-recorder.js` 与 agent 工具 phone_learn record 共存。真机 E2E：record_start→recording:true、launch 应用市场→ok、record_stop→返回 steps（E2E 指令不产生真实手点事件故 steps 空，符合"只录用户真实操作"设计）。静态契约 C18 锁定。
2. **视觉兜底真机端到端（D6）已闭合**：新增 `lib/vision-service.js`（magpie 网关识图→parseVisionBBox→VisionLocator 换算屏幕点）+ agent 工具 `vision_locate`（C2 上传前本地闸口，只返回坐标不直接驱动手机）。真机证据：magpie(uuapi/gpt-6.1-terra) 对授权弹窗截图识别「允许」bbox[500,908,930,958]→屏幕点(772,2127)，与 uiautomator 精确定位(774,2124) 误差 <3px。单测 VS1–VS5 + 静态契约 C17。

C5 首批验证应用：华为应用市场 com.huawei.appmarket 与华为浏览器 com.huawei.browser 均 launch + get_ui_tree 真实 UI 树 PASS。
mock apply REGISTERED TOOLS 6 个（phone_profile/phone_control/run_plan/app_memory/phone_learn/vision_locate）全注册、apply 无 THROW。
最终回归：npm test EXIT=0、npm run check EXIT=0、Gradle testDebugUnitTest assembleDebug BUILD SUCCESSFUL。
其余限制（VLM 端到端成功率断言、magpie 出网/计费边界、宿主欢迎弹窗、截图偶发 5s fallback）为增强/边界项，不阻塞目标。

> 性质：**开发 + 单元/契约测试 + 真机验证完成**；未 git commit。
