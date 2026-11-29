# 安卓端「能力探测 + 能力路由」架构设计 spec

> 日期：2026-11-28 | 状态：**设计已按用户 4 项确认更新，待最终审查** | 性质：架构设计，未写实现代码
> 触发：用户问「兼容不同品牌安卓手机的策略是什么？安装时学习，之后智能决策，能力必须封装成一个个方法」
> 已对齐决策（用户确认）：① 决策主体 = 混合（PC Agent 选能力 + 手机端路由校验）；② 能力注册 = 混合（核心原子能力 Kotlin 静态类 + 高层意图脚本化）；③ 脚本形态 = 受限声明式 JSON DSL（非通用脚本语言）；④ 审批粒度 = **分级（高风险逐步、低风险整批）**；⑤ 画像手动覆盖 = **APP 内可视化 UI**；⑥ 降级矩阵补充 **华为 / 小米 / OPPO / vivo**。

## 0. 目标与非目标

**目标**
- 用「实测能力画像」替代「品牌硬编码映射」实现跨品牌兼容。
- 把每个设备操作封装为独立、可探测、可降级、可单测的原子能力方法。
- 高层意图由 PC Agent 拆成声明式计划，手机端 Router 逐 step 校验 + 强制人工审批 + 执行。

**非目标**
- 不做通用脚本语言沙箱（JS/Lua）——与强制审批门冲突。
- 不在本 spec 内实现任何改动；本 spec 审查通过后才进入实施计划。
- 不改变"每次触发都必须经人工审批、不允许自动绕过"这条硬约束（m00904、m03846 保留）。
- 不追求 HarmonyOS NEXT（无 APK 支持）兼容——画像探测阶段即判为不支持。

## 1. 架构总览

三层，决策看画像实测值，不看品牌名：

1. **能力原子层（手机端）**：每个操作一个 Kotlin 能力类，实现统一 `Capability` 接口（`id`/`minSdk`/`requiredPermissions`/`probe`/`execute`/`fallback`），注册进 `CapabilityRegistry`。
2. **学习层（手机端）**：首次配对后跑 `CapabilityProbe`，生成 `DeviceCapabilityProfile`（品牌/API/无障碍/截图/权限/WebView/保活/已装 App/UI 树可读性），本地存储 + 同步给 PC，支持重新学习与手动覆盖。
3. **决策层（PC + 手机混合）**：PC Agent 读画像，把高层意图拆成声明式 JSON 计划；手机端 Router 逐 step 做前置校验 → 强制人工审批 → 执行 → 降级 → 结构化回传。

## 2. 能力原子化

```kotlin
interface Capability {
    val id: String
    val minSdk: Int
    val requiredPermissions: List<String>
    val riskLevel: RiskLevel          // HIGH | LOW —— 决定审批粒度（见 §4）
    fun probe(ctx: Context): CapStatus
    suspend fun execute(p: JsonObject, ctx: ExecContext): CapResult
    fun fallback(reason: String): CapResult
}
```

**风险分级规则**（决定审批粒度）：
- **HIGH**（逐步审批）：拨号、短信、输入文本、点击（会改变外部状态/触发不可逆后果的能力）、删除/卸载类。
- **LOW**（整批审批）：只读/导航类——get_ui_tree、get_state、wait_ui、screenshot、back/home/recents、launch_app（打开应用本身不产生外部副作用）。
- 分级是能力的静态属性，脚本不能改写；Router 按此决定审批组。

- 现有 11 个动作（tap/input_text/swipe/launch_app/back/home/recents/wait_ui/get_ui_tree/screenshot/get_state）+ 新增 4 个（set_brightness/set_volume/make_call/send_sms）全部原子化。
- 每能力一类，注册进 `CapabilityRegistry(id -> Capability)`；旧 `action` 名保留为兼容映射。
- 品牌坑局部化到单个能力的 `probe`/`fallback`，改一处不影响其他。
- `make_call`/`send_sms` 仅打开系统界面并预填，不自动拨出/发送（沿用当前安全边界）。
- 禁用集（unlock_screen/shutdown/factory_reset 等 8 项）在 Router 层硬拦截，不进入能力注册表。

## 3. 安装时学习（Capability Probe）

首次配对成功后自动执行一次，产出 `DeviceCapabilityProfile`：

