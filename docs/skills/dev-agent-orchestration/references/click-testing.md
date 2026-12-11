# 点击等功能性测试 — Agent 实现方式

> 目标：让 Agent 在真实页面上执行「点击/输入/导航」并产出**可复核的证据**，而不是只生成测试代码。适用于阶段⑤（DSH + 浏览器工具），report-only。

## 1. 工具链（选型与理由）

| 层 | 选型 | 作用 |
|---|---|---|
| 确定性回归 | **Playwright Test**（`@playwright/test`） | role/text/testid 定位 + `expect` 断言，自动等待可操作性，降低 flaky；`trace: 'on-first-retry'` 留存证据 |
| Agent 驱动 | **Playwright MCP**（`npx @playwright/mcp@latest`，Node ≥20） | LLM 通过**可访问性快照**（`browser_snapshot`）操作浏览器，无需视觉模型；`browser_click` 按快照 ref 点击 |
| 方法论 | `web-gui-tester`（本地技能，黑盒 GUI 规则） | 只操作可见元素、DOM+截图交叉验证、禁止有副作用的 JS 注入、测试与修复分离、P0–P3 分级 |
| 备选驱动 | browser-use / computer-use | 需要「看图点坐标」时用；须限制其 `js()` 能力以保持黑盒 |
| 手机分支 | DSH `phone_control` / `phone_flow` + `phone-workflow-learning` | 原生 Android/配对手机；遇 C2/C3 停止，调用期间来电等待 |

为何快照型优于截图坐标型：快照给出稳定的元素 ref 与文本可供断言，可复现、抗 UI 微调；坐标型脆弱且需多模态模型。

## 2. Agent 配置（工具白名单是关键）

1. MCP 配置：`{"mcpServers":{"playwright":{"command":"npx","args":["@playwright/mcp@latest"]}}}`（Node ≥20，本机 `D:\node_js\node.exe`）。
2. 工具白名单：`browser_snapshot`、`browser_take_screenshot`、`browser_click`、`browser_type/fill`、`browser_console_messages`；**排除** `run-code` / JS-eval（防状态注入）。
3. 系统提示词内置五原则：
   - 纯黑盒：只操作可见可操作元素；只读 DOM 检查 + 截图允许；禁止注入 JS 改状态或绕过前端逻辑。
   - 忠于实际页面：正常操作失败即停并报告，不用其他路径强推。
   - 测试与修复分离：不改被测代码；阻塞就记录并跳过。
   - 代码与视觉交叉验证：每个状态都要 DOM 快照 + **已查看**截图，缺一不可。
   - 遵循浏览器工具自身规则（冲突时以工具规则为准）。
4. 证据目录：`--output-dir` 或显式文件名（相对工作区根），命名含测点编号如 `t1_before.png`。

## 3. 测试计划（P0–P3）

```yaml
id: P0-01
priority: P0
goal: 用户可搜索并看到结果标题
steps:
  - {action: fill,   by: role, name: Query,  value: shoes}
  - {action: click,  by: role, name: Search}
expect:
  dom: "heading 'Results' visible; URL matches /search?q=shoes/"
  screenshot: t1_after.png
```

- **P0 主流程**：表单提交、搜索、Tab 切换、核心按钮点击。
- **P1 交互反馈**：loading、成功/失败提示、禁用态、跳转。
- **P2 输入边界**：空值、超长、特殊字符、重复提交。
- **P3 布局样式**：重叠、溢出、对齐。
- 涉及真实写入/登录/支付：**先问用户确认**。

## 4. 每个测点的执行循环

```
browser_snapshot（初始 DOM） + browser_take_screenshot（初始视觉，查看）
   └─ 逐步：
        browser_click / browser_type
        → browser_snapshot + browser_take_screenshot（查看）
        → 比对 DOM 断言 + 视觉
        → browser_console_messages（读错误）
        → 判定 PASS / FAIL / BLOCKED / UNSUPPORTED_BY_RUNTIME
```

- 定位失败：先**重新观察**（新快照 + 截图），再判断是页面 bug 还是定位器问题；**禁止** force-click、Tab 绕过、URL 构造、刷新/后退逃逸。
- 瞬时状态（toast/tooltip/loading）：**同一次调用**内完成「前截图 → 点击 → 等状态 → 后截图」，然后查看两张图。
- 工具无 console 能力时：用页面可见错误表现作证据，如实说明无法采集 console。

## 5. 缺陷报告模板（证据路径必填）

```markdown
## BUG-00X — <短标题>
Priority: P0|P1|P2|P3   Status: FAIL|BLOCKED|UNSUPPORTED_BY_RUNTIME
Test point: <id + goal>
Steps: 1 … 2 …
Expected (DOM): <快照断言>   Expected (visual): <截图应呈现>
Actual (DOM): <快照摘录 / 路径>
Actual (visual): ![after](file:///abs/path/evidence/t1_after.png)
Console: file:///abs/path/evidence/t1_console.txt（或「不可用」）
Repro before: ![before](file:///abs/path/evidence/t1_before.png)
```

## 6. 落地步骤 + CI 门禁

1. 固定栈：Playwright Test + Playwright MCP（Node ≥20）；browser-use 锁 `browser-use==1.0.12`。
2. 写确定性 P0 回归脚本，`npx playwright codegen <url>` 录制点击生成定位器/断言。
3. 配置功能测试 Agent（白名单 + 五原则 + 证据目录）。
4. 先跑通 1 个 P0 冒烟点，确认两类证据都在且截图被**查看**。
5. 扩展到 P1 → P2 → P3；会话开始即注册 console 采集。
6. FAIL 转缺陷模板；修复 Agent（③）在测试**宣告完成后**才介入。
7. CI：每个 PR 跑 Playwright P0；每夜/发版跑功能测试 Agent；失败附 `trace.zip`。

## 7. 手机/原生 App 分支（DSH）

- 若 A1 不成立（目标不是 Web URL），改用 dsh-mobile-agent 的 `phone_control` / `phone_flow` 做真实设备点击，流程学习走 `phone-workflow-learning` 技能。
- 遵循该技能的约束：以 `phone_profile`、`phone_get_state`、`phone_observe` 起步；优先稳定选择器（description/text/resourceId），坐标兜底；每步记录 before/after 证据。
- **停止条件**：C2 敏感页面/个人数据、C3 破坏性或高风险动作（删除、支付、关机、锁屏、恢复出厂）；来电时等待；无障碍或连接断开时请用户恢复，不绕过权限门。
- 凭据、OTP、token、个人数据不写入 recipe/skill；仅存非敏感变量。

## 8. 模型配对（与阶段⑤的总表一致）

- 快照型：`dumate/qwen38-flash`、`autoclaw/zai_glm-5.3-flash`、`zcode/GLM-5.3-Flash`；国际 `gemini-3.8-flash`、`claude-sonnet-5-5`。
- 坐标型多模态：`dumate/qwen2.5-vl-32b-instruct`、`dumate/ernie-4.5-turbo-vl-32k`；国际 `gemini-4-carbon`。
- 确定性 P0 脚本走 Playwright，**零模型成本**。
