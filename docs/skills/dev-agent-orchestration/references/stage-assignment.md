# 阶段分工与模型配对总表

> 检索/实测基准日：2026-12-10（Asia/Shanghai）。本表是 `dev-agent-orchestration` 的核心参考。
> `[实测]` = 本机 CLI / Magpie provider 中确认存在；`[刊例价]` = 官网价格，未在本机验证账单；`[假设]` = 效果判断或目标形态，需小样本回归。
> 「推荐配对模型」列按「本机优先 / 国际可选」给出，任选一组即可；同一阶段不要同时启用两组付费额度。

## 1. 按阶段总表（八列）

| 阶段 | Agent 角色 | 具体分工 | 输入输出与交接物 | 推荐配对模型（具体名称） | 选择与配对理由 | 成本/效果权衡 | 验收标准 |
|---|---|---|---|---|---|---|---|
| **① 需求方案理解** | 需求分析 Agent = **pi**（`D:\pi-agent\pi.ps1`；轻量、切换模型快） | 把模糊需求拆成可验收条目：目标/用户/范围/约束、功能点清单、Given-When-Then 验收标准、歧义与待确认项；只澄清不发散 | 入：原始需求、会议纪要、参考资料<br>出：`REQ.md`（需求规格 + 验收清单 + 待确认表）→ 人工冻结后交② | 本机 `dumate/qwen38-flash`（`[实测]` 已配置，￥0.8/2.7，中文语义强）、`workbuddy/hy4flash-free`（免费档）；国际 `gpt-6-luna`/`claude-haiku-5-5`（$0.10/$0.50） | 需求偏语义与结构化、中文场景多，中档足够；1M 上下文可一次吞下全部资料做交叉校验；不必用顶配 | 用中档而非顶配，顶配预算留给②；国内 flash 档中文歧义识别更稳且便宜 | 每条需求可追溯来源；验收标准可测；歧义全部进待确认表；人工冻结基线 |
| **② 技术方案输出** | 架构设计 Agent = **Claude Code**（`%APPDATA%\npm\claude.ps1`） | 模块/接口/数据模型、技术选型与备选、时序与异常路径、性能/安全/兼容、任务拆解与工时、风险清单 | 入：`REQ.md`<br>出：`DESIGN.md`（架构图/接口表/数据模型/任务拆解/风险表），交③ | 本机 `zcode/GLM-5.3`（Coding Plan 额度）、`dumate/deepseek-v4-pro`（闲 4.5/13.5）；国际 `claude-opus-5-5`($4/$20)、`gemini-4-carbon`($4/$20) | 架构决策错误代价最高、调用频次低，值得最强推理 + 长上下文一次看全；方案阶段顶配边际收益最大 | **唯一建议升顶配**的阶段；人工评审把关；可让顶配出方案、中档做质疑（可选） | 每个需求点有设计对应；关键取舍写明「为何不选备选」；接口/数据模型可被③直接编码；人工评审通过 |
| **③ 代码开发** | 开发 Agent：**Codex** 主 + **OpenCode** 并行（`%APPDATA%\npm\codex.ps1`、`opencode.ps1`） | 按 `DESIGN.md` 分任务编码、重构、补测试桩、本地构建、小步提交；方案歧义回写②不自行拍板 | 入：`DESIGN.md`、任务拆解、代码库<br>出：可执行代码 + 单测 + PR/`CHANGELOG` + 构建产物，交④⑤ | 本机 `dumate/qwen38-flash`(0.8/2.7)、`zcode/GLM-5.3-Flash`、`opencode-zen-free/hy4-flash-free`、`trae-cn/deepseek-v4.1-flash`；国际 `claude-sonnet-5-5`($2/$10)、`gpt-6.2-sol`($2/$10)、`gemini-3.8-flash`($0.75/$3.75) | 高频、重工具调用，要速度与稳定性；`$2/$10` 档（或国内 flash 档）是质量/成本甜点；OpenCode 走 zen-free 免费档做并行简单任务 | 按「每完成任务成本」算而非每请求：便宜但返工更贵；用 prompt 缓存、批处理降本；简单补全下沉廉价档 | 构建通过；单测覆盖新增逻辑；无 lint/type 错误；代码与 DESIGN 一致；PR 可独立评审 |
| **④ 自测** | 质量 Agent：**Hermes**（`%LOCALAPPDATA%\hermes\bin\hermes.exe`），独立实例 | 独立代码评审（正确性/边界/安全/规范）、补单测、跑静态检查与既有测试；**只报告不修改** | 入：③代码/PR、`DESIGN.md`、验收清单<br>出：`QA_REPORT.md`（缺陷清单+等级+复现步骤）+ 补充测试，缺陷回流③ | 审查与③**不同模型**：`zcode/GLM-5.3` 或 `dumate/qwen38-flash`；机械检查 `workbuddy/hy4flash-free`、`dumate/glm-53-flash`；国际 `claude-sonnet-5-5`($2/$10) 审查 + `gpt-6-luna`/`claude-haiku-5-5`($0.10/$0.50) 机械检查 | 同源模型常漏掉自己犯的错，必须换模型/换实例；审查需中档推理，机械检查用免费档 | 省钱集中在机械检查层；审查档不必顶配；缺陷按 P0–P3 分级决定修复优先级 | 缺陷可定位文件/行、可复现；P0/P1 清零或豁免；单测/静态检查达标；报告留档 |
| **⑤ 点击等功能性测试** | 功能测试 Agent：**DeepSeek Harness**（`D:\DevTools\Dsh`）+ Playwright MCP + `web-gui-tester`；report-only | 按 P0–P3 对真实页面点击/输入/导航，DOM+截图双验证，收集 console，输出带证据的缺陷报告；遇阻记录并跳过，不改代码 | 入：目标 URL、测试计划(P0–P3)、证据目录、工具白名单<br>出：`FUNC_TEST_REPORT.md`（逐点 PASS/FAIL/BLOCKED + 证据绝对路径）+ 复现步骤，缺陷回流③ | 快照型 `dumate/qwen38-flash`、`autoclaw/zai_glm-5.3-flash`(0.5)、`zcode/GLM-5.3-Flash`；坐标型多模态 `dumate/qwen2.5-vl-32b-instruct`、`dumate/ernie-4.5-turbo-vl-32k`；国际 `gemini-3.8-flash`($0.75/$3.75)，截图型 `gemini-4-carbon`($4/$20) | Playwright MCP 用可访问性快照（文本 ref），文本模型即可可靠点击；只有「看图点坐标」才需多模态；该阶段高频循环，用便宜档 | 确定性 P0 用脚本（零模型成本），昂贵探索留给 P1–P3；视觉断言注意同环境基线 | 每个测点有「已查看」截图；DOM 断言与视觉一致；缺陷含 before/after + console 路径；P0 阻塞清零；测试与修复分离 |
| **（贯穿·可选）编排协调** | 人 + 脚本/CI；早期不单独设 Agent | 维护阶段流转、交接物校验、失败回流、状态汇总与门禁判定 | 入：各阶段交接物<br>出：流转指令、状态表、门禁判定 | `workbuddy/hy4flash-free`、`GLM-4.7-Flash`（免费）；国际 `gpt-6-luna`/`claude-haiku-5-5`($0.10/$0.50) | 编排以确定性逻辑为主，LLM 只做路由/摘要，廉价档足够 | 优先用代码/规则引擎，别为编排付 LLM 钱 | 交接物齐全才放行；失败能回流；状态可追溯 |

