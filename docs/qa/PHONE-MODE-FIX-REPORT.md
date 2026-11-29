# 手机模式开启却仍修改电脑配置 —— 修复报告

日期：2026-11-29
关联会话：`session-284a16b2-c489-4e62-9fa7-17a006ef37be`（标题「帮我把我的屏幕亮度调到最高」）
方案：方案 B 强化版（加强 systemPrompt 文字 + 修复提示注入时机），用户已授权（m10056「好的，按照这个来实行」）

---

## 一、问题现象

用户用**另一部（非测试机）手机通过浏览器**打开 DSH，在会话里选中了「手机模式」，发送「把我的屏幕亮度调到最高」。期望是在手机上通过模拟点击/原子能力完成，实际却是 Agent 在**电脑（Windows）**上执行：加载 `computer-use` skill → 6 次 `pwsh`（WMI 查显示器亮度、C# `Add-Type` 调 `dxva2.dll` 的 `SetMonitorBrightness`）去改电脑屏幕亮度。全程没有调用任何 `phone_control` / `run_plan` 手机工具。

## 二、根因（基于会话证据，已确认）

解压该会话的 `session.v4.jsonl.zstd`（zstd，解压到 `D:\AgentHome\temp\opencode\session-284a16b2.jsonl`，68 行）逐项核对：

1. **该会话的 system prompt 里完全没有手机相关引导**。提取 `system/message` 节点（正文长度 7247 字符），`dsh-mobile`、`phone_control`、`PHONE MODE`、`paired Android`、`phone-profile`、`run_plan`、`phone_profile` 全部为 0 命中。整条会话的工具头（`contextHeaders` → `request/header`）里也只有宿主默认工具 + skill/pwsh，没有本插件的手机工具。
2. **为什么没注入**：原实现把 `systemPrompt.section({name:'dsh-mobile-bridge-phone-control'})` 写在 `registerPhoneControlAgentTool()` 的 `try` 块内部（`index.js:305-310`）。只要 `ctx.tools.register` / `defineTool` 拿不到（工具注册表降级），整个 `try` 抛错 return null，段落注册被一并跳过。日志里有 `[phone-control] agent tool registration skipped` 的降级路径。
3. **cordis 服务访问限制**：即便不降级，代码是直接读 `ctx?.systemPrompt`，而 cordis 规定必须先 `ctx.inject(['systemPrompt'], cb)` 才能访问该服务，否则抛 `cannot get property "systemPrompt" without inject`。旧代码把它包在 try/catch 里静默吞掉，所以段落实际从未注册成功（画像 `phone-profile` section 也是同类问题）。
4. **即使注入成功也只是软约束**：旧文字是 "Prefer phone_control / run_plan"（建议用手机工具），不是禁止电脑工具。而 pwsh / computer-use / windows-mcp 是宿主和其他插件注册的工具，本插件无权拦截其执行——硬隔离需宿主级 tool guard，成本高且不可控。

一句话根因：**手机模式的引导文字既没成功注册进 system prompt（注入时机 bug），内容又只是软建议（不是硬约束），模型自然按普通电脑任务处理。**

## 三、修复内容（方案 B 强化版）

改动文件：`index.js`、`test/static-contracts.test.mjs`（PC 插件侧，未动 Android 端、未动宿主）。

### 1. 段落注册与工具注册解耦（修复"提示没进会话"）
- 新增独立函数 `registerPhoneModePrompt(ctx)`，只负责注册 systemPrompt 段落，与 `registerPhoneControlAgentTool` 完全分离。
- 用 `ctx.inject(['systemPrompt'], (scoped) => {...})` 正确访问服务，不再直接读 `ctx.systemPrompt`。
- 在 `apply()` 里（`index.js:734-735`）无条件调用：`const disposePhoneModePrompt = registerPhoneModePrompt(ctx)`。
- 效果：即使 agent 工具注册降级，手机模式引导文字也一定进入 system prompt。

