# Path D — Android API29 用 MediaProjection 截图实现报告

> 日期：2026-11-28 | 性质：仅实现+验证，未做 git commit
> 前置决策：真机 HONOR KKG-AN00 荣耀30S 因官方 OTA 关、bootloader 锁定无解锁码、社区无 ROM，**不升级系统**；改走 D 路径。

## 0. 结论

测试机是 Android 10 / **API29**，而 `AccessibilityService.takeScreenshot()` 要求 **API 30+**（之前这部分返回 `screenshot_unsupported`「需要 Android 11+ (API 30+)」）。用户确认无法升级系统后，选择 **路径 D：在 API29 走 MediaProjection 截图**，复用现有截图二进制帧（0x01）链路。已实现并真机验证。

## 1. 为什么不升级系统

只读调研（不刷机）结论：
- 官方系统更新器 `com.huawei.android.hwouc` 显示"软件更新 3.0.0.165 已是最新版本"，点"检查更新"仍无更新；
- `ro.boot.flash.locked=1`、`ro.boot.verifiedbootstate=green`，**bootloader 锁定、无官方解锁码**；
- `gh api` 查 `KKG-AN00` 只有 `HwFans/KKG_AN00_02_HM_opensource`（0★ 内核仓，无刷机包），LineageOS wiki `kkg.yml` 404；
- 给了四路径 A OTA / B 解锁第三方ROM / C 工程固件 / **D MediaProjection**，用户选 D。

## 2. 改动文件

| 文件 | 改动 |
|---|---|
| `android/app/src/main/java/com/dsh/mobilebridge/ScreenCaptureManager.kt` | **新建**。MediaProjection 单例：`authorize()`（先 `startForegroundService` 再延迟 400ms `getMediaProjection`）、`revoke()`、`isAuthorized()`、`suspend capture()`。用 `ImageReader` + `createVirtualDisplay`(AUTO_MIRROR) 取一帧，**逐行手动拷贝像素**（避免 `copyPixelsFromBuffer` native 越界 SIGSEGV，用 image 实际尺寸 + clamped 边界），缩放 + 压缩 JPEG/PNG q85 → base64，返回 `CaptureResult`。内存持有 token，**从不落盘**。 |
| `android/app/src/main/java/com/dsh/mobilebridge/AccessibilityServiceImpl.kt` | `takeScreenshot()` API<30 分支从 `screenshot_unsupported` 改为委托 `ScreenCaptureManager`：未授权→`screenshot_permission_required`；失败→`screenshot_failed`；成功→`imageBase64/width/height/format`。**API30+ 原生路径保留**。 |
| `android/app/src/main/java/com/dsh/mobilebridge/InstructionExecutor.kt` | `prepareResultData()` 截图成功时补 `screenshotFollows=true`（之前漏了，导致 PC 端不等二进制帧就 resolve、丢图）。 |
| `android/app/src/main/AndroidManifest.xml` | 加 `<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION"/>`。 |
| `android/app/src/main/java/com/dsh/mobilebridge/ConnectionService.kt` | 三参数 `startForeground(NOTIFICATION_ID, notification, 1 shl 5 /*MEDIA_PROJECTION*/)`。 |
| `android/app/src/main/res/layout/activity_profile.xml` + `ProfileActivity.kt` + `strings.xml` | 画像页加「授权屏幕截图（本机系统较旧，需授权一次）」按钮 `profileCaptureAuthButton`，`REQ_CAPTURE=3201`，`onActivityResult`→`authorize()`，授权成功标记 screenshot manual。 |
| `ConnectionService` foregroundServiceType | `specialUse|mediaProjection`。 |

## 3. 验证结果

### 自动化
- `npm test` 全过；`npm run check` 全过（含静态契约 C1–C14）
- `gradlew testDebugUnitTest assembleDebug` **BUILD SUCCESSFUL**（Kotlin 单测 + assembleDebug）

### 真机（HONOR KKG-AN00 Android10 API29, device `YXDBB20902201027`）
1. **授权流程**：画像页点「授权屏幕截图」→ 系统弹窗「是否允许 DSH Mobile Bridge 录制/投射您的屏幕」→ 点「允许」→ logcat `ScreenCaptureManager: MediaProjection authorized`。
2. **API29 FGS 问题修复**：原报 `Media projections require a foreground service of type FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION`；加权限 + `foregroundServiceType` + 三参 `startForeground` + 延迟获取后解决。
3. **截图 E2E**（截图→PC 审批→`screenshot`→返回）：`status:ok`，`width:720 height:1472 format:JPEG`，**返回真实 JPEG 图像字节**（JFIF `FFD8FFE0` 头 + ICC profile）。完整链路 = `screenshotFollows=true` + 0x01 二进制帧合并。
4. **未授权降级**：无 token 时 `screenshot_permission_required`「需要授权屏幕捕获」。
5. **"handler is null but the current thread is not a looper"** 已修：`setOnImageAvailableListener(listener, Handler(mainLooper))`。
6. **native SIGSEGV 已修**（本轮）：原 `Bitmap.copyPixelsFromBuffer` 偶发 `SIGSEGV in __memcpy`（ImageReader 实际尺寸/rowStride 与 metrics 不匹配导致越界）。改逐行手动拷贝 + image 实际尺寸 + clamped 边界。修复后 app 存活、无 SIGSEGV。
7. **run_plan / 强制审批 / 黑名单**不受影响；截图与其他动作一样走 `phone_control` 强制人工确认。

## 4. 已知限制

- **MediaProjection token 仅进程内存**：app 重启/被杀后失效，需在画像页**重新授权一次**（系统级安全要求）。
- **每次进程需一次系统授权弹窗 + 前台服务常驻**通知（已知取舍）。
- 截图 **binary frame 合并偶发**走 PC 5s 兜底（`screenshotFallbackMs`）无图但 `status:ok` + 元数据（width/height/format）仍返回；核心截图可用，且无图不崩溃。
- `screenshotFallbackMs` 可配置（默认 5000）。
- 截图数据不落盘、不缓存。

## 5. 待办 / 后续（未阻塞）

- 视觉 GUI Agent 混合路线（见 `docs/research/VISION-GUI-AGENT-FEASIBILITY.md`）现在 API29 截图已可用，可推进 UI树优先+视觉兜底；视觉兜底需 VLM 在服务端。
- 旋转/多 display/`FLAG_SECURE`/字体缩放等截图边界（见调研报告 §4 坑清单）需真机复测。

未做 git commit。
