# Evaluation 四方向的开源工具链接入（OSS layer）

> 所属：`docs/eval/`（入库文档）
> 相关代码：`scripts/eval/oss/`、`scripts/eval/directions/`、`scripts/run-eval.mjs`
> 报告产物：`artifacts/eval/report.json`（`directions[i].oss` 与顶层 `oss` 摘要）
> **最新实测（2026-12-31 第三轮）以 [RUN-REPORT-2026-12-31.md](./RUN-REPORT-2026-12-31.md) 为准**；本文第 2 节数字已对齐该轮 `--strict-oss` 报告，吞吐/耗时类仍会随 bench 抖动。

## 1. 两层结构

| 层 | 运行者 | 是否门禁 | 内容 |
|---|---|---|---|
| contract（契约层） | `npm run eval`（任何机器/CI） | 是 | 确定性 18 条 + 安全 10 条 + 四方向 hook 的 `ok` |
| oss（开源接入层） | `npm run eval:oss`（本机）或 `node scripts/run-eval.mjs --oss` | 默认**非门禁**；只有 `--strict-oss` 才是门禁 | 调真实开源工具并记录证据 |

- 无工具链时，四个 `oss` 结果都是 `available:false` + `skipped`，**不影响** contract 层 `ok`，CI（ubuntu、无 `.toolchain`）照常绿。
- `--oss`：附带运行 OSS 层，写入 `report.oss` 摘要，不改变 gate 结果。
- `--strict-oss`（= `npm run eval:oss`）：要求四方向 `available && ok` 才算 PASS。
- 工具链位置可用环境变量覆盖：`EVAL_TOOLCHAIN_ROOT`（默认 `.toolchain/`）与 `EVAL_PYTHON`（默认 `.venv-eval/Scripts/python.exe`）。

## 2. 四个方向的工具链、版本与实测（本机：Windows，i7-1165G7 4 线程，CPU-only）

### 2.1 方向二「模型加速与模型压缩」— llama.cpp

- 工具：llama.cpp 预编译版 **b13815**（win-cpu-x64），`llama-quantize.exe` + `llama-bench.exe` + `llama-perplexity.exe`。
- 过程：`llama-quantize stories15M.gguf stories15M-q4_0.gguf Q4_0` → `llama-bench -p 64 -n 32 -r3` **连跑 3 轮取中位数** → `llama-perplexity` 质量对照 → 生产尺寸参照（Ollama qwen3:1.7b 的 GGUF blob 直读，同参数 bench）。
- 实测（2026-12-31 `--strict-oss` 轮；同日 `--oss` 轮 tg 中位 3.55×）：
  - 体积：F32 **93.8 MB** → Q4_0 **18.2 MB**，**5.16×**（跨轮逐位一致，确定性结论）；
  - prompt 处理 pp64：6491 → 12718 t/s；
  - 生成 tg32：316 → 1190 t/s（**中位加速 3.77×**；历史轮间 3.55–3.77×，只报量级）；
  - 困惑度：**42.91 → 46.28（ratio 1.08）**，跨轮逐位一致；
  - 生产参照：qwen3:1.7b blob **1296.3 MB**，pp64 ≈ 80 t/s、**tg32 ≈ 13–15 t/s**（纯 CPU 端侧量级）。
- 加速主结论基于玩具模型 stories15M（24,407,712 参数）+ 困惑度对照；生产尺寸仅参照吞吐，**不外推**。

### 2.2 方向三「本体」— LinkML → SHACL → pySHACL + rdflib

