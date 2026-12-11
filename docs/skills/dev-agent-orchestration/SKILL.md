---
name: dev-agent-orchestration
display_name: "Dev Agent Orchestration"
description: "选型并编排软件开发 Agent：把需求理解、技术方案、代码开发、自测、点击等功能性测试分配给本机 Agent，为每阶段配对国内/国外高性价比模型，定义交接物、门禁、最小落地组合与点击测试实现方式。Use when the user asks for Agent 选型/分工/模型配对, 阶段协作顺序, 最小 Agent 组合, or 让 Agent 实现点击等功能性测试."
---

# Dev Agent Orchestration

## Outcome

产出一份可直接执行的五阶段交付流水线：**每个阶段有唯一 Agent、唯一交接物、国内外高性价比模型配对、可验证的门禁与验收标准**，并明确最小落地组合以及「点击」等功能性测试的具体实现方式。不要输出纯模型排行榜。

## Assumptions and boundaries

- `[实测]` 本机已确认的 Agent 为 **pi、Claude Code、Codex、OpenCode、Hermes、DeepSeek Harness** 六个；Magpie 是模型网关，不是 Agent。CLI 路径与已配置模型见 `references/model-pairs.md`。
- `[假设]` A1–A7（目标形态、团队规模、额度、价格口径、测试栈、主力模型策略）逐条列在 `references/model-pairs.md`；未实测的模型效果与跨厂商质量对比一律标注 `[假设]`。
- `[刊例价]` 价格为官网刊例价；国内模型有峰谷/限时活动，落地前核对控制台账单。
- 禁止把 API key、token、个人数据写入本 skill、交接物或报告。
- ③ 开发 与 ④ 自测 / ⑤ 功能测试必须使用**不同模型和不同 Agent 实例**；④⑤ **只报告不修改**被测代码。
- 涉及真实登录、写入、支付，或手机端 C2/C3（个人数据/高风险）操作，先取得用户确认；遇到即停，不绕过权限门。

## Pipeline at a glance

| 阶段 | Agent（本机实测 CLI） | 交接物 | 配对模型（本机优先 / 国际可选） | 门禁 |
|---|---|---|---|---|
| ① 需求方案理解 | **pi**（`D:\pi-agent\pi.ps1`） | `REQ.md` | `dumate/qwen38-flash`、`workbuddy/hy4flash-free` / `gpt-6-luna`、`claude-haiku-5-5` | 人工冻结需求基线 |
| ② 技术方案输出 | **Claude Code**（`%APPDATA%\npm\claude.ps1`） | `DESIGN.md` | `zcode/GLM-5.3`、`dumate/deepseek-v4-pro` / `claude-opus-5-5`、`gemini-4-carbon` | 人工评审通过（唯一建议升顶配阶段） |
| ③ 代码开发 | **Codex** 主 + **OpenCode** 并行（`%APPDATA%\npm\codex.ps1`、`opencode.ps1`） | 代码 + 单测 + PR + `CHANGELOG` | `dumate/qwen38-flash`、`zcode/GLM-5.3-Flash`、`opencode-zen-free/hy4-flash-free` / `claude-sonnet-5-5`、`gpt-6.2-sol` | 构建通过、lint/type 无错 |
| ④ 自测 | **Hermes**（`%LOCALAPPDATA%\hermes\bin\hermes.exe`） | `QA_REPORT.md` + 补充测试 | 审查用 `zcode/GLM-5.3` 或 `dumate/qwen38-flash`；机械检查用 `workbuddy/hy4flash-free` / `claude-sonnet-5-5` + `gpt-6-luna` | P0/P1 清零或明确豁免 |
| ⑤ 点击等功能性测试 | **DeepSeek Harness**（`D:\DevTools\Dsh`）+ Playwright MCP / `web-gui-tester` | `FUNC_TEST_REPORT.md` + 证据目录 | 快照型 `dumate/qwen38-flash`、`autoclaw/zai_glm-5.3-flash`；坐标型 `dumate/qwen2.5-vl-32b-instruct`、`GLM-5.3-Flash` / `gemini-3.8-flash`（截图型 `gemini-4-carbon`） | P0 阻塞清零、证据齐全 |
| （贯穿·可选）编排 | 人 + 脚本/CI，不单独设 Agent | 状态表、流转指令、门禁判定 | `workbuddy/hy4flash-free`、`GLM-4.7-Flash`（免费）/ `gpt-6-luna`、`claude-haiku-5-5` | 交接物齐全才放行 |

完整的八列表格（阶段、Agent角色、具体分工、输入输出与交接物、推荐配对模型、选择与配对理由、成本/效果权衡、验收标准）见 `references/stage-assignment.md`。

### Stage completion criteria

