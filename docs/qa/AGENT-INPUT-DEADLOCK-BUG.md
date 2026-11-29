# 手机端 Agent 操作卡死缺陷报告（D 状态死锁）

- 日期：2026-11-29
- 设备：HONOR KKG-AN00 / Android 10 (API 29)
- 现象级别：**阻塞级**（会导致所有后续操作失败，必须修复）
- 验证通道：DSH Agent（phone_control / WebSocket，手机模式开启，审批 5 秒自动放行）

## 一、现象

在对手机执行某些操作后，`com.dsh.mobilebridge` 进程进入 **`D (disk sleep)` 不可中断睡眠**状态：

- `ps -A | grep com.dsh.mobilebridge` 显示状态列为 `D`
- WebSocket 心跳停止，`devices.json` 的 `lastSeen` 不再更新（可增长到 78 秒以上）
- 之后所有指令返回 `{"code":"device_offline","message":"no device connected"}`
- 只能 `am force-stop` 后重启 APP 恢复

## 二、触发条件（经 5 次以上重复实验稳定复现）

| 操作 | 结果 |
|---|---|
| `get_state` / `launch_app` / 浅层 `get_ui_tree` | ✅ 正常 |
| `tap` 按 selector（`ACTION_CLICK`） | ✅ 正常 |
| `tap` 按坐标（`dispatchGesture`） | ✅ 大部分正常（装微信/墨迹天气均成功） |
| **中文 `input_text`（如"微信""天气"）** | ❌ 立即卡死 |
| **`get_ui_tree` 深层 dump（maxDepth≥6，搜索结果页多节点）** | ❌ 卡死，伴随 RSS 涨到 400MB+ |

英文 `input_text`（如 `wechat`、`moji weather`）✅ 正常。

## 三、诊断证据

- `logcat` 无 `FATAL EXCEPTION` / `ANR` / native crash
- `/data/anr/` 最新文件日期为 2026-11-23，与本次无关
- `/proc/<pid>/wchan` 读到 `0`（非标准内核等待点）
- 进程内存持续上涨：277MB → 368MB → 413MB，最终 D 状态
- 系统内存充足（总 7.7GB / 可用 3.7GB），**排除系统级 OOM**
- 对照实验：重启后 60 秒不做任何 Agent 操作，进程保持 S 状态、WS 心跳正常 → **排除后台逻辑自发卡死**

## 四、初步根因判断（待深入确认）

两类触发点共同特征：都是**同步 Binder 调用 + 大量数据跨进程传输**：

1. 中文 `input_text`：走 `AccessibilityNodeInfo.ACTION_SET_TEXT`，中文字符经 IME 输入时，华为 EMUI 无障碍通道可能出现同步阻塞；
2. 深层 UI dump：一次性序列化大量节点，内存峰值 + 主线程 Binder 阻塞。

`InstructionExecutor.run()` 虽在 `Dispatchers.IO`，但 `AccessibilityServiceImpl.inputText()` 的 `node.performAction()` 是同步 Binder 调用，无法被协程取消；一旦内核态阻塞，D 状态不可中断，任何超时/取消都无效。

## 五、绕行方案（本次任务已用）

- **UI 读取**：用 `adb uiautomator dump` 只读抓取界面坐标（不修改手机状态）
- **功能点击**：仍走 Agent 的 `tap @{x,y}`，保持"不依赖 USB 操作功能"
- **文字输入**：改用英文关键词（应用市场支持英文搜索）

注意：绕行依赖 ADB 读 UI，在**完全无 USB / 无 ADB** 的场景下，深层 `get_ui_tree` 卡死仍是必须修复的缺陷。

## 六、修复建议（按成本排序）

1. **加 Binder 调用看门狗线程**：`input_text` / 深层 dump 放到独立线程 + 硬超时，超时后标记该通道不可用并重建服务连接，避免整个进程 D 状态（中成本，推荐先做）
2. **UI dump 分批 + 限量**：`get_ui_tree` 强制限制节点数与深度，超限时返回精简树而非全量（低成本）
3. **中文输入改用 `dispatchGesture` 逐字符点击键盘** 或外接输入法包（如已装的 ADBKeyboard）：绕开 `ACTION_SET_TEXT`（中成本）
4. **深入分析 EMUI 无障碍死锁**：抓 kernel stack / binder 日志定位内核等待点（高成本，根治）

## 七、当前状态

- 微信 `com.tencent.mm` ✅ 已安装
- 墨迹天气 `com.moji.mjweather` ✅ 已安装
- 墨迹天气首次打开停在**隐私政策/权限授权页**，等待用户本人决断（不代点"同意"）
- 误装的广告应用陌陌 `com.immomo.momo` 待清理