- 模型：`scripts/eval/oss/schema/personal-agent.yaml`（LinkML，类 `EventEnvelope/Rule/Skill/RunRecord` + 4 枚举）。
- 形状：`gen-shacl --closed` 生成 `personal-agent.shacl.ttl`（入库，4346 B / **165** 三元组，闭世界）。
- 校验：`ontology_check.py` 用仓库真实模块（`normalizeDeviceEvent` / `validateRule` / `validateSkill`）归一化夹具为实例，pySHACL（`inference="rdfs"`）校验。
- 实测（2026-12-31）：`conforms:true`；**四类具名负对照全部被拒且由预期组件捕获**——missingRequired→MinCount、badEnum→In、badDatatype→Datatype、extraPropertyClosedWorld→Closed（`negativesSkipped:[]`）；**18 个实例**（EventEnvelope 8 / Rule 8 / Skill 1 / RunRecord 1），shadow 规则 8；实例图 97 三元组 / shapes 165 三元组。
- 版本：pyshacl **0.40.2**、rdflib **7.6.0**、linkml **1.12.2**、Python **3.14.7**。
- 边界：这是「数据契约」验证（必填/类型/枚举/闭世界），**不是** OWL 推理机（没有 Hermit/ELK）。

### 2.3 方向四「后训练」— TRL SFTTrainer + DPOTrainer

- 栈：torch **2.16.0+cpu**、trl **1.21.0**、transformers **5.27.1**、datasets **5.2.0**、accelerate **1.16.0**。
- 数据：契约层生成的 `artifacts/eval/post-training-sample.jsonl`（脱敏 SFT/DPO 派生样本），取前 2 条 SFT + 2 条 DPO。
- 模型：`.toolchain/models/tiny-llama`（4M 参数 random Llama，CPU）。
- 实测（2026-12-31）：SFT 2 样本 **4 steps**、loss 10.3783；DPO 2 样本 **3 steps**、loss 0.6927；elapsed≈2.7–3.3s。
- **margin 前后对照**（teacher-forcing 下 chosen−rejected 平均 logprob 差）：before −0.0084 → afterSft −0.0075 → afterDpo **−0.0067**（delta +0.0017）。
- 边界：随机 tiny 权重、4+3 步、4 样本——margin 方向为正但**仍是负数**，只证明度量管道接通与方向监控有效，**不证明训练收益**；loss 无收敛含义，不是生产模型训练结论。

### 2.4 方向五「RSI」— DSPy GEPA 指令优化（Ollama qwen3:1.7b）

- 闭环：基线 prompt 在 train/val 打分 → GEPA（`auto="light"`）反思失败并改指令 → **test 仅在优化全部结束后打分一次**（`rsi.mjs:28`：train 前 50% / test 后 25% / val 中间；test 不再兼任验证集，消除选择偏差）。
- 语料：`test/fixtures/personal-agent-eval.json` 的 **8 条**通知样例：**train 4 / val 2 / test 2**；`allowedTools=phone_get_state`，expected=期望首工具或 `none`。
- 实测（2026-12-31 冷跑）：baseline train **0.5** / val **0** / test **1** → improved train **0.75** / val **0.5** / test **1**，`instructionChanged:true`；耗时 **1182–1240s**（无缓存冷跑；缓存开启时几秒即可复用，数字不可信）。
- **诚实结论**：test 基线即满分（该任务对 1.7B 偏简单），真实改善只发生在 train/val；样本量不足以谈显著性。
- 版本：dspy **3.5.1**、litellm **1.116.0**、Ollama `qwen3:1.7b`（`think=false`）。
- 安全：产出仅 **shadow** 候选（`shadowOnly:true`、`autoApplied:false`、humanConfirmationRequired:true），不写规则库、不改生产 prompt。
- 边界：test 只有 **2 条**，0.5→1.0 不具统计显著性；只证明「GEPA 能改指令并被留出集打分」这条链路通。

## 3. 复现

### 准备（仅本机、一次性）

1. Python 3.14 venv：`python -m venv .venv-eval`，`pip install dspy litellm trl transformers torch --index-url https://download.pytorch.org/whl/cpu`、`pip install linkml pyshacl rdflib datasets accelerate`。
2. `.toolchain/llama.cpp/`：llama.cpp release（本机 b13815 win-cpu-x64，用 `Start-BitsTransfer` 下载）。
3. `.toolchain/models/`：stories15M.gguf（F32）、tiny-llama/（tiny-random-LlamaForCausalLM）。HF 直连不通时用 hf-mirror.com。
4. 本地 Ollama 运行 qwen3:1.7b，`http://127.0.0.1:11434` 可达。
5. `.toolchain/` 与 `.venv-eval/` 已在 `.gitignore`，不入库。

