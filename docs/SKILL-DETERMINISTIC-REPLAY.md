# Skill 确定性重放：调研、数据结构与落地方案

日期：2026-12-02（Asia/Shanghai）

## 1. 结论先行

- **Recipe / Rule / Skill 三者的边界保持不变**：
  - Recipe：模型/示范沉淀出来的“怎么操作”，是候选经验；
  - Rule：Personal Agent 的“什么时候做”，负责事件触发；
  - Skill：从已验证 Recipe 提升出来的“可直接重放计划”，其 `description` 供模型判断是否选用，`plan` 由程序直接下发 APP Agent。
- 重放时**不调用模型、不做意图理解、不路由步骤**：`skill_run(action='run')` 只做加载 → verified 检查 → 严格匹配 → 变量渲染 → DSL 校验 → C3 复核 → `flowRunner.run()`。
- 选型依据来自 Anthropic / Agent Skills / OpenAI tools / MCP / Playwright / n8n / Home Assistant / Apple App Intents 的公开资料；结论是**用 Skill 描述做发现，用独立受限 DSL 做确定性执行**，不要把自然语言 Description 当成可执行计划。
- 用户已确认的关键取舍：混合沉淀（自动 candidate + 显式 promote）、严格匹配（包名 + 页面指纹 + 版本，不匹配即拒绝）、新增 `skill_run` 专用工具/路由、只存变量占位符不存具体值、新增 `skills.json` 并保留现有 `recipes.json` / Personal Agent 规则文件。

## 2. 业界调研结论（一手来源）