| 探测项 | 用途 |
|---|---|
| 品牌 / ROM / API level | 记录环境，不直接决定行为 |
| 无障碍能否开启、是否已开 | tap/input/swipe/读 UI 树前置 |
| 截图支持（API≥30 + canTakeScreenshot） | screenshot 能力可用性 |
| WRITE_SETTINGS 授权 | 亮度能力 |
| WebView 版本 / provider | 决定注入哪些 polyfill（如 Promise.withResolvers） |
| 保活能力（电池白名单/自启动） | 前台服务、重连策略 |
| 已装 App 清单 | 高层意图能否落地 |
| UI 树可读性（抽查节点数） | 选 UI 树还是截图+视觉 |

- 画像存手机本地 + 同步 PC（Agent 决策要用）。
- 支持"重新学习"与手动覆盖（用户比探测更清楚某台机器时用）。
- **APP 内可视化 UI**：在设置页展示画像各项（品牌/无障碍/截图/权限/WebView/保活/已装 App/UI 树可读性），提供"重新学习"按钮与逐项手动开关/值覆盖；覆盖值带 `manual` 标记，探测刷新时不抹掉手动值（除非用户清覆盖）。
- 探测本身只读，不改系统设置；不可用的能力标 `unavailable` + 原因，不静默失败。

## 4. 运行时决策（混合）

- **PC Agent**：拿画像作上下文，把高层意图拆成声明式计划（见 §5）。
- **手机端 Router**：对每个 step 依次 ① `cap` 在注册表且非禁用集 → ② 前置校验（能力 available、权限就绪）→ ③ **分级人工审批**（HIGH 逐步弹卡、LOW 攒成一批展示一次）→ ④ 执行 → ⑤ 结构化回传 `{ok, capability, data, error, suggestion}`。
- **分级审批细则**：计划按 step 顺序扫描；连续 LOW step 合并为一个审批卡（列出每条将执行的动作与参数），用户一次确认后整批执行；遇到 HIGH step 时先提交前面攒的 LOW 批，再单独为该 HIGH step 弹卡、确认后执行，再继续。批内任一步失败按 `on_failure` 处理（默认 `stop_and_report`）。
- 失败带修复建议（例："请开启修改系统设置权限"），不静默失败。

## 5. 高层意图编排：受限声明式 JSON DSL

脚本只编排、不执行。计划由 PC Agent 生成，手机端只解释：

```json
{
  "intent": "发微信给张三",
  "steps": [
    { "cap": "launch_app", "args": { "package": "com.tencent.mm" } },
    { "cap": "get_ui_tree", "args": { "maxDepth": 6 } },
    { "cap": "tap", "args": { "selector": { "by": "text", "value": "通讯录" } } },
    { "cap": "input_text", "args": { "text": "张三" } }
  ],
  "on_failure": "stop_and_report"
}
```

**不可绕过**：脚本不能跳过审批、不能调用未注册能力、不能读设备数据外传、不能改写能力的风险分级。
**风险控制**：错误序列 → 前置校验拦截；意图漂移 → 高风险逐步审批、低风险整批可见；死循环/超长 → 步数上限 + 超时。
DSL schema 固定，只允许 `steps`（cap+args）、`on_failure`（stop_and_report | continue）、步数上限字段；不提供条件/循环/任意代码。审批粒度由能力自身的 `riskLevel` 决定，不是脚本字段——脚本无法把高风险动作伪装成低风险来批量跳过审批。

## 6. 跨品牌兼容矩阵（探测字段 → 降级动作）

**通用降级**（探测字段驱动，不看品牌名）：

| 品牌坑（已调研确认） | 画像字段 | 降级动作 |
|---|---|---|
| Android 13+ 受限设置 | `restrictedSettingsRequired=true` | 审批卡给"去设置开启无障碍"引导 |
| 国产 ROM 保活杀后台 | `keepAliveReliability=low` | 强制前台服务 + 更激进重连 |
| WebView 不随 GMS 更新 | `webViewVersion=old` | 注入 polyfill、禁新 Web API |
| HarmonyOS NEXT 无 APK | `apkSupported=false` | 安装前判不支持 |
| 自绘控件读不到 UI 树 | `uiTreeReadability=low` | 建议截图+视觉路径 |

**四大品牌专项探测项**（用户点名：华为 / 小米 / OPPO / vivo；均为已调研事实，探测确认后写进画像，不写死品牌分支）：

