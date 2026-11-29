# 审批超时自动放行 + 手机模式图标切换：改造与真机验证报告

> 日期：2026-11-28 | 性质：按用户 m07590 要求改造，已实现并验证 | 未做 git commit

## 0. 结论

两项改造均已完成并通过验证：

| 改造 | 结论 |
| --- | --- |
| 审批卡倒计时结束自动按「仅本次」通过 | ✅ 真机受控实验：脚本不点任何批准，60.8s 后指令返回 200 ok 并执行（同一脚本改造前 60.2s 返回 approval-unavailable） |
| 触发入口改为手机小图标 + 模式切换 | ✅ 真机：图标单个渲染、点击弹 toast、后端模式状态切换成功、systemPrompt 随模式变化 |

约束保持：审批卡 UI、审批门流程、`phone_control` 工具链均未改，只改超时 timer 行为与触发入口。

## 1. 改动文件清单

### 改造 1：审批倒计时超时自动放行
- `lib/approval-bridge.js`
  - `entry.timer` 超时回调：`config.approvalTimeoutAutoAllow !== false` 时 `settle(entry, 'allowed-once')`（日志标注 `auto-allow on card timeout`），否则维持旧的 `unavailable`。
  - 顶部注释同步说明新语义；无设备在线的 `finishWithoutDevice` **仍保持 fail-closed**（用户根本没看到卡片）。
- `index.js`
  - `DEFAULTS.approvalTimeoutAutoAllow = true`；`normalize()` 中 `config.approvalTimeoutAutoAllow = input.approvalTimeoutAutoAllow !== false`（可用配置关闭退回 fail-closed）。
- `test/approval-bridge.test.mjs` / `test/phone-control-e2e.test.mjs` / `test/phone-control-gate.test.mjs`
  - 超时用例改为断言 `allowed-once`；各补一条 `autoAllow:false` 用例保留 fail-closed 覆盖。

### 改造 2：手机模式图标切换
- `lib/routes.js`：新增 loopback/已配对设备可达的 `GET|POST /phone-control/mode`，读写 `deps.phoneMode.enabled`。
- `index.js`
  - 模块级 `const phoneMode = { enabled: false }`；作为 `phoneMode` 依赖传给 `registerRoutes`。
  - `registerPhoneControlAgentTool` 的 `systemPrompt.section` text 改为函数：模式开启时提示 `PHONE MODE IS ON ... prefer phone_control / run_plan`，关闭时为原文案。工具注册 / execute 委托 `invoke` 不变。
- `client.js`
  - 移除原「📱 控制手机」按钮插入引导提示词的交互（`installPhoneControlShortcut`）。
  - 新增 `installPhoneModeToggle`：composer 工具条区单个 📱 小图标（`.dmb-phone-mode`），点击 `POST /phone-control/mode {enabled}` 切换模式并弹 `.dmb-phone-toast` 提醒；MutationObserver + DOM 查询双重幂等，避免重复图标；启动时 GET 后端状态同步图标。
  - 文案键 `phoneModeBtn` / `phoneModeOnToast` / `phoneModeOffToast`（避开旧禁词）。
- `test/static-contracts.test.mjs`
  - C13 改写为断言「图标 + mode 路由 + toast + 无 insertText 提示词插入」。
  - 新增 C14 锁定审批超时自动放行与配置开关。

## 2. 验证证据

- `npm test`：全绿（含静态契约 C12/C13/C14、approval-bridge 19 checks、phone-control-e2e 10 checks、phone-control-gate、control-plane 12 checks 等）。
- `npm run check`：exit 0。
- Gradle（D 盘环境）：`gradlew.bat testDebugUnitTest assembleDebug --no-daemon --console=plain` → BUILD SUCCESSFUL（42 tasks），APK `android/app/build/outputs/apk/debug/app-debug.apk`。
- 插件重载：`plugin_manager` 对 `include:dsh-mobile-bridge` 禁用→启用，`/control/status`、`/phone-control/tool`、`/phone-control/mode`、`/phone-profile.json` 全部 200；模式路由 GET/POST 状态正确往返。
- 真机 HONOR KKG-AN00 / Android 10 / YXDBB20902201027（host 51941）：
  1. 图标单个渲染：截图 `ux/verify-mode-loaded.png`，composer 左下角单个 📱 图标。
  2. 点击弹提醒：截图 `ux/verify-mode-toast2.png` + uiautomator 检出「已切换到手机模式，后续操作将在手机上执行」，图标 `aria-pressed=true`。
  3. 模式生效：后端 `GET /phone-control/mode` 由 false→true；agent 工具注册 mock probe 仍为 `["phone_profile","phone_control","run_plan"]`，两个 systemPrompt section 仍在。
  4. 倒计时自动通过：`ux` 受控脚本 `approval-controlled2.mjs` 不点任何批准，60.8s 后返回 `200 {"ok":true,"status":"ok", ...真实UI树}`。

## 3. 关键交互说明

- 手机模式开关只影响 systemPrompt 引导（让 Agent 优先使用手机控制工具），**不改变工具注册、审批门或任何执行路径**；关闭时恢复默认引导。
- 审批卡倒计时走完默认放行（仅本次），保留 `approvalTimeoutAutoAllow:false` 配置开关可退回 fail-closed；无设备在线（用户没看到卡片）始终 fail-closed，不会静默放行。

## 4. 已知限制

- 模式状态存于插件进程内存，host 重启后回到默认关闭（图标本地默认关闭）。
- 倒计时自动放行是用户明确要求的放松：卡片显示期间用户仍可点「拒绝」阻止；但若用户完全不操作，60s 后指令会执行。
- P1-2 宿主侧 dsh-windows-mcp 欢迎弹窗堆叠遮挡为其他插件行为，不在本改造范围。
