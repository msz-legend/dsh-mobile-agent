# 全功能递归走查与 UI 错位优化报告

日期：2026-11-29
设备：HONOR YXDBB20902201027（Android 10 / API 29，1080×2280）
宿主：DSH GUI `http://127.0.0.1:62198` + edge `http://127.0.0.1:8787`
范围：真机逐屏递归走查所有界面，识别 UI 错位/文案矛盾，修复本 APP 责任内问题，回归 + 真机复验。

---

## 1. 走查覆盖的功能界面

| # | 界面/流程 | 截图 | 结论 |
|---|---|---|---|
| 1 | 首启「使用须知」同意页（上半/下半） | `01-consent.png` / `02-consent-bottom.png` | 排版正常，但安全说明文案与行为不符（见 P1-1） |
| 2 | 未配对弹窗（覆盖空态页） | `03-unpaired-dialog.png` / `12-after-consent.png` | 正常；背景空态页装饰从弹窗上沿露出属遮罩下可见，非真错位 |
| 3 | 空态页 | `04-empty-state.png` / `14-profile-final.png` 背景 | 海豚图标+标题+扫码按钮居中，正常 |
| 4 | 扫码配对流程（PC `/quick-link` → 深链拉起） | `05-connected.png` / `06-main-loaded.png` | 配对成功，正常 |
| 5 | 宿主插件欢迎弹窗 | `06-main-loaded.png` / `06b-welcome-scrolled.png` | 宿主侧内容超屏（见 H-1） |
| 6 | 主界面（连接后） | `07-main-clean.png` | 右侧工作区文案被截断（见 H-2）；banner 下方图标字形缺失（见 H-3） |
| 7 | 设备画像页（未授权截图态） | `08-profile.png` / `13-profile-fixed-unpaired.png` / `15-profile-final2.png` | 截图状态文案自相矛盾（见 P1-2、P2-3），已修复 |
| 8 | 侧边栏 | `09-sidebar.png` | 新会话/插件/工作区列表/登录态均正常 |
| 9 | 首启安全说明复核（修复后） | `10-consent-fixed.png` / `11-consent-fixed-bottom.png` | 文案已如实反映行为；项目符号悬挂缩进轻微不齐（见 P3-4） |

