---
name: dsh-phone-workflow-dsl
description: 用固化 CLI + Workflow DSL 把 APP 维度 skill 串联成可自动执行的设备工作流（dsh-mobile-bridge 实装）。Use when composing phone workflows from learned skills, repinning fingerprints after page drift, injecting settle waits, or linting the recipe/skill stores.
metadata:
  author: lead
  version: 1.0.0
  scope: dsh-mobile-bridge
---

# Phone Workflow DSL 与固化管线（dsh-mobile-bridge）

本次（2026-12-11）把「学习→固化→串联→自动执行」闭环落进了 dsh-mobile-bridge。
本 skill 沉淀其用法、教训与边界。**代码位置一律给全路径**，改动前先读现状。

## 0. 背景与教训（为什么有这套东西）

1. **坐标空间有两个**：`get_ui_tree` 观测坐标 1256×2760；截图像素 1080×2373
   （OPPO PKB110 实测）。录 recipe 用 UI 树坐标；人工从截图读坐标必须先换算，
   否则点偏。写期换算工具：`lib/coord-space.js`（运行时不自动换算，决策⑪）。
2. **settle 步仍是最佳实践，但「动画吞手势」的原始归因已被推翻**（2026-12-11 晚
   对照实验更正）：受控 A/B（面板静置后按 recipe 坐标滑动）证明 185px/400ms 的
   swipe 精确拨 ±1 格、零漂移——固定滚轮手势本身完全可靠。之前「16:11 落成默认
   时刻」的真实原因是 **执行时刻本身是 16:11**（滚轮默认=执行时刻），并非动画吞
   手势；晚间 17:23 那次失败则是用户同时在操作手机。教训：归因前先做单变量对照
   实验；真机端到端跑时必须确认无人同时触屏。settle（wait_ui 等面板稳定控件）
   保留，工具：`lib/settle-inject.js` / `npm run inject-settle`。
3. **描述性指纹不可回放**：录制时手写的指纹句子（如 `alarm-list-...`）与设备端
   `page-signature-v1`（`fp-xxxx`，FNV-1a over markers）形态不同，天生 mismatch。
   修复 = repin 到实测指纹。工具：`lib/fingerprint-repin.js` / `npm run repin`。
4. **双根分裂已修**：旧 `lib/app-memory-store.js` 回落 `HOME||'C:'` 造成
   `C:\.dsh` 与 `~\.dsh` 并存。已统一为 `~\.dsh\dsh-mobile-bridge\app-memory\`
   （homedir() 回落），备份在 `backup-merge-2026-12-11\` 与 `*.bak-*`。
5. **选择器三大坑（2026-12-11 实测）**：① text=标题 常命中零宽 collapsingToolbar
   节点（bounds 宽 0），ACTION_CLICK 必败——优先 resourceId；② resourceId 可能在
   ViewPager 多窗口重复（FAB id 命中 6 次）——必须带 matchIndex；③ description=
   匹配不可靠（树里有 description=添加闹钟 但 tap 报未找到），resourceId+matchIndex
   是金标准。时钟 FAB 真实 id：`com.coloros.alarmclock:id/coui_floating_button_main_fab`。
6. **拨轮默认=执行时刻，固定录制滑动永远打不中任意目标时间**：NewAlarmWheel 以
   当前时刻初始化。正确模式是「调用时计算 delta」（见 §3.1），固定滑动步只在该次
   演示时刻有效，留在 skill 里会误导。
7. **DSH 重启后网关端口会变**（58700→54932 实测）：run-workflow 报 ECONNREFUSED
   时用 `--gateway http://127.0.0.1:<新端口>` 或设 `DSH_HOST_URL`。
8. **compact 树会隐藏深层节点**（2026-12-12 实测）：`get_ui_tree` 默认
   `compact:true` 折叠深层子树，闹钟列表的 `android.widget.Switch` /
   `alarm_switch` 完全不可见，易误判「列表没有开关」。抓深层节点必须
   `payload: {maxDepth:20, compact:false}`（详见 §3.2）。

## 1. 存储布局（统一 HOST store）

```
~\.dsh\dsh-mobile-bridge\app-memory\
  recipes.json   # 裸数组，Recipe v2（version===2 才被消费）
  skills.json    # {skills:[...]}，Skill v1（version===1 才被消费）
  devices.json
```

- CLI 脚本一律走 `lib/host-store.js` 的 `openHostStores()`：剥掉 harness 注入的
  `DSH_PROFILE_DIR`（否则读到 profile 的陈旧 store）。
- 网关（进程内）仍读自己的 store 实例——**改盘后需重启 DSH 才进网关缓存**；
  CLI 侧（run-workflow / repin / inject-settle）总是读最新盘上版本（决策⑥）。

## 2. 四个固化 CLI（package.json scripts 已挂）

| 命令 | 作用 | 关键参数 |
|---|---|---|
| `npm run lint:recipes` | 静态检查双 store | `--json` |
| `npm run repin -- --kind skill --id <id> --fingerprint fp-xxx` | 重 pin 指纹+重算 hash | skill 走 `validateSkill` 全量重校验 |
| `npm run inject-settle -- --kind recipe --id <id> --after-index 1 --selector-by resourceId --selector-value com.coloros.alarmclock:id/save` | 插 wait_ui settle 步 | timeoutMs ≤ 60000 |
| `npm run workflow -- --file workflows/x.yml [--var k=v] [--dry-run]` | 编译并执行 DSL | 网关 `http://127.0.0.1:8787/phone-control/invoke` |

