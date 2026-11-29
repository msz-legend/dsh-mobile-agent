# 手机控制注册为 Agent 工具 + 对话触发 UI 按钮 —— 实施报告

> 日期：2026-11-28 | 性质：实现 + 真机验证 | 未做 git commit

## 0. 结论

按用户选定的「第二条」完成：把 `phone_control` 与 `run_plan` 用 `ctx.tools.register(defineTool(...))` 注册成真实 Agent 工具，配 `systemPrompt.section` 引导；并在对话输入框旁加「控制手机」快捷按钮，点击把引导提示词填入 composer。从此可在对话中直接驱动手机操作，**每一次操作仍强制在手机上人工点「仅本次」确认，注册不引入任何绕过审批的路径**。

## 1. 改动清单

| 文件 | 改动 |
| --- | --- |
| `index.js` | 新增 `registerPhoneControlAgentTool(ctx, phoneControlTool, log)`：同图片工具的降级模式（拿不到 `ctx.tools.register` 或 `defineTool` 就静默跳过，不阻塞 fiber）；注册 `phone_control`（16 个 action）与 `run_plan`（声明式计划）两个工具，`execute` 委托 `phoneControlTool.invoke`（内含强制审批门）；`systemPrompt.section('dsh-mobile-bridge-phone-control')` 引导先画像再控制、每次需确认；返回 disposer 清两个工具 + section。`apply()` 内调用并用 `ctx.effect` 托管 disposer。 |
| `client.js` | 新增 `installPhoneControlShortcut()`：MutationObserver 在 composer 父容器幂等插入「📱 控制手机」按钮（用 DOM 查询去重，避免插件热重载/多 observer 造成重复按钮）；点击把 `T.phoneHintText` 引导词用 `execCommand('insertText')` 优先、Range API + InputEvent 回退的方式写入 contenteditable composer；配套 CSS `.dmb-phone-hint`（含暗色主题）；`T.phoneHintBtn` / `T.phoneHintText` 文案（避开静态契约禁词）。 |
| `test/static-contracts.test.mjs` | 加 C12（工具注册 + execute 委托 invoke + systemPrompt + 禁用绕过路径）、C13（UI 按钮 + 插入逻辑 + 文案）。 |

## 2. 关键设计约束

- **审批不绕过**：两个工具的 `execute` 都只调用 `phoneControlTool.invoke`，`invoke` 内 `outcome !== 'allowed-once'` 直接返回 error，从不直接调 `controlPlane.execute`。`run_plan` 的分组审批也走同一 `invoke` 的 `run_plan` 分支。
- **降级安全**：宿主无公开注册 API 时静默跳过（`ctx.provide` + `/phone-control/{tool,invoke}` HTTP 入口仍可用），不因注册失败阻塞插件加载。
- **schema 合规**：`defineTool` 的 object 节点都显式声明 `additionalProperties`（true/false），符合 `@deepseek-ai/dsh-tools` 的 `assertSupportedJsonSchema`；output 有 `render` 函数、无保留名 `run_code`。

## 3. 验证证据

### 3.1 单元 / 静态
- `node test/static-contracts.test.mjs`：C1–C13 全通过（12 checks）。
- `npm test`：exit 0（approval 18 / control-plane 12 / gate 8 / phone-plan 7 / plan-runner 9 / quick-link 5 / pair 13 / device-quota 6 / phone-profile 5 / index-inject 4 / static-contracts 12 / tunnel-alert 9 / optimization-routes 5 / directory-pick 全过）。
- `npm run check`：exit 0（含 `node --check index.js`、`client.js`）。

### 3.2 mock apply（真实 cordis ctx 语义）
`D:\AgentHome\temp\opencode\mock-tools.mjs` 以 mock ctx（tools.register + defineTool + systemPrompt.section）调用磁盘 `apply()`：
```
APPLY OK
REGISTERED TOOLS: ["phone_profile","phone_control","run_plan"]
HAS phone_control = true / HAS run_plan = true / HAS phone_profile = true
SECTIONS: ["dsh-mobile-bridge-phone-profile","dsh-mobile-bridge-phone-control"]
phone_control.actions = 16 项（含 run_plan）
phone_control.execute / output.render = function；payload.additionalProperties = true
```
证明磁盘代码无加载期错误、三工具与两个引导 section 均被注册。

### 3.3 真机（HONOR KKG-AN00 / Android 10 / YXDBB20902201027）
- 宿主 PID 7760，端口 51941/8787；插件经 `plugin_manager` 对 `include:dsh-mobile-bridge` 禁用→启用重建 fiber（HMR 已 disposed，不能用 touch 触发）。
- 重载后路由全 200：`/control/status`、`/phone-control/tool`、`/overview`。
- 强制停止 + 重启 APP（重新注入 client.js）后，`uiautomator dump` 显示 **单个**「控制手机」按钮 [48,1848][345,1968]（幂等去重生效，此前为两个）。
- 点击按钮后 `uiautomator dump` 在 composer 中检出引导词「操作我的手机……先看界面」——Range 插入 + InputEvent 在真机 WebView 生效（`execCommand('insertText')` 在此 WebView 返回 true 却未写入，故加了文本校验回退）。

## 4. 触发方式（给用户）

1. 在手机上打开 DSH Web UI 任一会话；
2. 点输入框上方的「📱 控制手机」按钮 → 引导词自动填入；
3. 补充你想做的事（如「先看当前界面，点开设置」）后发送；
4. Agent 会调用 `phone_profile` 了解能力，再用 `phone_control` / `run_plan` 操作；
5. 每次操作手机上弹出审批卡，点「仅本次」才执行（无「始终允许」——该按钮对设备控制已隐藏）。

## 5. 已知限制

- P1-2：dsh-windows-mcp 插件首启欢迎弹窗堆叠遮挡主界面（宿主侧问题，非本 APP 缺陷，未改）。
- 未对真实 LLM 会话做「对话→自动调用 phone_control」的端到端跑通：本轮验证到「工具真实注册 + 引导按钮插入提示词 + 审批门 + 控制动作 E2E」各环，Agent 是否选中工具取决于模型判断，未做模型层断言。
- 工具需在插件重载后才对宿主可见；HMR disposed 期间必须走 `plugin_manager` 禁用→启用重建 fiber。
