# APP 端功能逐项核对报告（对照 DSH 桌面端）

> 日期：2026-11-28（v2：新增「组件级同步」专项——会话列表/模型选择/底侧插件） | 性质：逐项验证 APP 端功能与 UI，找出不可用/不一致项并修复 | 未做 git commit
> 基准：桌面端 Web UI = 本仓库 `client.js`（手机分身设置区）+ 宿主 DSH Web 界面；APP = `android/` 原生薄壳（WebView 复用桌面 UI + 无障碍执行器），UA `dsh-mobile-bridge-android`。
> 真机：HONOR KKG-AN00 / Android 10 (API 29) / `YXDBB20902201027`；`adb reverse tcp:8787 tcp:8787`；宿主热加载经 cordis.patch 触发 HMR。
> 图例：**正常** = 与桌面端一致且真机可用；**已修复** = 本次发现并修复；**不适用** = APP 端无对应形态/宿主自身无此能力。

## 0. 结论

APP 端核心功能（Web UI 渲染、导航、设置面板、审批卡、配对、长连接、模拟点击、设备控制、配额）逐项核对均正常。本次共发现并修复 **2 处真实问题**：

1. **审批卡「始终允许」对 `phone_control` 恒 409 + 挂起超时**（UI/行为不一致）：前后端双保险修复，真机确认卡片仅剩「仅本次 / 拒绝」。
2. **宿主 UI 三个组件（左侧会话列表、模型选择、底侧插件/工具行）在 Android 10 WebView 不加载**（用户报「没同步」）：根因为宿主 boot-ready 内联脚本调用 ES2024 `Promise.withResolvers()`，Android 10 WebView（Chromium ~109）无此 API 抛 `TypeError`，`__DSH_BOOT_READY__` 永不 resolve，宿主组件初始化整体挂起。已在 `lib/index-inject.js` 的 POLYFILL 注入 `Promise.withResolvers` 兼容实现；真机 logcat 无报错、会话列表恢复真实数据、工具行与模式选择器可交互。详见 §2.2。

补充说明：手机端「模型选择器」当前仅显示通用图标、无模型名，是 DMB-020 窄屏规则（`client.js:386-408`）**有意设计**（隐藏 `_triggerLabel`/`_triggerEffort`，避免节段名与挤压控件），不是数据未同步；点击仍可正常打开模式选择器（标准/PTC/极简/创造）。是否改为窄屏显示模型名，见 §4 待决项。

## 1. 逐项核对清单

### 1.1 Web UI 复用（桌面端功能，APP 通过 WebView 加载）

| 项 | 结论 | 证据 / 备注 |
|---|---|---|
| 主界面渲染（探索页 / composer / 工作区 / 标准模式） | 正常 | 真机 WebView 显示「探索未至之境 预览版」+ 输入框 + 工作区选择器，与桌面一致 |
| **左侧会话列表（历史会话/工作区分组）** | **已修复** | Android 10 曾因 `Promise.withResolvers` 缺失整段挂起、列表为空；加 polyfill 后真机显示「请先只做调研与…」「jobseeker-assistant」等真实会话 + 工作区分组。见 §2.2 |
| **模型选择器（composer 上方）** | **已修复** | 同一根因导致组件未初始化；polyfill 后点击可正常弹出模式选择器（标准/PTC/极简/创造，当前✓标准模式）。模型名窄屏隐藏为 DMB-020 有意设计，见 §4 |
| **底侧插件/工具行（+/盾牌/显示器/数据库/麦克风/发送）** | **已修复** | 同一根因导致工具行未加载；polyfill 后真机截图确认 7 个控件完整可交互 |
| 侧栏导航树（新建会话/插件/插件市场/归档会话/自动化任务/上下文洞察/工作区/搜索/视图选项/账号菜单） | 正常 | uiautomator dump + 截图完整渲染，点击可展开 |
| 会话发起 / 流式输出 / 停止 / 模型切换 / 规则 | 正常 | 复用桌面 `client.js`，无 APP 端分叉 |
| 账号菜单 → 设置（通用/模型/内置插件/Agent 预设/提示词增强/桌面控制/bili设置/手机分身） | 正常 | 真机逐项展开正常 |
| 手机分身设置面板（地址/已配对 2/5/在线/待审批/always 规则/审批超时/手机端已加载 4 + 解绑本机） | 正常 | 非 loopback 设备模式显示正确；桌面专属卡片按 `data.loopback===true` 隐藏，符合设计（client.js:2004） |
| 窄屏补丁（设置导航/提问卡全屏/图标按钮/侧栏/自动收起/键盘抑制/目录流程） | 正常 | `client.js` 注入，APP 窄屏命中 `data-dmb-narrow=1` |
| 目录选择（工作区） | 正常 | 走宿主 RPC `/directory/pick` → `ctx.directoryPicker`，非 WebView file input，APP 无差异 |
| 文件选择 `<input type=file>` / JS confirm/prompt/下载 | 不适用 | 扫描宿主 UI bundle 未发现此类调用；APP `WebChromeClient` 为空是潜在风险但当前无真实功能缺失，未改 |