注意：`appMemory` API 是 `save/listAll/listVerified/remove/setStatus`（没有
getRecipe/updateRecipe）；`validateSkill` 要求 fixture 带 `version: 1`。

## 3. Workflow DSL（lib/dsl-compiler.js）

YAML 形态（示例见 `workflows/clock-alarm.yml`）：

```yaml
name: clock-set-alarm
description: ...
on_failure: stop_and_report   # 或 continue
vars: { alarm_time: "16:50" } # 文档级默认
steps:
  - cap: launch_app           # 原生设备步（cap 必须已知且非 C3）
    args: { package: com.coloros.alarmclock }
  - expect: { by: resourceId, value: com.example:id/save, timeoutMs: 5000 }  # 糖→wait_ui
  - skill: oppo-clock-new-alarm   # 展开 verified skill 最新版
    vars: { time: $alarm_time }     # 步骤级覆盖；占位符 $name 整串替换
```

- 变量优先级：CLI `--var` > 步骤 `vars` > 文档 `vars`。
- 编译期 fail-closed：未 verified skill、未知/禁用 cap（make_call/send_sms）、
  缺变量、number 越界、YAML 语法错误全部拒绝；`fromY===toY` 的有限 swipe 步
  按"跳过该组"语义剔除（镜像 `lib/skill-runner.js`）。
- 运行期三层兜底不变：设备端 precheck（指纹/包名/precondition）→ plan 校验
  → C3 禁步。编译通过≠设备放行。

### 3.1 调用时计算 delta 模式（滚轮/步进类控件设值的标准答案）

滚轮默认=执行时刻 → 目标时间必须在**调用时**换算成 swipe 步数（每步 ±1 格，
185px/400ms，向下拨=减小；坐标空间 = dispatchGesture/ui-tree 1256×2760，
时钟面板 hour 列 x=330、minute 列 x=720）。demo：17:32 面板 → 目标 16:50
= hour −1（1 次下拨）+ minute +18（18 次上拨），全程零漂移，实测 16:50 落地。

- skill 只封装**确定性可复用**部分（开面板）；动态部分留在 workflow 层。
- **DSL 已支持 `repeat: <int|$var>`**（lib/dsl-compiler.js expandRepeat）：
  整数 ∈ [0,64]、0 省略该步、`$var` 整串替换（CLI --var > 文档 vars）、
  缺变量/非整数/越界 fail-closed。步数写进 yml 注释声明「只对演示时刻有效」，
  真实执行用 `--var hour_down_swipes=N --var minute_up_swipes=M` 覆盖
  （见 workflows/clock-alarm.yml）。展开后总步数可越过 plan 默认 32 步预算，
  编译器按硬上限 64 校验（MAX_STEPS_HARD）。
- 若目标在面板上还有直输通道（点数字弹键盘），优先语义输入而非手势拨轮——
  OPPO 时钟 17:27 实测点数字无反应，故拨轮是当前唯一路径。
- **滚轮默认=执行时刻**已二次验证（2026-12-12 06:13 面板 → 06:40，27 步上拨
  零漂移落地；设备 OPPO PKB110 / Android 17）。大 delta 注意 64 步硬上限：
  跨小时时把 hour 列也拨上，别把 60+ 格全压给 minute 列。

### 3.2 列表开关/深层节点的可靠抓取（get_ui_tree 两参数）

- `get_ui_tree` 默认 `compact:true` 会把深层子树折叠掉（闹钟列表的
  `alarm_switch` 在折叠层里根本看不见）。**抓深层节点必须显式传
  `payload: {maxDepth: 20, compact: false}`**，否则会误判「树上没有开关」。
- 定位列表项开关优先 **resourceId + matchIndex**，matchIndex 按可见列表
  顺序数（如 OPPO 时钟按 `timeDisplay` 文本序：第 3 张卡 06:40 →
  `com.coloros.alarmclock:id/alarm_switch` matchIndex=2）。开关本身类名
  `android.widget.Switch`、clickable=true，从 compact:false 树里读 bounds
  兜底。比绝对坐标稳，ROM 布局变化不敏感。

## 4. 标准排障顺序（指纹/回放失败时）

1. `npm run lint:recipes` —— 先看结构/hash/指纹形态告警；
2. 设备端报 `actual=<fp> nodes=<n>` → `npm run repin -- ...`；
3. 手势落空/行为不符 → 先排除人为干扰（确认无人同时触屏），再做单变量对照
   实验（静置面板 → 单步手势 → 前后截图），最后才考虑 settle；
4. 仍失败 → 用 `phone_observe` 实测 UI 树核对 resourceId/matchIndex 与坐标空间
   （§0.5 选择器三坑）。

## 5. 边界（不要越）

- DSL 不引入表达式/脚本语义——占位符只做整串替换，防注入（决策③）。
- C3 高风险动作（呼叫/短信/支付类）在编译期与运行期双层拦截，永不放行。
- 网关 8787 端口 loopback-only；CLI 直连不得绕过设备端校验。
- skill 变量只支持 `text|number`（VARIABLE_TYPES），number 必须有限且在
  min/max 内；未声明变量在 skill 重放入口拦截（DSL 层容忍额外键）。