### 运行

```powershell
cd D:\AI-Agent-Projects\dsh-mobile-bridge
node scripts/run-eval.mjs                 # contract 层，CI 用
node scripts/run-eval.mjs --oss           # 附带 OSS 证据（非门禁）
node scripts/run-eval.mjs --strict-oss    # = npm run eval:oss，四方向 OSS 必须全 ok
```

单独模块（调试用）：

```powershell
node -e "import('./scripts/eval/oss/acceleration.mjs').then(async m=>console.log(JSON.stringify(await m.run())))"
node -e "import('./scripts/eval/oss/ontology.mjs').then(async m=>console.log(JSON.stringify(await m.run())))"
.\.venv-eval\Scripts\python.exe scripts/eval/oss/python/rsi_dspy.py .toolchain\tmp\rsi_dspy.py.input.json
.\.venv-eval\Scripts\python.exe scripts/eval/oss/python/post_train_trl.py .toolchain\tmp\post_train_trl.py.input.json
```

## 4. 结果形状

`directions[i].oss`：

```json
{ "available": true, "ok": true, "tool": "llama.cpp", "version": "b13815",
  "evidence": { "sizeRatio": 5.16, "tgSpeedup": 3.77, "...": "..." } }
```

- `available:false` 时带 `skipped`（如 `toolchain-missing: ...`、`model-missing: ...`、`dataset-missing`）。
- 顶层 `report.oss` 是四方向的 5 字段摘要（direction/available/ok/tool/skipped）。

## 5. 已知坑（下次别踩）

1. PowerShell 传长 JSON 会被 argv 截断 → python 一律读 `.toolchain/tmp/<script>.input.json`（argv[1]）。
2. SHACL `sh:in` 只匹配 plain literal → 字符串用 `Literal(str(v))`，不要加 `datatype=XSD.string`。
3. DSPy：`Predict` 没有 `.instructions`，用 `p.signature.instructions`；GEPA metric 必须五参 `(gold, pred, trace, pred_name, pred_trace)`；`auto` 与 `max_metric_calls` 只能二选一。
4. DSPy 默认有 C 盘磁盘缓存（会复用上一次 GEPA 结果，几秒就结束且秒数不真实）→ `rsi_dspy.py` 已 `dspy.configure_cache(enable_disk_cache=False, enable_memory_cache=False)`。
5. llama-bench 输出行顺序不保证，不能按 index 切片 → 按 `model_filename` 归属。
6. Ollama 服务需在跑（`ollama serve` 不在时 RSI 调用会挂住无语）；qwen3 必须 `think=false`。
7. 控制台中文乱码只是 PowerShell 编码；`execTool` 已给子进程设 `PYTHONIOENCODING=utf-8`/`PYTHONUTF8=1`，落盘 UTF-8 正常。
8. Windows 上 `spawnSync` 会带出 python stderr 的进度条；只取 stdout 最后一行 JSON。

## 6. 诚实边界（写报告时要照抄）

- 全部为**流程接入与功能验证**，不是生产结论：故事模型 stories15M、random tiny Llama、qwen3:1.7b，样本 8 条。
- RSI 的 test 仅 2 条且基线满分（0.5→0.75 train、0→0.5 val 的改善无统计显著性）；只说明链路通、留出干净。
- 后训练是 4+3 step 冒烟 + margin 前后对照；margin +0.0017 是链路证据，不是效果证据。
- 本体只做 SHACL 闭世界校验（4 类负对照），没有 OWL 推理机。
- 加速数字来自 CPU 4 线程、3 轮 × `-r3` 取中位，轮间中位仍有 ~6% 摆动（3.55–3.77×）；体积比 5.16× 与困惑度比 1.08× 是确定性结论。
