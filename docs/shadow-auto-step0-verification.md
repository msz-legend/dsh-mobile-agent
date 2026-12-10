# ShadowAuto 路线 · 第 0 步真机验证结果

> 日期：2026-12-09 · 结论：**通过，路线可行**

## 验证对象

- 设备：OPPO PKB110（WiFi 无线调试 TLS 连接，transport `adb-5HCIT48PHU498T55-OKVLFQ._adb-tls-connect._tcp`）
- 系统：Android **17**（SDK 37）/ ColorOS V17.0.0（PKB110_17.0.1.200(CN01)，build 2026-11-09）
- 工具：scrcpy v5.0.1（winget 安装）

## 验证内容与结果

| 项目 | 命令/方法 | 结果 |
| --- | --- | --- |
| 虚拟副屏创建 | `scrcpy --new-display=720x1600/420 --start-app=com.android.settings --display-ime-policy=local --no-audio` | ✅ SurfaceFlinger 出现 `Virtual display: displayName="scrcpy"` |
| 应用落到副屏 | dumpsys activity 检查 activity 落位 | ✅ `com.android.settings` 的 Task 与 topResumedActivity 全部在 **Display #3**（虚拟屏），主屏 Display #0 无 Settings 任务 |
| 主屏不受扰 | 对照 Display #0 活动栈 | ✅ 主屏无新任务，验证期间手机主屏完全可用 |
| IME 落屏 | `--display-ime-policy=local` 参数被接受（无报错） | ✅ 参数级通过（文字输入实测留待守护阶段） |

## 对假设清单的影响

- A5 更新：OPPO Android 17 落在 **14+ 稳定档**之上，兼容性风险进一步降低；hidden flag 反射风险仍在（ColorOS 可能裁剪），守护阶段首验。
- 端口决策：沿用 43110（避开现有 3070/3080），与 A1-A4 一起定稿。
- 无线调试 TLS 传输工作正常，网关侧 adb 自动化（connect→push→拉起→forward）通道可用。

## 下一步（按 A1-A4 开工）

1. android 模块新增 `shell-daemon` 子模块：JSON-RPC over 127.0.0.1:43110，五件套能力（tap/swipe/type/press_key/screenshot/ui_tree）+ VirtualDisplaySession 移植。
2. 网关新增 `shell-bridge` 通道：adb connect → push 守护 APK → app_process 拉起 → forward。
3. App 内桥接：连 127.0.0.1:43110，WS 消息按 display 字段路由；审批/通知流零改动。
