# 技术方案：手机技能自动沉淀到 SQLite

- 状态：已获用户批准实施（2026-12-17）
- 范围：把「AI 使用手机工具完成一次任务」自动沉淀为本地 SQLite 中的 Skill 记录；不改变手机工具审批门，不把新表接入 `skill_run`，不迁移或双写现有 JSON，不改 App。
- 设计基线：仓库现有 `session/event`、`controlPlane.execute`、`ctx.llm` 与本机 `app-memory` 目录。实施前未创建数据库，本文件先于生产代码落盘。

## 1. 触发与边界

**触发点**：根会话（非 subagent）的一次 `turn/end`，且 `event.data.reason.kind === 'completed'`。用户在提问时确认，“绘画/会话完成”按**任务正常完成的一轮**处理；手机端“任务完成”通知本身不作为另一套入口。

流程边界：

1. **采集**：手机操作真正下发到设备控制面时，按服务端 `sessionId` 记录脱敏轨迹。覆盖 `phone_control`、原子手机工具（`phone_tap`/`phone_input` 等）、`run_plan`、`phone_flow`、`skill_run`。只读观察（`get_ui_tree`、`screenshot`、`observe`、`get_state`、`wait_ui`）只作为场景证据，不单独触发沉淀。
2. **入队**：轮次正常完成后，如果本会话自上一轮结束后至少有一次**成功执行的实际操作**，把轨迹写成一条 `skill_learning_jobs`。纯只读查询、被审批拒绝/未下发、异常/中止的轮次不入队。异常、中止和只读轮次丢弃本会话暂存轨迹。
3. **AI 判定**：后台 worker 取任务，将新场景轨迹与 SQL 中**全部当前 Skill 及待验证版本**完整交给 LLM；不按关键词/包名/相似度阈值预筛，不硬编码去重。LLM 输出 `skip_duplicate`、`update_existing` 或 `create_new`。
4. **落库**：`skip_duplicate` 不写 Skill；`update_existing` 追加修订；`create_new` 新建逻辑 Skill。决策和写入在同一 SQLite 事务内完成。
5. **不阻塞任务**：监听器只入队并唤醒后台 worker；LLM、人工审核和数据库的耗时/失败不进入手机工具返回值链。

同一任务的唯一键是服务端 `(sessionId, turn)` 的哈希；轮次事件重复投递不会产生第二条学习任务。

## 2. 数据来源、脱敏与存储位置

数据来自各手机入口传给控制面的 **instruction（action、计划 steps、审批类别等）和该次执行的结果状态**，不读取会话全文、聊天记录、截图或设备原始 UI 树。

入库前统一白名单投影并限长：

- 仅保留动作名、安全的计划/参数结构、结果状态和错误码；丢弃图片、UI 树、OCR、附件、token、设备凭据。
- `input_text.text`、`message`、`number`、标题等自由文本/目标号码统一写成 `[REDACTED]`；其他字段按键名屏蔽 password/token/cookie/credential/otp 等凭证字段。这是隐私脱敏，不参与重复判定。
- 每次指令最多保留 64 个步骤，单个字符串/数组有上限；入库任务带轨迹摘要。任务成功后或进入死信后清空轨迹正文，只保留结果摘要/错误和必要审计字段。

**SQLite 位置**：`<profile>/dsh-mobile-bridge/app-memory/skill-learning.sqlite`。`<profile>` 为 `DSH_PROFILE_DIR`，未设置时为 `~/.dsh`；测试可注入临时文件，绝不使用线上库。数据库使用 Node 22+ 内置 `node:sqlite`，无需新依赖。现有 `skills.json`/`recipes.json` 保持原样，不双写；仅当首次创建此 SQLite 时，只读导入现有 `skills.json` 中 `status=verified` 的技能作为去重基线，并记录一次性导入标记。

## 3. SQL 表结构

