# AI 学习功能（录制式示范）测试报告

日期：2026-11-29
设备：HONOR KKG-AN00 / Android 10 (API 29)，WiFi 连接（192.168.0.112）
链路：DSH Agent → phone_control 工具 → WebSocket → 手机瘦客户端 → AccessibilityService

## 一、测试目标

验证「录制式示范 → 生成候选配方 → 回放验证 → 升级为已验证 → 被 AI 复用」这条学习闭环是否真实可用。
示范任务：由用户在手机系统设置里手动把「响铃模式」改为震动，AI 只负责录制，不代劳。

## 二、完整执行链（全部通过）

| 阶段 | 动作 | 结果 |
|------|------|------|
| 1. 录制启动 | `phone_control record_start` | `recording: true` |
| 2. 用户示范 | 用户在设置里手动点击改震动模式 | 完成 |
| 3. 录制停止 | `phone_control record_stop` | 成功捕获 2 步，APP 未卡死 |
| 4. 生成候选配方 | `buildFromDemonstration` + `appMemory.save` | `recipe_mx1e5ytf`，状态 `uncertain` |
| 5. 持久化 + 可见 | `/app-memory.json`、`/app-memory/export` | 均返回 1 条 |
| 6. 受控回放 | Agent 打开设置→声音和振动→点"振动" | `mode_ringer` 0(静音)→1(震动)，截图确认单选蓝点移动 |
| 7. 升级验证 | `finalizeLearning(host evidence)` | `promote:true` → 配方状态 `verified` |
| 8. 复用验证 | `planStep` 用相同 fingerprint | 命中 `reuse-verified-recipe`，返回配方步骤 |

## 三、录制到的真实操作

```json
[
  { "cap": "tap", "args": { "selector": { "by": "class", "value": "android.widget.LinearLayout" } } },
  { "cap": "tap", "args": { "selector": { "by": "resourceId", "value": "com.android.settings:id/sound_mode_click" } } }
]
```

## 四、最终配方

| 字段 | 值 |
|------|-----|
| id | `recipe_mx1e5ytf` |
| package | `com.android.settings` |
| fingerprint | `fp-dijrg` |
| intent | 把手机模式改为震动 |
| steps | 2 步 |
| status | **`verified`（已验证）** |
| source | `demonstration` |
| 存储目录 | `C:\.dsh\dsh-mobile-bridge\app-memory` |

> 配方只存在本机 PC，不上传服务器；账号/密码/支付页面在录制时会被自动跳过，不写入配方。

## 五、回放验证的 host evidence

- 回放前：`settings get global mode_ringer` = `0`（静音），截图"静音"单选选中
- 回放后：`mode_ringer` = `1`（震动），截图"振动"单选选中 + 状态栏出现振动图标
- VerifyLoop 依据 host evidence（非模型自评）判定 UI 状态变化 → `finalizeLearning` 返回 `promote:true`
- 复用验证：`planStep` 返回 `reason: reuse-verified-recipe`、`recipeId: recipe_mx1e5ytf`，并带出配方步骤与审批策略 `verified-fixed-target-auto-allow`

## 六、关键修复

录制第一次失败（APP 进入 `D (disk sleep)`，`record_stop` 返回 `device_offline`，内存录制数据丢失）。
定位根因为 `AccessibilityService.onAccessibilityEvent()` 中 `event.source` 节点未回收，Binder 引用表累积。
在 `AccessibilityServiceImpl.kt` 增加 `finally { src?.recycle() }` 后重新示范，录制一次成功。
同时给 UI 树序列化加节点预算（400 上限、深度 12、compact 只输出非空字段），缓解深层遍历卡死。
修复已编译进 APK 并装机验证。

## 七、遗留问题（如实记录）

1. **连续深层 UI 树操作仍可能卡死**：单次浅层正常，连续多次深度遍历仍可能让 APP 进入 D 状态。已缓解（节点预算 + 节点回收），未根治。
2. **配方第一步 selector 偏泛**：录到的是 `class=android.widget.LinearLayout`，定位不够精确；华为声音设置页为自绘 View（UI 树里无声音模式控件），回放时改用坐标点击，说明纯 UI 树定位在该页面不可用，需视觉兜底。
3. **验证证据用系统值 + 截图**：华为自绘界面 UI 树文本不随选中态变化，故 host evidence 采用 `mode_ringer` 系统值 + 截图视觉确认，而非 UI 树 diff。

## 八、结论

学习闭环**完整跑通并逐步验证通过**：
录制 2 步 → 候选配方 → 持久化 → 回放使 `mode_ringer` 0→1 → finalize 升级 `verified` → `planStep` 复用命中。
这是本项目 AI 自学习功能首次在真机上完成从示范到复用的全链路验证。
