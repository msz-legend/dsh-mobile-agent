# 新手机接入：瘦客户端「学会操作」可行性调研报告

> 版本：2026-11-28 | 性质：**仅调研与评估，未写代码、未改任何工程文件**。
> 需求原文（m08055）："现在如果新进入一部手机的话，我们怎么能够让我们的瘦客户端学会这部手机的操作方法的。终极的解决方式其实就是截图，然后识图，然后计算它的点击坐标，再触发点击，请你按照这个思想来探究一下可行性。可以参考网上的开源社区以及 GitHub 上面有没有已经成型的项目"
> 证据口径：GitHub 数据用 `gh api repos/<owner>/<repo>` 于 **2026-11-28** 实测；技术事实用 agent-reach（Exa）检索官方一手页（developer.android.com / developers.google.com / arXiv / 项目 README）；标注「未核实」者不作确定性结论。

---

## 0. 一句话结论

**纯视觉（截图→识图→算坐标→点击）在当前的 HONOR Android 10 / API 29 真机上不成立（该机 `takeScreenshot` 需 API 30+，端侧 VLM 需 Android 12+/GB 级模型），但「UI 树优先 + 视觉兜底 + 操作记忆沉淀」的混合路线不仅可行，而且与本项目现有架构几乎天然契合——学术论文 Coati（arXiv:2611.02644）正是同构方案，AndroidWorld 116 任务 3 次平均 86.5%。**

---

## 1. 需求本质拆解

"新手机接入后瘦客户端学会操作"可拆成三个不同的能力，不能混为一谈：

| 能力 | 含义 | 现有技术是否已覆盖 |
|---|---|---|
| **① 感知**（看清这台手机的界面） | 拿到可操作元素及其位置 | UI 树已覆盖（15 能力中 get_ui_tree）；纯视觉截图在 API29 受限 |
| **② 决策**（知道该点哪里） | 把用户意图映射到具体元素/坐标 | PC Agent + run_plan 已覆盖标准控件；自绘界面需视觉 |
| **③ 记忆**（下次不用重新学） | 按 App/页面沉淀操作配方 | **尚未实现**——这是"学会"的核心缺口，Coati 的 AppMemory 给出范式 |

用户的"截图→识图→算坐标→点击"是**②的终极形态**，但它替换不了③，也绕不开①的系统限制。因此正确的问题是"如何用混合感知把②③补齐"，而不是"是否全面改用纯视觉"。

---

## 2. 三条候选路线对比

| 维度 | A 纯视觉（用户设想） | B UI 树优先 + 视觉兜底（推荐） | C 端侧 VLM 全本地 |
|---|---|---|---|
| 感知来源 | 只靠截图 + VLM bbox | UI 树有语义节点用树；自绘/Canvas/无语义 WebView 才用截图 | 端侧跑多模态模型 |
| 当前 API29 真机可行性 | ❌ `takeScreenshot` API30+；MediaProjection 需授权弹窗+FGS，非静默 | ✅ UI 树链路已真机 PASS；截图仅作可选兜底 | ❌ AI Edge Gallery 要求 Android 12/API 31+；GB 级模型 |
| 定位精度 | SeeClick 9.6B ScreenSpot 平均 ~53.4%，图标类仅 52% | 树定位确定性高；视觉只处理树覆盖不到的场景 | 同 A，且模型更小精度更低 |
| 审批可读性 | 只有图片+bbox，人工审核需额外生成语义说明 | 树节点文本/ID/desc 天然可读，审批卡可显示 action+selector | 同 A |
| 延迟/成本 | 截图+服务端 VLM，单步秒级且有网络成本 | 标准路径毫秒~百毫秒；视觉税只在必要时付 | 端侧 decode 16–28 tok/s（旗舰数据），中端机更慢 |
| 与现有架构契合度 | 需重写执行器、审批卡、画像 | **零重写**：作为新 capability 接入现有 Registry/PlanRouter | 需整条端侧推理链 |
| 隐私 | 截图出端（若 VLM 在服务端） | 截图默认不落盘、仅兜底时出端 | 全部在端（但本场景不可行） |
| 主要风险 | 精度不足、坐标换算、API29 无截图 | 工程债（截图帧关联、画像校准字段） | 硬件/系统版本硬门槛 |

**推荐 B**。理由：当前 `get_ui_tree` + selector + `run_plan` 已在真机 PASS，风险最低；API29 无法截图使"纯视觉"先天缺一条腿；强制人工审批需要可读语义材料。视觉应作为"按能力画像触发的可选税"，而非默认路径。