```sql
CREATE TABLE skills (
  id TEXT PRIMARY KEY,
  active_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE skill_revisions (
  skill_id TEXT NOT NULL REFERENCES skills(id),
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('candidate','verified','pending_verification','uncertain','failed')),
  content_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  source_job_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (skill_id, version)
);
CREATE TABLE skill_learning_jobs (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  turn TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','running','retry','succeeded','dead_letter')),
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  trace_json TEXT,
  trace_digest TEXT NOT NULL,
  decision TEXT,
  decision_json TEXT,
  target_skill_id TEXT,
  revision_version INTEGER,
  error_code TEXT,
  error_message TEXT,
  next_attempt_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE skill_learning_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

- `skills.active_version` 指向当前生效修订；`skill_revisions` 保存每个版本的完整 JSON、产生原因和来源任务，不覆盖历史。
- 新 Skill：`version=1,status='candidate'`，`active_version=1`。LLM 不决定服务器主键；主键由 PC 生成。
- 更新非 `verified` 的现有 Skill：追加下一个版本，状态 `candidate`，立即成为 `active_version`。
- 更新 `verified` 的现有 Skill：仍追加完整修订，状态 `pending_verification`，**不改变 `active_version`**，已验证版本继续生效。本轮不自动晋升待验证修订。
- 所有决策在 `BEGIN IMMEDIATE` 事务中执行；写入前重新计算并核对 LLM 所见的目录哈希，目录在模型调用期间变化则放弃本次落库并按可重试错误处理。

## 4. 新 Skill 的数据契约与 LLM 输入/输出

新沉淀记录为版本化 JSON（存 `content_json`），面向“场景 + 可复用操作知识”，本轮不承诺可确定性重放：

```json
{
  "schemaVersion": 1,
  "title": "简短、稳定的技能名",
  "description": "这个技能解决什么问题、适用于什么场景",
  "package": "可确定的 Android 包名或 null",
  "scene": {"summary": "进入与当前场景的可见特征", "signals": ["场景信号"]},
  "procedure": [{"action": "动作名", "target": "目标/选择器/坐标等非敏感参数", "purpose": "此步目的"}],
  "caveats": ["可选注意事项"]
}
```

`title` 1–120 字符，`description` 4–2000 字符，`signals` 最多 12 条、每条最多 300 字符，`procedure` 1–64 条、每条 `action` 1–80 字符，总 JSON 上限 32 KiB。校验只检查结构、长度、敏感信息和引用是否存在，不判断“是否重复/该更新还是新建”。现有导入记录保留其原 Skill JSON；展示给 LLM 时原样放入 `existingSkills`。

**给 LLM 的输入**（一条受控 prompt）：

- 明确的角色、三个决策定义、禁止创造未观察到的操作事实、必须只输出一个 JSON 对象。
- `newScenario`：本次脱敏轨迹（来源任务、实际执行的动作和参数模板、状态、错误码、场景证据）。
- `existingSkills`：SQL 中每个逻辑 Skill、当前生效版本和全部待验证版本、状态、原因和完整内容。
- `catalogHash`：上述目录的哈希，用于提交时 compare-and-commit。

**期望输出**：

```json
{
  "decision": "skip_duplicate | update_existing | create_new",
  "skillId": "update_existing 时为已有 ID；其余为 null",
  "reason": "给本地审计的简短理由",
  "skill": null,
  "confidence": 0.0
}
```

- `skip_duplicate`：同一场景/目标且现有记录已覆盖，或只带来无可复用增量的变化；`skill=null`，不更新任何表。
- `update_existing`：与已有 Skill 相关但有新的可复用信息（新增步骤/分支/注意事项/纠正），应合并；必须提供已有 `skillId` 和完整的新修订 `skill`。
- `create_new`：没有已存在 Skill 覆盖该场景/目标；`skillId=null`，提供完整新 Skill。
- `reason` 非空；`confidence` 为 0–1 的数，仅辅助诊断，不参与自动写入裁决。决策完全由 LLM 作出；代码只校验 JSON 形状、目标是否存在和目录是否过期，绝不把无效输出“修正”为某个决策。

LLM 通过宿主已挂载的 `ctx.llm` 调用，模型选择优先 `agentDefaultModel.currentSelection()`；若不可用或没有模型，按失败处理，不硬编码外部网关。

## 5. 失败、重试与并发

- SQLite：`journal_mode=WAL`、`busy_timeout`、外键开启；所有版本写入与任务状态变更同事务，失败整体回滚。
- 后台任务持久化，插件重启后继续扫描 `pending`/到期的 `retry`；`running` 用租约，崩溃后可重新认领。
- LLM 无响应、解析失败、形状非法、引用不存在、目录已变化、数据库短暂锁冲突等：任务回到 `retry`，指数退避（基础 2 秒、上限 60 秒、最多 3 次尝试）。耗尽后进入 `dead_letter`，清空轨迹正文，保留错误码/摘要。无效输出不会被写入 Skill。
- 可配置 LLM 调用超时（默认 30 秒）；停止插件时 abort 进行中的调用、停止计时器并关闭 SQLite。已入队任务保存在磁盘，重启可恢复。
- 单个进程内 worker 串行处理；跨进程用租约防止重复执行，并用目录哈希防止基于过期目录提交。
- 监听器/捕获器内部异常全部隔离并记日志，不改变原手机工具返回；数据库初始化失败时只禁用自动学习并降级，不让插件加载失败或阻断已有手机能力。

## 6. 预计改动文件

| 文件 | 改动 |
| --- | --- |
| `docs/SKILL-SQL-LEARNING.md`（本文件） | 先落盘的实施技术方案、契约、风险和验收。 |
| `lib/skill-learning-schema.js`（新） | 新 Skill 记录、LLM 决策的结构校验、轨迹脱敏与规范化；不包含去重规则。 |
| `lib/skill-learning-store.js`（新） | SQLite 建表、首次只读导入 verified JSON Skill、任务入队/认领/重试/终态、事务应用决策、目录读取与哈希。 |
| `lib/phone-activity-tracker.js`（新） | 按会话暂存实际执行轨迹、识别成功操作、`turn/end` 触发提取、清理非完成/纯只读轮次。 |
| `lib/skill-learning-worker.js`（新） | 后台轮询/唤醒、租约、LLM 判定调用、解析、compare-and-commit、重试/死信、生命周期。 |
| `index.js` | 接入 tracker 到 `planRunner`、`flowRunner`、`phone_control` 实际执行点；监听全局 `session/event` 的 `turn/end`；创建 worker/store、注入模型与销毁清理。 |
| `test/skill-learning-schema.test.mjs`、`test/skill-learning-store.test.mjs`、`test/skill-learning-worker.test.mjs`、`test/phone-activity-tracker.test.mjs`、`test/skill-learning-integration.test.mjs`（新） | 先失败的 TDD 用例：脱敏/契约、临时真实 SQLite 的架构/去重任务唯一性/版本语义/事务回滚/首次导入、假 LLM 的三决策/非法输出/重试耗尽、触发器边界、入口接线；不使用真机或真实线上数据库。 |
| `package.json` | 将新增 JS 文件加入 `check` 语法检查列表（若其脚本可维护地显式列文件）。 |

不改：`lib/skill-store.js`、`lib/skill-runner.js`、现有 JSON 文件内容、Android 源码、路由公网面、审批策略。

## 7. 风险与回滚

| 风险 | 缓解 |
| --- | --- |
| LLM 错判重复/更新 | 只有 LLM 决定；给全部记录和充分上下文；记录决策理由、来源任务与完整修订；已验证版本绝不自动覆盖；本轮新表不被重放消费，错误知识不会自动执行。 |
| 隐私进入轨迹/数据库 | 采集处白名单投影、自由文本/号码一律遮盖、丢弃原始结果载荷；终态清空轨迹；库文件位于本机 profile。 |
| LLM 慢/挂导致任务堆积或影响手机 | 任务完全异步，超时/退避/死信；功能可整体禁用而不影响原插件。 |
| 重复事件/并发/重启导致重复写 | `(sessionId, turn)` 唯一键、租约、事务、目录哈希；LLM 调用在事务外，不长期占写锁。 |
| 首次导入与旧数据冲突 | 仅新建库时导入一次；只读 `skills.json`，SQL 写失败不影响 JSON；导入标记防重复。 |
| SQLite 兼容性 | 项目 Node 要求 ≥22；若运行时没有可用的 `node:sqlite`，捕获后禁用学习子系统并记录明确日志。 |

**回滚**：代码层面撤回本次提交即可恢复原行为，现有手机工具、审批和 JSON Skill 没有格式变化。数据库是新增独立文件；停用/回滚后可直接保留备份或删除 `skill-learning.sqlite`（连同 `-wal`/`-shm`）使学习记录恢复到空库；不会动原 `skills.json`/`recipes.json`。建议变更前由操作者备份整个 `app-memory` 目录。若仅临时停用，停插件或回退版本后数据库不再被新逻辑写入。

## 8. 验收与测试

1. 每个根会话正常完成且存在成功实际操作时，自动生成唯一学习任务并进入后台判定；不要求模型手动调用工具。纯只读、拒绝、异常/中止不触发。
2. 三种 LLM 决策分别正确：skip 无 Skill 写入；update 追加修订（verified 仅新增 pending 且 active 不变）；create 新建 candidate。
3. 相同 `(sessionId, turn)` 重复事件不重复入队；非重复轮次可新建/更新；无硬编码去重分支。
4. 非法 JSON/结构/目标、LLM 异常按策略重试，耗尽进死信并清轨迹；原手机任务结果不受影响。
5. 首次建库导入 verified JSON 基线且不双写；重启可恢复队列；事务失败不留下半条 Skill/修订或错误的任务成功状态。
6. `node --test test/*.test.mjs` 全量回归通过；不以真实 LLM 或真实设备作为单元测试依赖。
