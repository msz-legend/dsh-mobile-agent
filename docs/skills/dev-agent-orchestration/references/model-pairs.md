# Model pairs — 本机实测清单与国内外高性价比候选

> 采集时间 2026-12-10（Asia/Shanghai）。`[实测]` = 本机文件或命令确认；`[刊例价]` = 官网/配置标注价格，未做同任务 A/B 实测；`[假设]` = 推断，使用前核实。
> 配置文件只记录路径用于核对，**本文件不含任何 API key / token**。

## 1. 本机 Agent CLI（实测）

| Agent | 实测路径 / 状态 | 在本流水线中的角色 |
|---|---|---|
| pi | `D:\pi-agent\pi.ps1` | ① 需求理解（必要时） |
| Claude Code | `C:\Users\Administrator\AppData\Roaming\npm\claude.ps1` | ② 技术方案 |
| Codex | `C:\Users\Administrator\AppData\Roaming\npm\codex.ps1` | ③ 代码开发主力；最小组合的 A1 |
| OpenCode | `C:\Users\Administrator\AppData\Roaming\npm\opencode.ps1` | ③ 并行/低成本替代 |
| Hermes | `C:\Users\Administrator\AppData\Local\hermes\bin\hermes.exe` | ④ 自测/评审；最小组合的 A2 |
| DeepSeek Harness (DSH) | 本会话宿主 `D:\DevTools\Dsh`；`dsh` 不在 PATH | ⑤ 点击等功能性测试；最小组合的 A3 |
| Node.js / bun | `D:\node_js\node.exe`；`C:\Users\Administrator\AppData\Roaming\npm\bun.ps1` | Playwright / 脚本运行时 |
| Magpie | 网关（`127.0.0.1:3425`），**不是 Agent** | 统一模型路由与额度 |

## 2. Magpie 配置位置（实测，仅路径）

- 配置根：`C:\Users\Administrator\.config\magpie\`
- 模型清单：`providers.json`；插件 provider：`plugin-providers.json`；路由偏好：`settings.json`；网关：`gateway.json`
- 已登录 provider（plugin-providers.json）：`dumate`(oauth)、`autoclaw`/`autoclaw-cn`(oauth)、`zcode`(oauth, fellBack)
- `settings.json`：`currency=cny`、`imageGen=workbuddy/hunyuan-image-alpha`、`searcher=deepseek`、`lightweight=true`、`chinaMirror=true`；`pickedModels.zcode = [group/never-stuck, group/opencode]`

## 3. 已配置 provider / model（实测存在）

### 3.1 zcode — GLM Coding Plan 额度

- 端点 `https://api.z.ai/api/anthropic/v1`，`@ai-sdk/anthropic`；`options.free_first = true`（默认先走免费额度）。
- 模型：`GLM-5.3`、`GLM-5.3-Flash`、`GLM-5.2`、`GLM-5-Turbo`。
- `plugin-providers.json` 另有 `glm-5.4-*` 等条目（状态 `off:true`），使用前确认是否已开启。
- 适配：② 方案（`GLM-5.3`）、③ 开发（`GLM-5.3-Flash`）、④ 与③做异模型的审查档。

### 3.2 autoclaw / autoclaw-cn — AutoGLM

- 端点 `autoglm-api.autoglm.ai` / `autoglm-api.zhipuai.cn`；均支持 reasoning + image。
- 模型与标注价（单位见配置）：`zai_auto`(0.4)、`zai_auto-fast`(0.7/1)、`zai_glm-5.3-flash`(0.5)、`zai_glm-5.3-flashx-legal`(1.4)、`zai_glm-5.4`(2.25)、`zaicoding_glm-5.3`(2.25)。
- 适配：⑤ 点击测试快照型（`zai_glm-5.3-flash`）；① 需求结构化。

### 3.3 dumate — 百度网关

- 端点 `dumate-svc.baidu.com/gateway/apis/v1`。
- 文本/主力：`deepseek-v4-flash-0731`、`deepseek-v4-pro`、`deepseek-v41-flash`、`qwen38-flash`、`qwen3.8-max`、`glm-53`、`glm-53-flash`、`kimi-k3`、`kimi-k31`、`doubao-seed-2-0-pro`、`ernie-4.5-turbo-vl-32k`、`qwen2.5-vl-32b-instruct`、`qwen3.5-27b/35b-a3b/397b-a17b`；`model-text`、`dm-auto-model/{text.L0,L1,L2,mm.L0,L1,L2}` 为自动档。
- 适配：① `qwen38-flash`；② `deepseek-v4-pro`/`qwen3.8-max`；③ `qwen38-flash`/`glm-53-flash`；⑤ 坐标型 `qwen2.5-vl-32b-instruct`、`ernie-4.5-turbo-vl-32k`。

### 3.4 workbuddy / trae-cn / opencode-zen-free