| 品牌 | 该品牌需探测/记录的已知限制 | 探测字段 | 降级动作 |
|---|---|---|---|
| **华为 / 荣耀**（EMUI / HarmonyOS 兼容 APK） | PowerGenie 会在约 30 分钟后杀服务；需"手动启动 + 电池不优化 + 无障碍"三项同开 | `oem=huawei`、`keepAliveReliability=low` | 引导用户三项设置；前台服务保活；断线重连 |
| **小米**（MIUI / HyperOS） | 自启动/省电策略默认限制后台；无障碍侧载需开受限设置 | `oem=xiaomi`、`restrictedSettingsRequired=true` | 引导开自启动 + 无限制省电 + 受限设置 |
| **OPPO**（ColorOS） | 后台冻结激进，熄屏后断网；无障碍受限设置 | `oem=oppo`、`keepAliveReliability=low`、`bgNetworkRestricted=true` | 前台服务 + 心跳重连；引导后台锁定与受限设置 |
| **vivo**（OriginOS / Funtouch） | 后台高耗电管理限制；不同代次菜单路径不同 | `oem=vivo`、`keepAliveReliability=low` | 引导关闭后台高耗电限制；拒绝静默失败给路径提示 |

> 注：以上按"探测→画像字段→降级"落地，代码里不出现 `if (brand == huawei)` 之类硬编码；品牌仅用于探测项选择与人可读提示文案。HarmonyOS NEXT（无 AOSP 兼容、不能装 APK）单列为不支持，走 `apkSupported=false`。

## 7. 数据流

`Agent 生成计划 → PC 发手机 → Router 逐 step 校验+执行、按 riskLevel 分级审批（§4）→ 结构化结果回传 → 画像按实测更新`

审批门位置不变：仍复用现有 `approval-bridge`（`requestDeviceApproval`/`decide`/fail-closed），Router 只是新的调用入口，不新开审批通道。

## 8. 测试策略

- 每个能力的 `probe`/`execute`/`fallback` 单测（含权限缺失、SDK 不足、品牌降级）。
- Router 审批门 E2E：禁用集拦截、未注册 cap 拦截、脚本越权、**分级审批（HIGH 逐步 / LOW 整批）**、批内失败按 on_failure、超时。
- DSL schema 校验测试：非法字段、超步数、循环/代码注入被拒、脚本试图改写 riskLevel 被拒。
- mock 画像测各品牌降级路径（华为/小米/OPPO/vivo + 通用项）。
- 画像 UI 测试：手动覆盖值在重新学习后保留、清除覆盖后回到探测值。
- 真机回归：HONOR Android 10 + 至少一台国产高版本 ROM（如有条件）。

## 9. 迁移路径

- 现有 11 动作逐个原子化为能力类，保留旧 `action` 名兼容映射，避免打断已通过的 E2E。
- 先迁移能力层与 Registry，再上 Probe 画像，最后接 Router 与 DSL 计划。
- 每阶段保持 `npm test` / `npm run check` / Gradle 构建全绿。

## 10. 待决 / 风险

- PC Agent 如何"读画像"落地为上下文：通过 agent tool 入参还是 systemPrompt 上下文，实施计划阶段定。
- 计划 DSL 的传输通道（复用 phone_control invoke 还是新增端点）——实施计划阶段定，须复核 loopback/鉴权。
- 分级审批降低了审批次数，但 LOW 批内多步一次确认，仍可能在批中途产生累积副作用；靠"批内任一步失败即停 + 批展示列出全部动作与参数"缓解，体验与安全需真机评估。
- 四大品牌探测项基于已调研事实，具体机型差异需真机实测校正（画像支持手动覆盖已为此准备）。
- 本 spec 不含任何代码改动；审查通过后才调用 writing-plans 生成实施计划。

## 11. 用户 4 项确认（已落实到本 spec）

1. DSL 边界：确认用**声明式 JSON DSL**，非通用脚本 → §5 保持，并明确脚本不能改写风险分级。
2. 审批粒度：确认**分级（高风险逐步、低风险整批）** → §2 加 `riskLevel`、§4 加分级细则、§8 加对应测试。
3. 画像覆盖：确认**要 APP 内可视化 UI** → §3 加可视化 UI 与手动值保留规则、§8 加 UI 测试。
4. 降级矩阵：确认补充**华为 / 小米 / OPPO / vivo** → §6 加四品牌专项探测项（仍走"探测→画像→降级"，不写死品牌分支）。

