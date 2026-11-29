# 能力化架构实现报告（2026-11-28）

> 性质：**基于已审核 spec 的实现**；11 个计划任务代码全部写完、仓库内测试/编译全绿。
> 未做 git commit。真机新特性验收被宿主热重载能力失效阻塞，见 §4。

## 0. 一句话结论

Phone Control 已从「一个动作一个硬编码 handler」重构为「15 个原子能力 + 安装期画像 + PC 端分级审批编排 + 手机端 PlanRouter + 字段驱动降级」；仓库内 JS 测试全绿、Kotlin 32/32、APK 编译安装成功；**新架构的真机联机验收未完成**，原因是运行中的 DSH 宿主 HMR 已 disposed、插件路由全 404，需用户同意重启宿主后补验。

## 1. 交付内容（按 spec §0–§11 / plan Task 1–10）

| 任务 | 产物 | 验证 |
|---|---|---|
| 1 Capability 契约 | `android/.../capabilities/{RiskLevel,CapResult,ExecContext,Capability,CapabilityRegistry}.kt` | 6/6 Kotlin 测试 |
| 2 测试基础设施 | `build.gradle.kts` 加 kotlin("test")/coroutines-test/isReturnDefaultValues | testDebugUnitTest 通过 |
| 3 15 原子能力 | `capabilities/actions/*.kt` + `CapabilityCatalog.kt` | 15/15 Kotlin 测试；风险分级 HIGH=tap/input/swipe/brightness/volume/call/sms，LOW=read/nav |
| 4 画像 + 持久化 | `DeviceCapabilityProfile.kt`/`CapabilityProbe.kt`/`ProfileStore` | 20/20；`toMap()` 规避 android.jar JSONObject.has 空实现 |
| 5 PC 画像镜像 + Agent 工具 | `lib/phone-profile.js`；control-plane `profile` 帧；`/phone-profile.json`；`ctx.tools.register(phone_profile)` + 一行 systemPrompt | phone-profile 5/5；npm test/check 绿 |
| 6 DSL + 分级审批 | `lib/phone-plan-schema.js`（validatePlan/groupByRisk/PHONE_RISK_BY_CAP）、`lib/plan-runner.js`；`run_plan` action；`index.js` 接入 | phone-plan 9/9 + plan-runner 7/7；npm 全绿 |
| 7 手机端 PlanRouter | `PlanModel/PlanStep/PlanResult/PlanRouter/PlanJsonAdapter.kt`；`executePlan()` 接入 | 26/26 Kotlin；组装通过 |
| 8 画像可视化 UI | `ProfileActivity.kt`/`activity_profile.xml`/`ProfilePersistence.kt`/入口按钮/manifest/strings；WS onOpen 上报画像 | 26/26 Kotlin；组装通过 |
| 9 四品牌降级矩阵 | `DegradationAdvisor.kt`：纯字段驱动、无 `if (brand==...)`；ExecContext.profile 注入 | 6/6 mock；32/32 Kotlin |
| 10 迁移收尾 | 旧 action handler 保留为兼容；`CapabilityMapping` 身份映射注释 | 组装通过；旧 owner 待真机验证后再移除 |

## 2. 契约不变量（已落实）

- **画像单一真源在手机**，PC `lib/phone-profile.js` 用相同 12 字段名镜像；静态测试锁定字段集。
- **riskLevel 双源**：Kotlin `RiskLevel` 为权威，JS `PHONE_RISK_BY_CAP` 镜像，静态测试断言 15 个 id 一致；脚本不能改写风险分级。
- **DSL 声明式 JSON**：`{intent?,steps:[{cap,args}],on_failure?,max_steps?}`；递归拒绝 if/while/eval/riskLevel/approval/bypass 等控制流与提权键。
- **审批分级在 PC**（spec §7 要求 approval-bridge 不变）：连续 LOW 合并一张审批卡，HIGH 单独一张；手机 Router 只做预检/执行/降级，不自行审批。
- **不可绕过**：所有路径最终仍走 `approval-bridge.requestDeviceApproval()`，无设备/超时/离线均 fail-closed。

## 3. 已验证的回归（沿用前序真机结果）