---

## 3. 开源社区 / GitHub / 论文调研

### 3.1 成型开源项目（stars 与状态为 2026-11-28 实测）

| 项目 | 定位与核心功能 | 架构/交互理念 | 可借鉴 | 局限 | 证据 |
|---|---|---|---|---|---|
| **bytedance/UI-TARS** | 端到端 GUI Agent 模型+桌面控制 | 视觉-动作统一模型 | 视觉→动作范式 | **11707★，archived=true**，pushed 2026-01-27；Apache-2.0 | [repo](https://github.com/bytedance/UI-TARS) |
| **bytedance/UI-TARS-desktop** | UI-TARS 桌面控制端 | 截图→模型→点击 | 桌面控制工程范式 | **39597★，archived=true**，pushed 2026-10-09 | [repo](https://github.com/bytedance/UI-TARS-desktop) |
| **TencentQQGYLab/AppAgent** | 基于截图探索 App 操作 | 用 LLM 看图生成操作序列 | "探索式学习新 App"思路 | 6927★，pushed 2025-03-19，MIT；研究性质 | [repo](https://github.com/TencentQQGYLab/AppAgent) |
| **showlab/ShowUI** | 视觉 GUI Agent | 视觉-动作 token 化 | 视觉定位训练法 | 1934★，pushed 2026-04-24，Apache-2.0 | [repo](https://github.com/showlab/ShowUI) |
| **droidrun/mobilerun** | 移动端自动化运行框架 | 移动 Agent 执行层 | 执行层设计 | 10139★，pushed 2026-11-24，MIT；注意 `droidrun/droidrun` 为 404 | [repo](https://github.com/droidrun/mobilerun) |
| **mobile-next/mobile-mcp** | 把手机能力暴露为 MCP | MCP 工具化控制手机 | **工具化接口**与本项目 phone_control 同构 | 10956★，pushed 2026-11-24，Apache-2.0 | [repo](https://github.com/mobile-next/mobile-mcp) |
| **OSU-NLP-Group/UGround** | GUI grounding 模型 | 0-1000 相对坐标定位 | 坐标归一化 | 320★，ICLR'25 Oral；10M elements/1.3M screenshots | [主页](https://osu-nlp-group.github.io/UGround/) / [repo](https://github.com/OSU-NLP-Group/UGround) |
| **njucckevin/SeeClick** | 视觉定位 | bbox 归一 [0,1] | 坐标换算 | 496★，ACL2024；ScreenSpot 平均 ~53.4%，图标类 52% | [repo](https://github.com/njucckevin/SeeClick) / [论文](https://arxiv.org/abs/2401.10935) |
| **OS-Copilot/OS-Atlas** | GUI Agent 数据集+模型 | click/type/scroll+open_app/drag 统一动作空间 | **统一动作空间**贴近本项目 15 能力 | 460★，ICLR2025；13M GUI elements；输出 0-1000 需转回像素 | [repo](https://github.com/OS-Copilot/OS-Atlas) |
| **google-research/android_world** | Android Agent 评测基准 | 116 任务/20 App | 验收基准可复用 | 1031★，pushed 2026-11-10，Apache-2.0；`deepmind/android_world` 404 | [repo](https://github.com/google-research/android_world) |
| **X-PLUG/MobileAgent** | 纯视觉手机 Agent → GUI-Owl 家族 | grounding+规划+反思+记忆；GUI-Owl-1.5 2B~235B | "纯视觉可绕开 XML"的历史证明；多尺寸分级部署 | 9413★，pushed 2026-11-03，MIT；v1 依赖云多模态+ADB，非英文幻觉严重 | [repo](https://github.com/X-PLUG/MobileAgent) / [项目页](https://x-plug.github.io/MobileAgent/) |
| **MobileLLM/AutoDroid** | 截图 + View Hierarchy 混合 | 每个 state 同时存 `Screenshot k.png` 与 `View hierarchy k.json` | **成对存储**做状态记忆与交叉验证 | 510★，MIT，pushed 2024-03-22；需主机 adb，仅研究用途 | [repo](https://github.com/MobileLLM/AutoDroid) / [论文](https://arxiv.org/abs/2308.15272) |
| **xlang-ai/aguvis** | 统一纯视觉跨平台框架 | grounding→planning 两阶段；统一 action space | 分阶段训练课程 | 394★，license=null（需单独确认授权），pushed 2025-03-07 | [repo](https://github.com/xlang-ai/aguvis) / [论文](https://arxiv.org/abs/2412.04454) |
| **likaixin2000/ScreenSpot-Pro** | 高分辨率专业 UI grounding 基准 | 数据集+leaderboard | 多指令风格评测；小目标/裁剪策略 | 398★，MIT，pushed 2026-06-17 | [repo](https://github.com/likaixin2000/ScreenSpot-Pro-GUI-Grounding) / [论文](https://arxiv.org/abs/2504.07981) |
| **OpenBMB/AgentCPM-GUI** | 8B MiniCPM-V 端侧 GUI | 0-1000 相对坐标 `Click POINT:[x,y]` | 相对坐标方案 | 端侧 8B 仍非 API29 中端机可承受 | Exa 检索 |
| **MagicAgent-GUI/MagicGUI** | 荣耀开源 7B Qwen2-VL | `tap(x,y)` | 国产 ROM 场景贴近 | 学术权重，商用需联系 | Exa 检索 |
| **vivo-ai-lab/BlueLM-GUI** | 14 动作 GUI 模型 | 移动端动作空间 | 动作集设计 | arXiv:2609.12394 | Exa 检索 |

**"探索—沉淀—复用"范式的额外佐证**：AppAgent 用 autonomous exploration / human demonstration 生成元素文档知识库、部署时复用；AutoDroid 把截图与 view hierarchy 成对存储做状态记忆。这两者与 Coati 的 AppMemory 共同印证——**"学会新手机"的正确落点是按 App/页面沉淀可复用配方**，而非每次重新看图。

**仓库名纠错（`gh api` 实测 404，勿引用错误路径）**：`OSU-NLP-Group/SeeClick`→`njucckevin/SeeClick`；`OSU-NLP-Group/OS-Atlas`→`OS-Copilot/OS-Atlas`；`X-PLUGIN/Mobile-Agent`→`X-PLUG/MobileAgent`；`AutoDroid-Project/AutoDroid`→`MobileLLM/AutoDroid`；`google-deepmind/android_world`→`google-research/android_world`；`droidrun/droidrun`→重定向至 `droidrun/mobilerun`。OmniAct 无官方 GitHub，只用论文+HuggingFace 数据集。

### 3.2 GUI Agent 通用五步范式（跨项目抽象）

1. **观察 Observe**：截图（`CuaScreenshot`/`mobile_take_screenshot`）或 AX/View Hierarchy/a11y snapshot，记录 screenshot hash、windowId、pixelWidth/Height、时间戳、方向。
2. **定位 Ground**：输出点 `(x,y)` / bbox / 元素引用（AX ref、element ID）/ 可执行脚本。坐标表示各派不一：SeeClick `[0,1]`、OS-Atlas `0–1000`、UI-TARS `factor=1000`、dsh-cua `relative:true` 用 `0–999`。
3. **反归一化 Denormalize**：`relative/1000 × width/height` + clamp；必须绑定最近一次截图，窗口 resize/页面变化即失效。
4. **执行 Act**：优先 AX element ref → 次选 OCR/A11y 文本命中 bbox → 最后纯坐标；执行后**强制重新观察**确认状态变化，无变化则重试/失败而非盲点。
5. **评估 Evaluate**：grounding 层（ScreenSpot/ScreenSpot-Pro）、端到端层（AndroidWorld/OSWorld）、工程层（成功率/误点率/审批拦截率/延迟/成本）。

### 3.3 两派路线的证据与局限

- **纯视觉派**（UI-TARS/SeeClick/OS-Atlas/Mobile-Agent v1/ShowUI/Aguvis/OmniAct）：胜在跨平台与无需系统结构。但 UI-TARS README 自列幻觉/开销，Mobile-Agent v1 明确警告 GPT-4V 非英文严重幻觉，OmniAct GPT-4 基线仅 15% human proficiency；7B/9.6B/72B 级模型难以端侧实时。
- **混合派**（AutoDroid/droidrun/mobilerun/mobile-mcp/dsh-cua）：胜在确定性、可审计、低成本。mobile-mcp 明确 "A11y-first — fast and cheap，不加载 image tokens，必要时才截图+坐标"；droidrun 提供 `--vision` / `--vision-only` 参数化切换，A11y-first + vision fallback；dsh-cua 内建 `SCREENSHOT_REQUIRED` / `WINDOW_CHANGED` 坐标失效语义。局限：依赖平台暴露结构，Canvas/游戏/自绘 WebView 可能缺 a11y 树。
- **综合判断**：工程上更稳妥的是 **A11y 优先、视觉兜底、两者交叉验证**，而非二选一——与下节 Coati 结论一致。

### 3.4 关键论文：Coati（与本项目几乎同构）

**Coati: Host-Grounded Execution for Installable Mobile GUI Agents**（2026-11-02，arXiv:2611.02644，中科院杭州高等研究院等，source-available 非商用）——手机装 App、Host 端取证、混合感知、快慢路由、按 App 沉淀配方、用 Host 证据验证动作。这正是用户设想的"瘦客户端学会新手机"的学术版。

关键数据（正文 §1–3.4 已通过 agent-reach 取到）：
- **AndroidWorld 116 任务 3 次平均 86.5%**（对比 Artemis 77.6%/76.5%，FinalRun/Midscene ~59%）。
- fast executor 中位耗时 **-39%**，loop **2.8–5.4× 快**、token **-6~9×**。
- **AppMemory 把陌生 App 深层导航从 18.5 步降到 6–7 步**——直接对应"学会操作"。
- **VerifyLoop 减少约 1/3 虚假完成声明**（用 Host 证据验证，而非模型自评）。
- 混合感知细节：UI 树有足够可操作节点时优先用树；自绘 Canvas/游戏/无语义 WebView 用 Fast model 解析截图为紧凑 positional array（归一化坐标+文本+功能+状态，约 1–2k tokens）；端侧 GPU OCR 只用于无标签非图片节点，不覆盖模型文本。

### 3.3 同栈可借鉴：DSH 自带 @deepseek-ai/dsh-cua

用 electron-as-node 读取本机 `D:\DevTools\Dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-cua` 源码（v0.2.2-rc.5）：
- 核心 `CuaCoordinates`（`src/coordinates.ts`）做"截图像素 / 归一化 0-999 → 原生窗口坐标"映射。
- README.zh.md：截图 result 含 bytes/mimeType/pixelWidth/pixelHeight/windowId；`relative:true` 用 0-999 整数除以 1000 按窗口缩放并 clamp；窗口尺寸变化使旧坐标失效（`SCREENSHOT_REQUIRED`/`WINDOW_CHANGED`），窗口移动不改变窗口内坐标；应用需显式选 app+window 才能截图/指针输入，元素操作前须显式 `getAccessibilityTree`。
- 这是**同一技术栈（DSH）已在用的范式**——坐标归一化与失效语义可直接照搬。

---

## 4. 端侧能力事实（决定"纯视觉"在本机不成立）

- **截图**：`AccessibilityService.takeScreenshot` 为 **API 30+**，HONOR Android 10 / API 29 不可用。API29 主路径是 **MediaProjection（API21+）**，但需 `FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION` 前台服务 + 用户授权弹窗，非静默；`FLAG_SECURE` 窗口黑屏；Android14+ 窗口共享排除系统栏。`adb screencap` 仅调试/PC 联动。
- **识图**：ML Kit Text Recognition v2 bundled（~4 MB/脚本/架构，API23+，字符≥16px，离线）与 Barcode 是官方低门槛首选；Tesseract4Android（951★，API21+）、PaddleOCR（93418★）+Paddle-Lite（7291★，中文强但需 NDK）、RapidOCR（8649★）离线可用；但它们只给文本/词框，**图标语义仍需 VLM**。
- **端侧 VLM**：Gemma 3n / LiteRT-LM 旗舰机 decode 16–28 tok/s，但 AI Edge Gallery 明确要求 **Android 12 / API31+**、GB 级模型——**API29 中端机不可行**。结论：VLM 必须放瘦客户端服务端。
- **坐标换算坑**：截图坐标系来源不唯一（display 原生像素 / VirtualDisplay 参数 / 不含系统栏）；用 `WindowMetrics`（API30）/`WindowMetricsCalculator`（API29）而非硬编码；WindowInsets 系统栏偏移；`DisplayMetrics` 仅取物理信息；字体缩放非线性不可硬编码乘；多窗口/折叠屏用 `getLocationInWindow` 而非 `getLocationOnScreen`；`FLAG_SECURE` 直接失效。服务端返回 [0,1] bbox 时：`x_screen = windowLeft + x_norm × windowWidth`。

---

## 5. 结合当前架构的推荐方案

把视觉能力作为**新 capability**接入现有 Registry/PlanRouter，不重写：

```
用户意图 → PC Agent（先 phone_profile 画像，再决策）
  → 标准控件：UI 树 selector + run_plan（现有路径，PASS）
  → 树不可用（node_not_found / ambiguous / uiTreeReadable=false / 自绘界面）：
      → 手机截图（API30+ takeScreenshot；API29 返回 screenshot_unsupported）
      → 瘦客户端服务端 VLM → 归一化 bbox + 语义
      → 端侧换算窗口/inset → 点击坐标
      → 回到 forced approval（审批卡显示 selector/bbox/来源/置信度）
      → 执行 + VerifyLoop（用下一次 UI 树/截图验证动作生效）
  → 成功配方写入 AppMemory（按 App/页面沉淀 selector 序列）
```

**"学会"的落点 = AppMemory**：首次探索慢（截图+VLM+探索），成功后把"意图→selector 序列/坐标配方"按 App+页面 hash 存下来，下次直接复用（Coati 实测深海导航 18.5→6–7 步）。这比"每次都重新截图识图"更省时省钱。

---

## 6. 落地路线与验收指标（分三阶段）

**PoC（验证可行性）**
- 截图帧关联 100%（screenshotFollows + 0x01 二进制帧 instructionId 一致）；API29 正确返回 `screenshot_unsupported`。
- VLM bbox 中位误差 ≤8px / P95 ≤16px；top-1 ≥85%；P95 延迟 ≤2s；审批绕过 0。

**MVP（可用）**
- 标准页面成功率 ≥95%，综合 ≥85%，视觉兜底 ≥70%；误点击 <3%；单步 P95 ≤8s；图片 P95 ≤250KB；API29 视觉触发 0。

**增强（"学会"）**
- 新机 onboarding ≤10min；3 次示范后成功率 +10pp；selector 配方复用率 ≥80%；手动覆盖 0 次被自动改写；截图默认不落盘。

---

## 7. 已知工程债与风险（必须先补）

1. **截图帧关联**：当前手机侧 `prepareResultData` 未写 `screenshotFollows=true`，`run_plan` 截图 instructionId 传空——PC 侧已支持 defer+binary 合并，手机侧未对齐。
2. **画像校准字段**：需给 DeviceCapabilityProfile 加 screenWidth/Height/density/rotation/crop/inset/screenshotScale，否则坐标换算无依据（当前 profile 缺这些字段）。
3. **审批卡增强**：视觉动作需显示截图缩略图+bbox+目标描述+定位来源+置信度，approvalHash 绑定防 TOCTOU。
4. **审批策略冲突**：当前 `approvalTimeoutAutoAllow=true`（用户刚要求的超时自动放行）与"视觉高风险动作应 fail-closed"冲突——建议视觉触发的动作单独设 `approvalTimeoutAutoAllow:false`。
5. **隐私**：截图默认不落盘、仅兜底时出端；需给用户明确开关。
6. **P1-2 宿主侧欢迎弹窗堆叠**：非本项目缺陷，但会遮挡截图取证，需宿主侧处理。

---

## 8. 不确定项（未核实，不作结论）

1. API29 上无 `takeScreenshot` 时，是否接受 MediaProjection 授权弹窗作为一次性成本（用户体验决策）。
2. `uiTreeReadable=false` 的判定阈值（当前画像无此细粒度）。
3. VLM 部署形态（服务端自托管 vs 云 API）与成本/隐私权衡。
4. 国内 HONOR ROM 是否预装 GMS（影响 ML Kit unbundled 路径）。
5. 折叠屏/多 display 的坐标换算（无真机验证）。
6. 视觉动作与"强制人工确认"的最终产品边界（超时自动放行是否适用于视觉动作）。

---

## 9. 需要你决断的关键选项

1. **路线**：是否采纳推荐的"UI 树优先 + 视觉兜底 + AppMemory"（方案 B），而非纯视觉？
2. **截图方案**：API29 是否接受 MediaProjection 授权弹窗（一次性）？还是视觉功能只在 API30+ 设备启用？
3. **VLM 部署**：服务端自托管开源模型（如 UGround/SeeClick）还是云 API（成本/隐私取舍）？
4. **审批策略**：视觉触发的高风险动作是否单独设为超时 fail-closed（覆盖全局 autoAllow）？
5. **是否进入 PoC**：若认可，下一步可先做"截图帧关联 + API29 降级 + VLM bbox 精度"最小 PoC（需你明确授权才开始编码）。

**本报告不含任何代码改动；在你决断前不开始实施。**