### 2. 提示文字强化为明确约束（修复"软措辞"）
手机模式**开启**时，段落文字改为：
> PHONE MODE IS ON: the user switched THIS SESSION to act on the paired Android phone. HARD RULE FOR THIS SESSION: do NOT use any computer-side tool (pwsh, shell, terminal, computer-use, windows-mcp, file write/edit). Route EVERY user request through phone_control / run_plan on the paired phone instead, even when the request sounds like a PC task (for example screen brightness, volume, opening an app). Call phone_profile first, read the UI tree before tapping...

关键变化：从 "Prefer"（建议）改为 "HARD RULE ... do NOT use any computer-side tool"（本会话硬规则，禁止电脑工具），并明确「即使请求听起来像电脑任务也要走手机」——直接覆盖本次这类"调屏幕亮度"场景。

手机模式**关闭**时：短语改为 "A paired Android phone is available ... You can also keep using normal computer tools."，语义不变。

### 3. 静态契约守卫（C19）
`test/static-contracts.test.mjs` 新增 C19，断言：
- `registerPhoneModePrompt` 独立存在且在 `apply()` 中调用；
- 段落含 `HARD RULE FOR THIS SESSION` / `do NOT use any computer-side tool`；
- 旧软措辞 "Prefer phone_control / run_plan for the user" 已消失；
- `systemPrompt.section` 不再出现在 `registerPhoneControlAgentTool` 函数体内。

## 四、验证结果

| 项 | 结果 |
|---|---|
| `node --check index.js` | 通过 |
| `npm test`（全部 30+ 测试套件，含 C19） | 全绿，0 失败 |
| `npm run check` | 通过 |
| Mock 注入验证（A：ctx.tools 缺失降级；B：tools 正常） | 两种场景 `sectionRegistered: true`，段落名 `dsh-mobile-bridge-phone-control` |
| 插件重载 | `plugin_manager` 禁用→启用成功，`application: applied`，无 `cannot get property "systemPrompt"` 报错 |
| 路由健康 | `overview` 200、`phone-control/mode` 200（GET/POST 均正常，POST 切换后 GET 回读一致） |
| 模式切换 | 实测 POST `{"enabled":true}` → GET `enabled:true`；验证后已恢复 `enabled:false`（原状态） |

说明：用户是在**另一部手机的浏览器**里用的，那台浏览器会话的 system prompt 由它自己的会话创建时机决定。本次修复保证的是：**修复之后新建/重新组装的会话**，其 system prompt 一定会带上这段强化引导。已经创建完的历史会话（如 `session-284a16b2`）不会被追溯改写。

## 五、必须如实说明的局限

1. **仍是软约束**：方案 B 靠 system prompt 文字引导模型。绝大多数情况下模型会遵守，但**不构成 100% 硬保证**——理论上模型仍可能忽略提示去调用电脑工具。真正的硬隔离需要宿主提供全局 tool guard 拦截 pwsh/computer-use 等，属于另一个高成本议题。
2. **不追溯历史会话**：已结束的会话不会被改写，只对修复后新会话生效。
3. **浏览器端依赖**：另一部手机用浏览器访问时，引导是否生效取决于该会话是否正确加载了本插件；本次修复已把段落注册从工具降级中解耦，最大程度保证注入。

## 六、给你的建议（不替你决定）

- 现在可以在那部手机浏览器里**新开一个会话**，选中手机模式，再发一次「把屏幕亮度调到最高」验证效果。
- 如果仍偶发模型去动电脑，说明软约束不够，届时再评估是否需要投入做宿主级 tool guard（方案 A，成本高）。
- 未做 git commit（沿用项目一贯做法）。

---

改动文件：
- `index.js`（`registerPhoneModePrompt` 新增、`apply()` 注册、工具函数内段落移除、文字强化）
- `test/static-contracts.test.mjs`（C19）
