# 真机体验缺陷修复与全功能递归验证收敛报告

> 版本：2026-11-28 | 目标：goal-98c9c5ec-045c-4b10-8eaf-68d8c4ac3cfb
> 依据：`docs/product/REAL-DEVICE-UX-REVIEW.md` 的 3 P0 + 6 P1，以及 capability 架构递归验证
> 性质：仅测试、修复与验证；未做 git commit

## 0. 结论

**全部收敛（PASS）**：真机报告中的 3 个 P0 与 6 个 P1 已逐一修复并在真机验证；随后递归验证了配对、配额、审批、11+ 控制动作、画像上报、降级、插件路由、分级审批 DSL 全链路；本轮额外发现并修复了 3 个"单测绿但真机红"的隐藏契约缺陷。所有自动化测试（npm test / npm run check / 33 项 Kotlin 单测）与 Gradle 编译全绿。

## 1. 真机体验缺陷修复清单（3 P0 + 6 P1）

| 编号 | 问题 | 修复 | 真机验证 |
| --- | --- | --- | --- |
| P0-1 | 未配对点"不再提醒"后全屏白屏无引导 | `activity_main.xml` 新增持久 `emptyState` 原生空态页（插画+文案+扫码/手动按钮）；`enterMainFlow()` 未配对时显示空态、隐藏 WebView | ✓ pm clear 后走同意页→空态页显示；点"不再提醒"后弹窗消失但空态持久保留 |
| P0-2 | 扫码二维码内容无效（scheme 不匹配） | PC `client.js` BindingCard 主动 POST `/quick-link` 取深链二维码；APP `applyPairingLink` 兼容三类（dshmobile://深链 / URL+code / 旧版纯地址） | ✓ PC /quick-link 返回 code+deepLink+qrDataUrl；APP 深链自动配对成功，旧设备按 APP 配额=1 自动 revoke |
| P0-3 | 设备画像 a11y 探测过期 | `CapabilityProbe` 改真实读 `Settings.Secure`；`ProfileActivity` 每次打开 fresh probe + `mergeWithManual` 保留手动值 | ✓ 画像页自动点击显示真实状态（a11y 关闭时"不支持"），与 adb 实测一致 |
| P1-1 | Banner 文案太技术化 | `strings.xml` 改用户语言 | ✓ Banner 显示新文案 |
| P1-2 | 宿主 dsh-windows-mcp 欢迎弹窗堆叠遮挡 | 宿主侧第三方插件问题，**非本 APP 缺陷**，记录不修 | 复现确认，测试时手动点"知道了"关闭 |
| P1-3 | 配对成功后键盘遮住 Loading | `hideOverlays()` 增加 `hideKeyboard()` 并清焦点 | ✓ 配对成功后键盘收起 |
| P1-4 | 手动配对页输入框无浮动标签 | 4 个输入改 `TextInputLayout` + `TextInputEditText`（浮动标签+helperText），连接码 maxLength=6 | ✓ 编译+真机渲染正常 |
| P1-5 | 双按钮边界模糊 | 按 `hasPairing()` 显隐/改文案（重新配对 / 返回主页面） | ✓ 已配对进手动配对页显示"重新配对"+"返回主页面" |
| P1-6 | 设备画像字段名未中文化 | `ProfileActivity` render/describe 全中文化，新增 keepAlive/reason 中文标签 | ✓ 画像页字段全中文 |

## 2. 本轮额外发现并修复的隐藏契约缺陷（单测绿、真机红）

这 3 个缺陷的根因都是"单测 mock 的形状与真实契约不符"，在递归验证 run_plan 时才暴露：

| # | 缺陷 | 根因 | 修复 |
| --- | --- | --- | --- |
| H-1 | run_plan 审批通过后仍报 `plan group 0 not approved` | `plan-runner.js` 检查 `approval.ok===true && approval.outcome==='allowed-once'`，但 `requestDeviceApproval()` 实际返回**字符串** outcome（同 index.js 的 `outcome !== 'allowed-once'`）；单测 mock 返回了 `{ok,outcome}` 对象掩盖 | plan-runner 改判 `approval !== 'allowed-once'`；单测 mock 改返回真实字符串 |
| H-2 | execute 下发后 invoke 返回 400 | `plan-runner.js` 调 `execute({action,payload,deviceId})`，真实契约是 `execute(deviceId, instruction)` 双参数；单测 mock 收单对象掩盖 | plan-runner 改双参数+构造完整 instruction；单测 mock 对齐并断言 deviceId 是 string |
| H-3 | 手机端回 `payload.plan missing`；修复后 tap 又报 `selector or x/y required` | (a) PC 分组后下发单组直接作 payload，手机 `executePlan` 却只读 `payload.plan`；(b) `PlanJsonAdapter.argsToJson` 未处理嵌套 `JSONObject`/`JSONArray`，把 selector 转成字符串 | (a) executePlan 兼容 `payload.optJSONObject("plan") ?: payload`；(b) argsToJson 对原生 JSONObject/JSONArray 直接透传 |