截图目录：`D:\AgentHome\temp\opencode\ux\uireview\`

---

## 2. 发现的问题与处置

### P1-1 首启安全说明文案与实际行为不符 —— 已修复
- **现象**：`strings.xml` 的 `accessibility_service_description`、`consent_description` 均写「所有操作需要您手动确认 / 绝不会自动执行任何操作」。
- **事实**：`index.js:68` `approvalTimeoutAutoAllow:true`、`lib/approval-bridge.js:240` 实现审批倒计时超时自动放行（仅低风险、高风险仍强制拦截）。
- **风险**：用户被误导以为绝不自动执行，实际超时后低风险操作会放行，属安全预期错配。
- **修复**：两处文案改为如实描述「执行前弹确认卡手动批准/拒绝；超时未处理时低风险操作自动放行、高风险始终拦截；敏感操作强制拦截；数据不外传」。
- **复验**：`11-consent-fixed-bottom.png` 逐字确认四条新文案完整显示、无截断/重叠。

### P1-2 画像页截图能力状态自相矛盾 —— 已修复
- **现象**：同一页既显示「屏幕截图：不支持 / 说明：API 29 < 30，截图不可用」，又提供「授权屏幕截图」按钮，并标注「本机系统较旧，需授权一次」。
- **事实**：Path-D 已实现 API29 MediaProjection 截图（`ScreenCaptureManager.kt`），API<30 授权后可用。
- **修复**：`CapabilityProbe.kt:33-34` 截图探测改为三分支：API≥30→支持；API<30 且 `ScreenCaptureManager.isAuthorized()`→支持（MediaProjection 方式）；API<30 未授权→不支持 + 说明需点按钮授权。
- **复验**：`13-profile-fixed-unpaired.png` 说明文案已与按钮一致。

### P2-3 画像页「屏幕截图：不支持」与「需授权」并存 —— 已修复
- **现象**：P1-2 修复后，字段行仍固定显示「屏幕截图：不支持），与同页「需授权」说明并存。
- **修复**：`ProfileActivity.kt:126` 改用 `screenshotLabel()`：授权→支持；API<30 未授权→「需授权（点下方按钮）」；其余→不支持。
- **复验**：`15-profile-final2.png` 显示「屏幕截图：需授权（点下方按钮）」，矛盾消除；「不支持」仅出现在「自动点击」行（正确）。

### P3-4 安全说明项目符号悬挂缩进轻微不齐 —— 记录，未改
- **现象**：`•` 开头的四条说明换行后，续行回到左侧顶格，与首行项目符号形成不一致悬挂缩进。
- **判断**：属 Android TextView 对纯文本 `•` 的默认换行行为，未截断/未重叠，仅视觉轻微不齐；修复需引入 `SpannableString`+`LeadingMarginSpan` 并给 `consent_description` 加 id、在 MainActivity 设置，改动面与回归成本大于收益。留作后续 backlog。

### H-1 宿主插件欢迎弹窗内容超屏、底部按钮需滚动 —— 宿主侧，不改
- 属 `dsh-windows-mcp` 插件的 WebView 欢迎弹窗，非本 APP 代码；`06b-welcome-scrolled.png` 确认滚动后按钮可见，不阻断流程。

### H-2 主界面右侧「⑂ mai」「☐ 新建工作树」被屏幕右边缘截断 —— 宿主侧，不改
- 属宿主 DSH Web UI 在窄屏（本 APP WebView 视口）下的横向溢出；`client.js` CSS 已有 `data-dmb-narrow` 机制，但此区域系宿主 DOM，agent-browser 无法探查 Electron 注入页（探查进程已终止）。非本 APP 代码责任，记录归属，不强行注入选择器以免误伤宿主交互。

### H-3 banner 下方两个图标渲染为「[]」方框 —— 宿主侧，不改
- 字形缺失，属宿主 Web UI 图标字体问题，不影响功能。

---

## 3. 修改文件

| 文件 | 改动 |
|---|---|
| `android/app/src/main/res/values/strings.xml` | `accessibility_service_description`、`consent_description` 两处安全说明文案改为如实描述自动放行行为 |
| `android/app/src/main/java/com/dsh/mobilebridge/capabilities/CapabilityProbe.kt` | 截图能力探测改三分支，API<30 按 MediaProjection 授权态判定 |
| `android/app/src/main/java/com/dsh/mobilebridge/ProfileActivity.kt` | 新增 `screenshotLabel()`，画像页截图状态按授权态显示 |

---

## 4. 回归验证

- `npm test`：全绿（静态契约 + 各单测通过）。
- `gradlew --offline :app:testDebugUnitTest :app:assembleDebug`：**BUILD SUCCESSFUL**（42 tasks，9 executed）。
- 真机：重装 APK（`install -r Success`）→ 首启同意页文案（`11`）、画像页截图状态（`15`）逐项截图复核通过。
- 走查期间被冻结的 Boss直聘（`com.hpbr.bosszhipin`）已 `pm enable` 恢复。
- 未做 git commit（用户未要求）。

---

## 5. 结论与建议

本 APP 责任内的 3 处 UI 错位/文案矛盾全部修复并在真机复验通过；其余 4 项（H-1/H-2/H-3 + P3-4）分属宿主 DSH Web UI 或轻微视觉问题，已标注归属，不侵入宿主、不扩大改动面。
建议后续：① 将 H-2/H-3 反馈给宿主 DSH Web UI 维护方或在本 APP WebView 侧评估窄屏 CSS 注入（需先解决 Electron 注入页 DOM 探查）；② P3-4 若需极致对齐，采用 `LeadingMarginSpan` 方案。