HONOR KKG-AN00 / Android 10 API29 / YXDBB20902201027，`adb reverse tcp:8787 tcp:8787`：
- `get_ui_tree` 返回真实 UI 树；`tap` 命中真实节点；`screenshot` 在 API29 正确降级 `screenshot_unsupported`。
- 高风险动作（现为 `unlock_screen` 等 8 项）被拦截；`reject` → 指令不下发；`always` → 409 且不落规则。
- 放开限制后实测：音量/亮度（需 WRITE_SETTINGS appops allow）/拨号盘/短信编辑/启动设置/日历 均可用；微信未安装 → TODO。

## 4. 阻塞项：新架构真机验收未完成

现象：
- 多次按既有流程 HMR 触发（`cordis.patch.yml` 备份 → 追加无害注释 → 等待 → 恢复）后，`http://127.0.0.1:52611/plugins/dsh-mobile-bridge/*` 全部 404（含 overview/phone-profile.json/control/status）。
- 日志：`startup-…log` 尾部出现 `Error: HMR is disposed` 与 `config reload at %C failed`。
- 直接 `node -e "import('./index.js')"` → `LOAD OK`，模块本身可加载；用完整 mock ctx 跑 `apply()` → 路由注册成功。
- 宿主 PID 1248（2026/11/27 11:56:53 启动）仍存活；`plugin_manager list_bundles` 显示 dsh-mobile-bridge enabled=true/installed=true。
- 结论：**运行中的宿主进程 HMR 服务已失效**，无法把新插件代码热载入内存；不是代码缺陷。

需要的恢复动作（需你同意）：重启 `D:\DevTools\Dsh\DeepSeek Harness.exe`（PID 1248）。注意：该进程同时托管当前 Web GUI（52611）与手机边缘网关（8787），重启会**终止当前 agent 会话**。重启后需：1) 重新打开本会话；2) 确认 `/plugins/dsh-mobile-bridge/overview` 200；3) 手机 force-stop + 重进 + 重新授予无障碍；4) 跑画像上报 / run_plan / 分级审批 / 降级建议的真机 E2E。

## 5. 变更文件清单（本次能力化架构）

新增（JS）：`lib/phone-profile.js`、`lib/phone-plan-schema.js`、`lib/plan-runner.js`；测试 `test/phone-profile.test.mjs`、`test/phone-plan.test.mjs`、`test/plan-runner.test.mjs`。
修改（JS）：`index.js`、`lib/control-plane.js`、`lib/routes.js`、`lib/phone-control.js`、`package.json`。
新增（Kotlin）：`capabilities/` 下 `RiskLevel.kt`、`CapResult.kt`、`ExecContext.kt`、`Capability.kt`、`CapabilityRegistry.kt`、`CapabilityCatalog.kt`、`DeviceCapabilityProfile.kt`、`CapabilityProbe.kt`、`DegradationAdvisor.kt`、`capabilities/actions/*.kt`、`capabilities/plan/*.kt`（PlanModel/PlanRouter/PlanJsonAdapter）；测试 `CapabilityRegistryTest.kt`、`CapabilityContractTest.kt`、`ProfileStoreTest.kt`、`PlanRouterTest.kt`、`DegradationAdvisorTest.kt`。
新增/修改（Android UI）：`ProfileActivity.kt`、`activity_profile.xml`、`ProfilePersistence.kt`、`MainActivity.kt`（画像入口/上报）、`WebSocketManager.kt`（profileProvider）、`AndroidManifest.xml`、`strings.xml`、`build.gradle.kts`。
文档：`docs/aegis/*`、`docs/superpowers/specs/*`、`.superpowers/sdd/*/progress.md`、本报告。
未做 git commit（沿用你的偏好与计划§完成/退休）。

## 6. 已知限制 / 未决

1. 真机新特性 E2E 待宿主重启后补验（§4）。
2. 旧 action handler 仍保留为兼容 shim，真机全绿后按计划移除。
3. 分级审批的「低风险整批」在手机侧只做预检/执行；批量中途失败的回滚语义由 `on_failure` 决定，非事务性。
4. 降级建议依赖画像字段；新品牌需实机校准画像探测值。
5. 手机画像里的已安装应用列表为探测快照，应用变更后需重新探测。
6. WebView 的 `WebChromeClient` 为空；当前 DSH Web UI 无 file input/JS dialog 依赖，属潜在风险非已确认故障。