1. **① 需求方案理解 — pi**：把模糊需求拆为可验收条目（目标/用户/范围/约束、功能清单、Given-When-Then 验收标准、歧义待确认表）；**只澄清不发散**。**Completion criterion:** 每条需求可追溯到来源，验收标准可测，歧义全部列入待确认表，人工确认后冻结 `REQ.md`。
2. **② 技术方案输出 — Claude Code**：产出模块/接口/数据模型、技术选型与备选、时序与异常路径、非功能要求、任务拆解与风险表。**Completion criterion:** 每个需求点都有设计对应，关键取舍写明「为何不选备选」，`DESIGN.md` 可被③直接编码且人工评审通过。
3. **③ 代码开发 — Codex（主）+ OpenCode（并行）**：按 `DESIGN.md` 分任务实现、补测试桩、本地构建、小步提交；方案歧义回写②，不自行拍板。**Completion criterion:** 构建通过、单测覆盖新增逻辑、无 lint/type 错误、PR 可被独立评审。
4. **④ 自测 — Hermes**：独立代码评审（正确性/边界/安全/规范）、补单测、跑静态检查与既有测试；只报告不修改。**Completion criterion:** 每个缺陷可定位到文件/行且可复现，P0/P1 清零或豁免，`QA_REPORT.md` 留档。
5. **⑤ 点击等功能性测试 — DSH + 浏览器工具**：按 P0–P3 对真实页面执行点击/输入/导航，DOM 快照 + 截图双验证，采集 console 错误，输出带证据路径的缺陷报告。**Completion criterion:** 每个测点都有「已查看」截图与 DOM 断言，缺陷含 before/after 与 console 证据，P0 阻塞清零，测试与修复严格分离。

## Handoffs and failure loop

```
人工确认需求
   ▼
[① pi] ── REQ.md ──▶ 人工冻结基线
   ▼
[② Claude Code] ── DESIGN.md ──▶ 人工评审（顶配把关）
   ▼
[③ Codex + OpenCode] ── 代码/单测/PR ──┬──▶ [④ Hermes] ── QA_REPORT ──┐
   ▲                                    └──▶ [⑤ DSH] ── FUNC_TEST_REPORT ─┤
   └────────── 缺陷回流（P0/P1 必修，修复后重跑对应回归）◀───────────────┘
   ▼
交付：③ 产物 + ④⑤ 报告归档
```

- **正向交接**：交接物是下一阶段的唯一输入，禁止口头传递。
- **门禁**：① 基线冻结、② 人工评审、④/⑤ 缺陷分级清零，三道人工把关。
- **回流**：④⑤ 只报告；缺陷回③，修复后再跑回归。
- **隔离**：③ 与 ④⑤ 不同模型、不同实例，避免同源盲点。

## Click-through functional testing (implementation)

- 双轨：**确定性 P0 回归用 Playwright Test 脚本**（零模型成本）；**P1–P3 探索用 Agent + Playwright MCP 的可访问性快照**（`browser_snapshot` → `browser_click`/`browser_type` → 再快照 + 截图 → `browser_console_messages`）。快照型优先，只有「看图点坐标」才需要多模态。
- 五原则：纯黑盒（禁 JS 注入改状态）、忠于实际页面（失败即停，不换路径强推）、测试与修复分离、DOM 与截图交叉验证且截图必须被查看、冲突时以浏览器工具自身规则为准。
- 工具白名单：`browser_snapshot`、`browser_take_screenshot`、`browser_click`、`browser_type/fill`、`browser_console_messages`；排除 `run-code`/JS-eval。
- 缺陷报告必填：测点编号、P0–P3、可复现步骤、DOM 摘录、before/after 截图绝对路径、console 证据路径（或无能力时如实说明）。
- 若目标为**原生 Android/配对手机**分支：改用 DSH 的 `phone_control`/`phone_flow` 与 `phone-workflow-learning` 技能，遇 C2/C3 停止。
- 完整工具链配置、测试计划 YAML、执行循环、缺陷模板与 CI 门禁见 `references/click-testing.md`。

## Minimal combo to land first

**Codex（覆盖①②③）+ Hermes（④）+ DSH（⑤）**，加一条 Playwright 工具链；OpenCode 作为③的低成本并行/替代，pi 与 Claude Code 仅在需求歧义或方案高风险时按需接入；编排由人 + 脚本/CI 承担。

理由：覆盖全流程 + 保留「开发 ↔ 测试」必要隔离 + 交接损耗最低；把 ①②③ 合并到一个 Agent 保上下文连续并复用 prompt 缓存，④⑤ 必须独立（自己审自己等于没有质量门禁）。**3 个是下限**：把质量或功能测试并入开发，会同时失去独立视角与工具白名单/证据纪律。扩展路径见 `references/stage-assignment.md`。

## Runtime contract

- 本 skill 是 `docs/skills/dev-agent-orchestration/SKILL.md` 的**提示词层技能**，供 Agent 读取；它不是 `lib/skill-store.js` 中 `SKILL_VERSION=1` 的运行时 `{cap, args}` 技能（后者只用于手机确定性重放）。
- 若要把手机操作流程固化为可重放技能：用 `phone-workflow-learning` 记录并验证 Recipe，再用 `skill_run(action="migrate"/"promote")` 固化。
- 调用语：`Use $dev-agent-orchestration to plan the agent lineup and model pairs for this delivery work.`

## Done criteria

- 五阶段各有 Agent、交接物、模型配对、门禁与可测验收标准，且未输出纯排行榜。
- ③ 与 ④⑤ 模型/实例隔离，缺陷可回流并触发回归。
- 点击测试有工具白名单、证据规范、P0–P3 分级与 CI 门禁；手机分支有 C2/C3 停止规则。
- 给出最小三 Agent 组合及扩展路径。
- 所有未实测项标注 `[假设]` 或 `[刊例价]`，无凭据泄漏。