### 1.2 APP 原生外壳

| 项 | 结论 | 证据 / 备注 |
|---|---|---|
| 扫码/深链一键配对（`dshmobile://pair/` + 一次性 6 位码 5min） | 正常 | 真机深链回填 base+code，配对创建 `android-phone`，状态「已连接」 |
| 手动配对（密码/连接码，followRedirects(false) 保 303 Set-Cookie） | 正常 | 见 `docs/qa/ACCEPTANCE-REPORT.md` §8 |
| 连接状态指示（已连接/连接中/重连中） | 正常 | 状态卡显示绿色「已连接」；轻微视觉遮挡 WebView 右上角按钮文字，但按钮仍可点，仅外观问题 |
| 无障碍服务手动开启（系统强制，不可编程） | 正常 | 真机 `settings put secure ...` 开启后 service connected；符合平台与 Play 政策硬约束 |
| 前台保活 / WebSocket 单飞重连 | 正常 | 修复连接风暴后 E2E connect=1、failure=0、30s 空闲 PID 存活 |
| WebView Cookie 同步（SSE 鉴权 dmb） | 正常 | `connectNow()` 写 `CookieManager`，`devices.online` 从 0→1，审批可达 |
| 设备配额（APP 1 台自动替换 / Web 3 台 / 全局 5） | 正常 | `test/device-quota.test.mjs` 6 checks PASS |
| 外部推送通道（绑定通知） | 正常 | 复用桌面 ChannelCard；宿主侧能力 |

### 1.3 设备控制（PC 下发 → APP 执行）

| 项 | 结论 | 证据 / 备注 |
|---|---|---|
| 审批卡原生渲染（工具名/风险/summary/倒计时/决策） | 正常 | SSE `/events` 推送，phone WebView 原生渲染；真机 uiautomator + 截图 |
| **审批卡「始终允许」对 phone_control 恒 409 + 挂起到超时** | **已修复** | 见 §2；真机确认仅剩「仅本次 / 拒绝」 |
| get_ui_tree 返回真实控件树 | 正常 | E2E invoke 200，返回 FrameLayout 层级 |
| tap 模拟点击 | 正常 | `e2e-tap-clean.mjs` → `matchedNode:true` |
| input_text / swipe / back / home / recents / wait_ui / launch_app / get_state | 正常 | 11 动作在 `InstructionExecutor` 映射实现；高危前置拦截 |
| 截图 | 正常（环境降级） | API 29 返回 `screenshot_unsupported`「需要 Android 11+」，符合设计；API 30+ 走 TakeScreenshotCallback |
| 高危动作拦截（锁屏/卸载/短信/电话/支付/删除/系统设置） | 正常 | `make_call` → `high-risk-action-blocked`，无审批卡 |
| reject 决策不下发指令 / always 被 409 拒绝（fail-closed） | 正常 | E2E3 验证；本次修复进一步在 UI 层隐藏无效 always 按钮 |
| 结果 status 白名单 / 截图结果帧与二进制帧合并 / 断线 fail-closed | 正常 | `test/control-plane.test.mjs` 12 checks PASS |

## 2. 本次修复项详述

### 修复 1：`phone_control` 审批卡的无效「始终允许」按钮（UI/行为不一致）

- **现象**：任意 `phone_control` 审批卡展示「始终允许」按钮与「将记住：phone_control（仅工具名，参数不可识别）」文案。但 `lib/approval-bridge.js` 的 `decide('always')` 对 `isPhoneControl` 恒返回 `{ok:false, error:'always-not-allowed-for-phone-control'}`。用户点击后决策失败、审批挂起到 60s 超时才 fail-closed——展示了一个点了必然失败且有害的按钮。
- **根因**：后端 `decide` 早已禁止 always（安全红线），但下发给前端的审批请求对象未携带该约束标记，前端无差别渲染三按钮。
- **修复（双保险，后端 decide 逻辑不动）**：
  1. 后端 `lib/approval-bridge.js`：审批 `request` 增加 `noAlways: phoneControl === true`，前端据此隐藏按钮与记住文案。
  2. 前端 `client.js` `Card`：`request.noAlways` 时不渲染「始终允许」按钮、`将记住…`/`参数不可识别` 文案；即便被人为构造 `decide('always')`，也降级为 `once`（永不落 always 规则）。
  3. 后端 `decide('always')` 保持独立拒绝，作为第二道防线。