| 来源 | 关键事实 | 对本项目的含义 |
|---|---|---|
| [Anthropic: Building effective agents](https://www.anthropic.com/research/building-effective-agents) | workflow 是预定义代码路径，agent 由 LLM 动态决策；workflow 也可以包含 LLM 节点 | “workflow”不等于无模型重放，必须显式定义一条 bypass 路径 |
| [Agent Skills 规范](https://github.com/agentskills/agentskills/blob/main/docs/specification.mdx)、[概览](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview) | 必填 `name`/`description`，可选 `license`/`compatibility`/`metadata`/实验性 `allowed-tools`；渐进披露；不定义可执行 action IR | 借鉴 Description 作为发现入口，但不能把 SKILL.md 正文当作回放计划 |
| [OpenAI function tools](https://github.com/openai/openai-python/blob/main/src/openai/types/responses/function_tool_param.py)、[cookbook](https://github.com/openai/openai-cookbook/blob/main/examples/How_to_call_functions_with_chat_models.ipynb) | 工具定义有 name/description/parameters/strict；API 不执行函数，由开发者执行模型输出 | 模型只负责选择/填参，执行权必须留在本地程序 |
| [MCP 规范 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server)、[schema](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2025-11-25/schema.ts) | prompts 用户控制、resources 应用控制、tools 模型控制；annotations 只是 hints，不可信 | 不把模型生成内容直接当执行真源；注释不能当安全保证 |
| [Playwright codegen](https://playwright.dev/docs/codegen)、[Trace Viewer](https://playwright.dev/docs/trace-viewer) | 录制生成代码，locator 优先 role/text/test id 并减少歧义；trace 可含敏感数据 | 元素定位要稳定、可复核；录制数据要脱敏，默认本机保存 |
| [n8n workflow API](https://docs.n8n.io/connect/n8n-api/build-and-run/workflows) | 节点含 id/name/type/typeVersion/parameters，connections 显式连接；settings 有 staticData/pinData/redactionPolicy；versionId/activeVersionId 管理版本 | 版本、显式连接、脱敏策略必须是一等字段；注意节点 typeVersion ≠ 工作流版本 |
| [Home Assistant automation YAML](https://www.home-assistant.io/docs/automation/yaml) | 显式 `triggers[]`/`conditions[]`/`actions[]`；条件执行时检查，失败通常阻断后续动作 | Rule 继续承担 triggers/conditions；Skill 只承担 actions，运行时 fail-closed |
| [Node-RED flows API](https://nodered.org/docs/api/admin/types) | v2 用 `{rev, flows}`，历史上多种格式并存 | 从 Recipe/Rule 迁移到 Skill 必须保留 source 字段与兼容读取 |
| [Apple App Shortcuts](https://developer.apple.com/documentation/appintents/app-shortcuts) | App Intent 有类型化参数与预配置参数，Shortcut 可预置参数减少运行时输入 | 变量声明 + 调用方注入可实现“同 Skill 不同输入” |

## 3. 当前链路盘点（重构前）

1. 沉淀：Accessibility 事件 → `DemonstrationRecorder.kt` → `buildFromDemonstration()` → AppMemory Recipe v2 candidate/verified。
2. 存储：`lib/app-memory-store.js` → `<profile>/dsh-mobile-bridge/app-memory/recipes.json`。当前 profile 下该文件为空/不存在。
3. 匹配：`lib/recipe-matcher.js` 仅匹配 `version===2 && status==='verified'`，同页面指纹才精确复用；相似页面只给 guidance，绝不自动执行。
4. 加载：模型通过 `phone_learn.plan` 拿到 steps/guidance，再自行组织 `phone_flow`/`run_plan`；**没有直接 “按 recipeId 执行” 的入口**。
5. 执行：`phone_flow` / `run_plan` 经 `flowRunner` 一次审批下发；Personal Agent 规则链是唯一“不经模型”的执行链，但它与 Recipe 完全分离。
6. 缺口：成功执行不自动回写经验；无 Skill 验证闭环；Recipe 中具体输入文本没有变量化；timeoutMs/fixedTarget 等字段悬空；敏感过滤是黑名单。

## 4. 推荐 Skill 数据结构

推荐把“发现说明”和“可执行文件计划”放在同一个 JSON 对象中，但职责严格分离：

```json
{
  "id": "notes-capture",
  "version": 1,
  "status": "verified",
  "description": "在笔记应用中新建笔记并写入一段调用方提供的文本",
  "package": "com.example.notes",
  "pageSignature": {
    "fingerprint": "notes-list-v1",
    "resourceIds": ["fab_add"],
    "ocrKeywords": []
  },
  "preconditions": [
    { "type": "screen_state", "value": "on" }
  ],
  "variables": [
    { "name": "note_text", "source": "caller", "required": true, "maxLength": 200 }
  ],
  "plan": {
    "intent": "新建笔记",
    "steps": [
      { "cap": "launch_app", "args": { "package": "com.example.notes" } },
      { "cap": "wait_ui", "args": { "selector": { "by": "resourceId", "value": "fab_add" } } },
      { "cap": "tap", "args": { "selector": { "by": "resourceId", "value": "fab_add" } } },
      { "cap": "input_text", "args": { "text": "$note_text" } },
      { "cap": "tap", "args": { "x": 119, "y": 233 } }
    ],
    "on_failure": "stop_and_report",
    "max_steps": 8
  },
  "sourceRecipeId": "recipe-1",
  "contentHash": "sha256-of-canonical-fields"
}
```

字段职责：

- `description`：给模型看的“什么时候用我”；只出现在 `skill_run(list)` 结果中。
- `package` + `pageSignature.fingerprint` + `version` + `contentHash`：重放严格匹配的四要素；任一不匹配即拒绝，不做相似推断。
- `preconditions`：执行前检查（当前实现 `screen_state`/`foreground_package`）。
- `variables`：只允许调用方注入或事件字段注入；Skill 文件永久保存占位符 `$name`，不保存具体文本。
- `plan`：受限 DSL，沿用 `phone-plan-schema.js`，禁止控制流、risk 伪装、未知字段；`make_call`/`send_sms` 永久禁止。
- `status`：`candidate` → `verified` / `uncertain` / `failed`；只有 `verified` 可重放。
- `sourceRecipeId` + `contentHash`：迁移兼容与审计。

说明：公开规范中的 `license/compatibility/metadata/allowed-tools/postconditions/validation/redactionPolicy` 等属于推荐扩展方向；本轮落地优先实现最小可执行闭环，没有把它们伪装成“已实现”。

## 5. 与 Recipe / Rule 的字段映射

| Skill 字段 | Recipe v2 来源 | Rule 来源 | 说明 |
|---|---|---|---|
| `id` | 新生成 `skill_<recipeId>` | — | 显式迁移时可自定义 |
| `version` | 固定 `1` | — | Skill 自有版本 |
| `status` | Recipe `verified` → `candidate` | — | 必须显式 `promote` 为 `verified` |
| `description` | `intent` + 用户补充说明 | — | 供模型判断；不进入执行 |
| `package` | `recipe.package` | Rule 条件包（可选） | Skill 重放严格校验 |
| `pageSignature` | `recipe.pageSignature` | — | 严格指纹匹配 |
| `preconditions` | 默认 `screen_state:on` | Rule `conditions` | 触发条件留在 Rule，运行时前置条件可复制 |
| `variables` | args 中自由文本 → `$input_N` | `$event.*` 占位符 | 具体值永不落盘 |
| `plan` | `recipe.steps[]` | Rule `actions[].steps` | 统一为受限 DSL |
| `sourceRecipeId` | `recipe.id` | — | 迁移溯源 |
| `contentHash` | 规范化后计算 | — | 防篡改与版本绑定 |

迁移策略：

1. `skill_run(action='migrate', recipeId, description?)`：只接受 `version===2 && status==='verified'` 的 Recipe，生成 `status='candidate'` 的 Skill。
2. 文本字段（text/message/title/body/content）转 `$input_N`；selector/resourceId/package/fingerprint 等定位字段原样保留。
3. 人工或宿主验证后 `skill_run(action='promote', skillId)` 显式置为 `verified`。
4. `skills.json` 与 `recipes.json` 并存；`sourceRecipeId` 保持可追溯；旧 Recipe 不被删除。
5. 读取时任何非法 Skill 被跳过并记录日志，fail-closed。

## 6. 新存储与读出执行链路

### 沉淀阶段

```text
示范/事件 → DemonstrationRecorder → Recipe v2 candidate → 验证 → verified Recipe
         → skill_run(migrate) → Skill candidate → 显式验证 → Skill verified
```

### 模型判断阶段（允许模型参与）

```text
模型调用 skill_run(action='list')
  → 只拿到 verified Skill 的 description / id / version / fingerprint / variableNames
  → 模型按 Description 判断是否选用某个 Skill，并填入 variables
```

### 重放阶段（不调用模型）

```text
skill_run(action='run', skillId, version, variables, context)
  → SkillStore.get(skillId)
  → status === verified
  → skillMatchesContext(package/fingerprint/version/contentHash)
  → variables 必填/长度/未声明检查
  → renderSkillVariables(plan.steps)
  → validatePlan(DSL) + C3 复核
  → flowRunner.run(plan) → 一次审批 → APP Agent 执行点选/输入
```

Personal Agent 可在 Rule 中直接调用 `skill_run(run)`，从而让“通知触发 → 固定 Skill → 备忘录”完全不经模型。

### 调用选择与延迟口径

先查询已验证 Skill；仅在包名、页面指纹和其他已配置前置条件严格匹配时使用 `skill_run(run)`，不匹配即停，不擅自降级重放。没有合适 Skill 而操作步骤已明确时可选 `phone_flow` 批量执行；探索页面或需要逐组风险审批时继续使用相应原子工具或 `run_plan`。批量不是审批或 C3 的豁免，`make_call` / `send_sms` 仍在审批前被拒绝。

`phone_flow` 返回 `timings`，单位毫秒、使用 PC 单调时钟：`approvalMs` 是等待审批的时间，`executionMs` 是等待 controlPlane 完成的时间（包括手机执行和通信，不能当作纯设备耗时），`totalMs` 覆盖整个 flow 调用。未进入的阶段为 0；执行异常也计入执行时间。`skill_run` 另返回 `replayTimings.totalMs`，包含加载、匹配、渲染以及整个 flow 等待，不应与 `timings.totalMs` 相加。它们是单次观测而非性能保证，不包含模型选择或工具调用前耗时；审批接口抛异常时不返回正常结果指标。

## 7. 代码改动清单

新增：

- `lib/skill-store.js`：校验、版本、哈希、严格匹配、原子读写、状态管理。
- `lib/skill-runner.js`：变量渲染、严格匹配、DSL/C3 复核、`flowRunner.run()` 调用，返回 `modelRouted:false`。
- `lib/skill-migration.js`：Recipe → Skill candidate 的确定性迁移。
- `lib/register-skill-tool.js`：`skill_run` agent 工具（list/run/migrate/promote）。
- `test/skill-replay.test.mjs`：4 个用例（存储/严格匹配、无模型重放、整字符串变量、迁移脱敏）。

修改：

- `index.js`：import + 创建 SkillStore/SkillRunner + 注册 `skill_run` + `PHONE_MODE_TOOL_NAMES` + routes deps。
- `lib/routes.js`：新增 loopback-only `/skills.json`、`/skills/export`、`/skills/run`、`/skills/migrate`、`/skills/promote`。
- `package.json`：test/check 纳入新文件。
- `test/static-contracts.test.mjs`：新增 C37，断言 Description-only 发现、plan bypass 模型、无 `callModel/ctx.llm/agent.run`。
- `HANDOFF.md`：追加本节实施记录。

## 8. 验证步骤与结果

- `npm run check`：通过（新增 4 个 lib 文件语法检查）。
- `npm test`：全量通过；`skill-replay.test.mjs` 4/4；static-contracts C37 通过，现为 38 checks。
- 关键断言：
  - 相同 Skill 重放返回 `mode='deterministic-replay'`、`modelRouted=false`；
  - 严格上下文中替换的是 `$note_text` 的实际值，plan 原样进入 `flowRunner`；
  - 包名不匹配时直接拒绝且不触发 `flowRunner`；
  - Recipe 中的具体输入文本没有写进迁移后的 Skill。
- 真机/宿主热态验收（待执行一次有意的 DSH 重启后进行）：`skill_run(list)` → 选 Skill → `skill_run(run)` → OPPO/荣耀 APP 完成点选与输入；SSE/审批/日志确认无模型调用。

## 9. 风险与待确认问题

- **运行中的 DSH 尚未加载新路由/工具**：用户此前明确反对为每次小改动反复重启；本轮没有擅自重启。需要一次明确的重启才能做真机热态验收。
- 严格指纹依赖页面签名稳定；UI 改版会导致 Skill 拒绝重放，这是期望行为，但需要建立“重新学习 + promote”流程。
- 只渲染整字符串 `$name`，不支持字符串内插/表达式，避免引入可执行语义；若未来需要拼接，应新增显式 `format` 变量类型而非放宽正则。
- 当前脱敏沿用 `containsSensitive` 黑名单；越是自动化沉淀，越需要把敏感字段在录制阶段就丢弃。
- `allowed-tools`、postconditions、validation evidence 等扩展字段尚未实现；不应把本轮 Skill 当作经过安全审计的 RPA 平台。
- 是否让 Personal Agent 规则自动调用 Skill、以及哪些 Skill 允许被事件自动触发，仍需按白名单逐个确认。