- `workbuddy`：`hy4flash-free`、`glm-5.3-flash` — 免费/极廉，机械检查与编排。
- `trae-cn`：`glm-5.3-flash`、`deepseek-v4.1-flash` — ③ 开发的国内备选。
- `opencode-zen-free`：`hy4-flash-free`、`deepseek-v4.1-flash-free` — OpenCode 并行任务。
- group 路由（实测）：`never-stuck`（autoclaw → autoclaw-cn → baidu → opencode → trea → workbuddy，order 路由，firstToken=120, patience=240）、`workbuddy`、`trea`、`opencode`、`baidu`、`auto-zai-glm-5-3-flash`。

## 4. 国际高性价比短名单（`[刊例价]`，本机未启用）

> 单位 USD / 1M tokens（输入/输出）。价格来自 2026-12-10 检索，落地前核对官网；OpenAI >272K 输入翻倍、Claude 4.7+ tokenizer 多约 30% token、Grok 美国区 +10% 等加价以账单为准。

| 档位 | 模型 | 价格 | 用途 |
|---|---|---|---|
| 顶配推理 | `gpt-6.2-astra` / `claude-fable-5-2` | 8 / 40 | 最难项目、跨服务排障（预算足才用） |
| 高档全能 | `claude-opus-5-5` / `gemini-4-carbon` | 4 / 20 | ② 技术方案顶配；截图型多模态也用 `gemini-4-carbon` |
| 编码主力 | `claude-sonnet-5-5` / `gpt-6.2-sol` | 2 / 10 | ③ 开发甜点档、④ 审查档 |
| 编码主力 | `grok-4.7` | 2 / 6 | 旗舰档输出最便宜 |
| 性价比 | `gemini-3.8-flash` | 0.75 / 3.75（引导价） | ⑤ 快照型点击测试；③ 追性价比 |
| 廉价 worker | `gpt-6-luna` / `claude-haiku-5-5` / `gemini-3.1-flash-lite` | 0.10/0.50、0.10/0.50、0.25/1.50 | ① 需求抽取、编排、机械检查 |

**已知冲突**：检索到的 Anthropic  lineup 为 `claude-fable-5-2`/`claude-opus-5-5`/`claude-sonnet-5-5`/`claude-haiku-5-5`；claude-api 技能内置缓存（2026-09-25）仍列 `claude-haiku-4-5`($1/$5)。以检索日官网为准。

## 5. 国内高性价比短名单（`[刊例价]`）

> 单位 元 / 1M tokens（输入/输出）；峰谷与限时活动另注。

| 档位 | 模型 | 价格 | 用途 |
|---|---|---|---|
| 顶配推理 | `deepseek-v4-pro` | 闲 4.5/13.5，峰 9/27 | ② 技术方案 |
| 顶配推理 | `GLM-5.4` / `GLM-5.3` | 8 / 28 | ② 方案、④ 异模型审查 |
| 顶配推理 | `MiniMax-M4` / `kimi-k3.1-pro` / `qwen4-max` | 5/20、13/68、10/30 | 复杂方案/多模态旗舰（新发布需自测） |
| 编码主力 | `qwen3.8-flash` | 0.8 / 2.7 | ①③⑤ 通用主力（本机 `dumate/qwen38-flash`） |
| 编码主力 | `MiniMax-M3.1-Flash` | 1 / 4 | ③⑤ Agentic/多模态 |
| 编码主力 | `GLM-5.3-Flash` | 限时 0.4/1.4（标准 0.8/2.8） | ③⑤ 多模态 |
| 编码主力 | `deepseek-flash` | 闲 1/4，峰 2/8 | ③ 高频编码 |
| 廉价 worker | `GLM-4.7-Flash` / `hy4-flash` / `qwen3.7-flash` | 免费 / 0.5/2 / 0.2/0.8 | 编排、机械检查 |

## 6. 假设清单（不确定项，按实际修正）

| 编号 | 假设 | 若不符会怎样 |
|---|---|---|
| A1 | 目标产品是 Web 前端 + 后端业务系统，有可访问 URL，可启停服务、造数据、用测试账号 | 原生移动/桌面应用需换 Appium / OSWorld / 专用 GUI Agent；本 skill 走 DSH 手机分支 |
| A2 | 团队 1–5 人，低成本起步；本机六个 Agent 的登录态有效，但**跨 Agent 自动调度尚未实测** | 大团队可每阶段独立 Agent + 专职评审；当前默认人/脚本手工交接 |
| A3 | 点击测试以 Web GUI（Playwright + 浏览器自动化）为主 | 与 A1 联动切换工具链 |
| A4 | 「Agent」指可配置模型 + 工具权限的编码 Agent 及其子 Agent，而非固定助手 | 若平台不能换模型，配对退化为「选平台」 |
| A5 | 功能测试遵循黑盒 GUI 方法；DOM+截图双验证、测试与修复分离 | 若允许白盒注入，工具白名单需重新评估 |
| A6 | 价格为刊例价，含峰谷/限时活动，来源时间点有差异 | 下单前核对账单 |
| A7 | ①②③ 默认同一主力模型保上下文连续，④⑤ 用独立模型/实例避免同源盲点 | 高阶团队可全阶段拆分 |

> 角色/质量评价是基于官方定位的分析判断；跨厂商质量对比与模型效果均为 `[假设]`，非实测基准。正式采用前用自己的 workload 做小样本回归。