- **变更文件**：`lib/approval-bridge.js`、`client.js`、`test/approval-bridge.test.mjs`（+2 checks）、`test/static-contracts.test.mjs`（C11 锁定 UI 行为）。
- **验证**：`npm test` 全绿（approval 18 checks，含 `phone_control` 标记 `noAlways=true` 与普通工具 `false`）；`npm run check` exit 0；静态契约 C1/C5/C7 未被破坏。HMR 重载宿主后真机触发审批，uiautomator dump 与截图确认卡片仅有「仅本次 / 拒绝」，无「始终允许 / 将记住 / 参数不可识别」。

### 修复 2：Android 10 WebView 宿主 UI 三组件不加载（`Promise.withResolvers` 缺失）

- **现象**（用户报「左侧会话记录没同步、模型选择、底侧插件没同步」）：真机侧栏「会话 > 未分组」下无任何历史会话；composer 上方模型选择器、底部工具行均未呈现可用状态；但插件注入的审批卡/手机分身设置却正常。
- **根因**：宿主在注入页面 `</body>` 处有内联脚本 `(globalThis.__DSH_BOOT_READY__ ??= Promise.withResolvers()).resolve()`。`Promise.withResolvers` 是 ES2024 API，Android 10 WebView（Chromium ~109）不支持，抛 `Uncaught TypeError: Promise.withResolvers is not a function`，boot-ready Promise 永不 resolve，宿主 React 组件初始化整体挂起；插件注入脚本在 `<head>`、走另一条链，故不受影响——恰好解释了「插件组件正常、宿主三组件全空」。核对 logcat：`[INFO:CONSOLE(99)] "Uncaught TypeError: Promise.withResolvers is not a function"`。
- **修复**：`lib/index-inject.js` 的 POLYFILL 顶部（AbortSignal 补丁之前、`</head>` 注入顺序内）新增 `typeof Promise.withResolvers!=='function'` 时定义兼容实现，返回 `{promise,resolve,reject}`。
- **变更文件**：`lib/index-inject.js`、`test/index-inject.test.mjs`（新增 4 checks：polyfill 存在且语义正确、注入顺序早于 boot-ready 脚本、早于 AbortSignal 补丁、与 Node 原生语义一致）、`package.json`（test/check 脚本登记）。
- **验证**：`npm test` 全绿、`npm run check` exit 0；HMR 重载后抓取真实注入页确认 polyfill 位置早于 boot 调用（`poly idx 47795 < boot idx 49461`）；真机 force-stop + 重启后 logcat 无 `withResolvers` 报错、WS connect=1 无风暴；真机截图确认会话列表出现真实会话与工作区、工具行 7 控件完整、模式选择器可点击弹出。

## 3. 验证环境与复现

- 热加载：备份 `C:\Users\Administrator\.dsh\profiles\desktop\cordis.patch.yml` → 追加无害注释触发 HMR → probe `/phone-control/tool` 200 → 还原（15393 bytes）。未重启宿主会话。
- 测试命令：`npm test`（全绿）、`npm run check`（exit 0）、`node test/approval-bridge.test.mjs`（18 checks）。
- 真机脚本：`D:\AgentHome\temp\opencode\approval-ui-observe.mjs`（触发 pending 审批不决策）、`status.cjs`、`e2e-tap-clean.mjs`。
- 证据截图：`D:\AgentHome\temp\opencode\approval-fixed.png`（修复后审批卡）。

## 4. 遗留 / 待决项（非本次擅自改动）

- **窄屏模型名显示（待你决断）**：当前手机端模型选择器按 DMB-020（`client.js:386-408`）只显示通用图标，隐藏模型短名与推理等级。这是既有有意设计（避免节段名暴露与挤压窄屏控件），非数据未同步——点击已能正常打开模式选择器。若你希望手机端直接看到当前模型名，可调整为窄屏显示 `_triggerLabel`；我不替你决定，也未改。
- 原生「已连接」状态卡在设置页轻微遮挡 WebView 右上角「打开配置文件」文字（按钮仍可点）——外观级，未改，如需可后续调整为状态栏内嵌或缩短宽度。
- `android/` 尚未提交 git（untracked）；本次未做任何提交。
- `docs/design`、`docs/research`、`docs/qa` 为前序整理产物；本报告归入 `docs/qa/`。

## 5. 变更文件清单（本次修复）

- `lib/approval-bridge.js`（request 增加 noAlways）
- `client.js`（审批卡隐藏 always 按钮/记住文案，强制 always 降级 once）
- `test/approval-bridge.test.mjs`（+2 checks）
- `test/static-contracts.test.mjs`（C11）
- `lib/index-inject.js`（新增 `Promise.withResolvers` polyfill）
- `test/index-inject.test.mjs`（新增，4 checks）
- `package.json`（登记新测试与 check）
- 本报告 `docs/qa/APP-FEATURE-PARITY-REPORT.md`

> 说明：所有结论来自本机真机与实际脚本执行；未做最终产品发布决策，未做 git commit。
