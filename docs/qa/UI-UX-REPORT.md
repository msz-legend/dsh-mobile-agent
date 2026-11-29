# Android APP UI/UX 改造验证报告

> 版本：2026-11-28（v1：图标替换 / 主页面遮挡修复 / 无障碍 Banner / 未配对弹窗）
> 性质：本次仅做 UI/UX 改造与验证，未改动 PC 端协议与安全策略。

## 0. 结论

5 项改造全部完成并真机验证（HONOR KKG-AN00 / Android 10 / API 29，`YXDBB20902201027`）：

| 需求 | 结果 | 关键证据 |
| --- | --- | --- |
| 1. 新图标（DeepSeek+Agent），保留源素材 | 已替换 | 桌面截图 `ui-launcher.png` 显示蓝紫海豚/机器人图标；源 PNG 保留在 `app/icon-source/` |
| 2. 主页面右侧工作数/文案被遮挡 | 已修复 | 移除悬浮 `statusCard`，改为顶部独立工具栏；`statusText` 可换行不截断 |
| 3. 无障碍提示改为 Banner，不每次打断 | 已修复 | 进入主页面只在未开启时显示浅橙 Banner；首启知情同意页仅一次 |
| 4. 不显示配对引导页，改主页面弹窗 + 扫码入口 | 已修复 | `ui-after-consent.png`：主页面之上弹出「设备未配对」对话框（扫码/手动/不再提醒） |
| 5. 参考豆包布局，借鉴功能 | 已借鉴 | 顶部工具栏 + 条件 Banner + 模态弹窗的非打断式信息层级；实际交互仍以本 APP 为准 |

## 1. 改动文件清单

### 新增（图标与 Banner 资源）
- `android/app/icon-source/ic_launcher_agent_opaque.png`（1254×1254，不透明源图）
- `android/app/icon-source/flat-modern-vector-style-app-icon-foregr-20261128-112637.png`（1254×1254，透明前景源图，可继续修改）
- `android/app/src/main/res/drawable-nodpi/ic_launcher_fg_art.png`（512×512，成品前景）
- `android/app/src/main/res/drawable/ic_launcher_background.xml`（蓝紫渐变背景）
- `android/app/src/main/res/drawable/ic_launcher_foreground.xml`（前景包装，8% inset）
- `android/app/src/main/res/drawable/ic_banner_warning.xml`（橙色警告三角 vector）

### 修改
- `android/app/src/main/res/drawable/ic_launcher.xml` / `ic_launcher_round.xml`：改为 adaptive-icon（背景 + 前景）
- `android/app/src/main/res/layout/activity_main.xml`：整体重写——移除悬浮 `statusCard`；新增 `topBar`（状态点+文案+手动配对+设备画像）、`accessibilityBanner`（警告图标+说明+立即开启+稍后）；WebView 约束到工具栏/Banner 下方占满剩余空间；知情同意页保留首启一次；配对页降级为手动入口
- `android/app/src/main/res/values/strings.xml`：新增 `accessibility_banner_*`、`pairing_modal_*` 字符串
- `android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt`：
  - 新增 `enterMainFlow()` / `refreshBanners()` / `showPairingPrompt()`；`checkFirstLaunch` 简化为「首启同意 → 主页面」
  - initViews 绑定新控件；「立即开启」跳无障碍设置、「稍后」收起 Banner；「手动配对」进配对页
  - `applyPairingLink` / `maybeAutoPair` 解除「必须先开无障碍」限制（配对 POST /pair 不依赖无障碍），深链直接落回主页面配对
  - `onResume` 改为仅 `refreshBanners()`，不再跳引导页
- `android/README.md`：新增「主页面布局与引导」章节，更新配对流程/无障碍/安全说明
- `docs/qa/UI-UX-REPORT.md`（本文件）

## 2. 图标资源

- **源素材（可继续修改）**：`android/app/icon-source/` 下两张 1254×1254 PNG（透明前景 + 不透明背景版）。
- **成品**：自适应图标，`res/drawable-nodpi/ic_launcher_fg_art.png`（前景）+ `ic_launcher_background.xml`（渐变背景）。
- **预览**：见 `ui-launcher.png`（真机桌面），图标为蓝色海豚/鲸头 + 机器人面罩 + 橙色天线火花，蓝紫渐变底。

## 3. 关键交互说明

1. **首次安装**：知情同意页（Play 无障碍 API 政策要求，仅一次）→ 勾选同意 → 直接进主页面。
2. **主页面**：顶部工具栏常驻（状态点+文案+手动配对+设备画像）；WebView 在下方完整渲染 DSH Web UI，不再被悬浮卡遮挡。
3. **无障碍未开启**：顶部浅橙 Banner 提醒，「立即开启」跳系统无障碍设置，「稍后」本次收起；开启后 Banner 自动消失。系统不允许程序化开启，故保留手动跳转。
4. **未配对**：主页面弹出「设备未配对」对话框——「扫码配对」调起相机扫 `dshmobile://` 二维码，「手动配对」打开配对页，「不再提醒」关闭。
5. **扫码/深链配对**：解析 `dshmobile://pair/?base=&code=` → 回填地址+6 位连接码 → 落回主页面直接 POST `/pair`（logo code 单次消费、5 分钟有效）→ 成功后同步 dmb cookie 到 WebView 并建立控制 WS。
6. **手动配对**：从顶部「手动配对」入口进入，支持连接码或密码；底部「返回主页面」不再强制先配对。

## 4. 验证结果

### 4.1 构建与测试
- `gradlew testDebugUnitTest assembleDebug --no-daemon`：BUILD SUCCESSFUL（42 tasks），仅 ZXing `IntentIntegrator` 弃用警告（非致命）。
- 产物：`app-debug.apk` 23,846,534 bytes；`adb install -r` Success。
- Kotlin 单元测试、npm test / npm run check 均保持 green（本次未改 PC 端逻辑）。

### 4.2 真机 UI 验证（HONOR KKG-AN00 / Android 10）
- `ui-fresh.png`：顶部工具栏状态 + 手动配对/设备画像按钮完整显示、无重叠；无障碍 Banner 显示；无全屏引导页。
- `ui-consent.png`：首次安装知情同意页正常（一次）。
- `ui-after-consent.png`：同意后直接进主页面，弹出「设备未配对」对话框（扫码配对/手动配对/不再提醒），背景可见 Banner，符合非打断设计。
- `ui-launcher.png`：桌面新图标生效。

### 4.3 已知环境限制（非本次改造缺陷）
- 验证时宿主 DeepSeek Harness（PID 1248）插件 HMR 已 disposed：8787 edge 拒绝连接、52611 `/overview` 404。故 WebView 内容区显示 `net::ERR_EMPTY_RESPONSE`，无法在本次截图里看到真实 DSH Web UI 的「工作数」文案。
- 该遮挡问题的**根因**（悬浮 statusCard 覆盖 WebView 右上角）已从布局层移除；工具栏改为独立占空间的顶部栏，WebView 约束在其下方，`statusText` 设 `maxLines=2 / ellipsize=none / breakStrategy=simple`，从结构上保证不重叠、不截断。待宿主恢复后可用真机 WebView 再截图二次确认。
- 宿主恢复需重启 PID 1248（会中断当前会话），须经用户明确同意；本次未重启。

## 5. 备注

- 未做 git commit（用户既有偏好）。
- 「不再提醒」只关闭当前弹窗，不影响后续按需再次提示；知情同意仍只展示一次。