## 2. 阶段协作顺序

```
人工确认需求
   │
   ▼
[① pi 需求分析] ── REQ.md（验收清单）──▶ 人工冻结基线
   │
   ▼
[② Claude Code 架构] ── DESIGN.md ──▶ 人工评审通过（顶配把关）
   │
   ▼
[③ Codex 主 + OpenCode 并行] ── 代码 + 单测 + PR ──┬──▶ [④ Hermes 质量] ── QA_REPORT ──┐
   ▲                                                 └──▶ [⑤ DSH 功能测试] ── FUNC_TEST_REPORT ─┤
   │                                                                                       │
   └──────────────────── 缺陷回流（P0/P1 必修，修复后跑对应回归）◀──────────────────────────┘
   │
   ▼
交付（③ 产出 + ④⑤ 报告归档）
```

- **正向交接**：每阶段交接物是下一阶段的唯一输入，禁止口头传递。
- **门禁**：① 基线冻结、② 人工评审、④/⑤ 缺陷分级清零，三道人工把关。
- **回流**：④⑤ 只报告不修复；缺陷回③，修复后再跑对应回归。
- **隔离**：③ 与 ④⑤ 用不同模型、不同 Agent 实例，避免同源盲点。

## 3. 最小落地组合与扩展路径

| Agent | 覆盖阶段 | 配对模型（本机优先 / 国际可选） | 为什么必须单独设 |
|---|---|---|---|
| **A1 交付 Agent = Codex** | ①②③（pi/Claude Code 按需接入） | 本机 `dumate/qwen38-flash`、`zcode/GLM-5.3`（方案节点升 `dumate/deepseek-v4-pro`）；国际 `claude-sonnet-5-5`/`gpt-6.2-sol`（方案节点升 `gemini-4-carbon`） | 前三阶段上下文强连续，交给一个 Agent 减少交接损耗；同一主力模型复用 prompt 缓存降本 |
| **A2 质量 Agent = Hermes** | ④ 自测/代码评审 | 审查 `zcode/GLM-5.3`/`dumate/qwen38-flash`（与 A1 不同）+ `workbuddy/hy4flash-free` 机械检查；国际 `claude-sonnet-5-5` + `gpt-6-luna` | 必须与 A1 不同模型，否则同源盲点、质量门禁失效 |
| **A3 功能测试 Agent = DSH** | ⑤ 点击等功能性测试 | 快照型 `dumate/qwen38-flash`/`autoclaw/zai_glm-5.3-flash`；国际 `gemini-3.8-flash` | 浏览器工具白名单、黑盒纪律、证据规范与编码 Agent 完全不同，不能合并 |

- **编排**：早期由人 + 简单脚本（CI/任务板）承担，不单独设 Orchestrator Agent。
- **不是 2 个或 1 个的理由**：A2 并入 A1 → 自己审自己；A3 并入 A1/A2 → 工具白名单与「测试/修复分离」被破坏。3 个是覆盖全流程并保留必要隔离的下限。
- **扩展路径**：团队/预算上来后，把 A1 拆成需求分析（pi）+ 架构（Claude Code）+ 开发（Codex/OpenCode）三个独立角色，②固定顶配把关，并增设专职 Orchestrator 管回流。