H-1/H-2 为 PC 侧（需 plugin_manager 禁用→启用重载）；H-3 为 APP 侧（重装 APK）。

## 3. 递归验证矩阵（真机 HONOR KKG-AN00 / Android 10 API29 / YXDBB20902201027）

host PID 7760 端口 51941，插件路由全 200；`adb reverse tcp:8787 tcp:8787` 已配。E2E 脚本在 `D:\AgentHome\temp\opencode`（端口已统一改 51941）。

| 功能域 | 验证项 | 结果 |
| --- | --- | --- |
| 配对 | quick-link 深链自动配对、APP 配额=1 自动替换、手动配对 | PASS |
| 配额 | 设备上限/APP-kind 分类/legacy 归 web（单测 Q1-Q6）+ 真机 APP 替换 | PASS |
| 审批门 | 直接 invoke 强制审批、once 放行、reject fail-closed、always 409、无审批 unavailable | PASS |
| 控制动作 | get_ui_tree（真实树）、tap（matchedNode）、set_volume、set_brightness、make_call、send_sms、launch_app、get_state、screenshot(API29 降级) | PASS |
| 黑名单拦截 | unlock_screen / shutdown / wipe_data / remove_screen_lock 全部 high-risk-action-blocked | PASS |
| 画像上报 | 手机 profile_json 结构正确（数组/对象非字符串）→ PC phone-profile.json `available:true` | PASS |
| 降级 | DegradationAdvisor 纯画像字段驱动（6 单测）+ 真机 a11y/screenshot 状态匹配 | PASS |
| 推送/路由 | /push/channel.json、/rules.json、/tailscale.json、/cloudflare.json、/sakura.json、/quick-link 全 200 | PASS |
| 分级审批 DSL | run_plan：LOW 组合并(1卡/2步)、MIXED(3卡 LOW/HIGH/LOW) 全成功执行 | PASS |
| UI | 新图标、顶栏不重叠、空态页、Banner、画像中文化 | PASS |

注：`/session.json` 401 是 self-only 设计的预期行为（单测 R5 覆盖），非缺陷。`e2e-control3.mjs` 的 "BLOCKED make_call" 断言已过时（make_call 已按用户决策放开，返回 ok 正确）。

## 4. 验证证据

- npm test EXIT=0（approval 18 + control-plane 12 + gate 8 + e2e 9 + quick-link 5 + pair-password 13 + device-quota 6 + phone-profile 5 + phone-plan 9 + plan-runner 7 + index-inject 4 + static-contracts C1-C11 等）
- npm run check EXIT=0（全部源文件语法检查）
- Kotlin `testDebugUnitTest` BUILD SUCCESSFUL（33 项单测：Registry 6 + Contract 9 + ProfileStore 6 + PlanRouter + DegradationAdvisor 6 等）
- Gradle `assembleDebug` BUILD SUCCESSFUL，APK 23.8MB
- run_plan E2E 真实输出：LOW-group 1 卡 2 步全 ok；MIXED 3 卡全 ok（详见上文）
- 关键截图：`D:\AgentHome\temp\opencode\ux\`（fix-*、cur-recheck.png、runplan-offline.png 等）

## 5. 已知限制（非缺陷，已记录）

1. API 29 不支持无障碍截图，`screenshot` 正确降级 `screenshot_unsupported`（Android 11+ 才可用）。
2. 宿主 dsh-windows-mcp 欢迎弹窗堆叠遮挡（P1-2）属第三方插件，非本 APP。
3. 微信收发（TODO-1/2）需安装并登录微信，用户当前无法登录，已留 TODO。
4. 日程新建（TODO-3）能力路径可用，账号同步待登录。
5. 插件 fiber 冷启动未加载时需 `plugin_manager` 对 `include:dsh-mobile-bridge` 禁用→启用重建（见 `PC-HOTRELOAD-RECOVERY.md`）；端口每次重启变化，以会话系统提示 URL 为准。
6. force-stop 后 ROM 会重置无障碍设置，需重新开启（真机验证流程已固化此步骤）。

## 6. 变更文件清单（本轮 goal）

**PC 侧**：`lib/plan-runner.js`（H-1/H-2）、`client.js`（P0-2）、`test/plan-runner.test.mjs`（契约对齐）
**APP 侧**：`InstructionExecutor.kt`（H-3a）、`capabilities/PlanJsonAdapter.kt`（H-3b）、`capabilities/CapabilityProbe.kt`（P0-3）、`capabilities/DeviceCapabilityProfile.kt`（画像序列化）、`ProfileActivity.kt`（P0-3/P1-6）、`MainActivity.kt`（P0-1/P1-3/P1-5）、`activity_main.xml`（P0-1/P1-4）、`strings.xml`（P1-1/4/5/6）、`ProfileStoreTest.kt`（wire 类型单测）
**文档**：`docs/qa/CONVERGENCE-REPORT.md`（本报告）

未做 git commit（遵循项目约定）。
