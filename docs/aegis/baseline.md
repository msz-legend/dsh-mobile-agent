# 基线：dsh-mobile-bridge（2026-11-28）

> 本文件是实施计划引用的人工基线（未安装 aegis workspace helper，按 writing-plans 指引手工初始化）。仅记录事实，不授权完成。

## 代码结构

- PC 插件：`index.js`（apply/effect）、`client.js`（注入 UI）、`lib/*.js`（edge/routes/approval-bridge/control-plane/phone-control/pairing/binding/quick-link/index-inject/task-notify 等）、`test/*.test.mjs`、`locale/*.json`、`cordis.patch.yml`。
- 手机 APP：`android/app/src/main/java/com/dsh/mobilebridge/`（MainActivity、AccessibilityServiceImpl、InstructionExecutor、ConnectionService、DeviceAuthStore、control/*）+ `res/`；Gradle 8.6 wrapper + JDK21 + compileSdk35/minSdk29；暂无 Kotlin 测试依赖。

## 当前契约（实施期不得破坏，除非同步断言与文案）

- `phone_control` action enum 15 项 + 8 项最小禁止集（`lib/phone-control.js`）。
- 单指令路径 `POST /phone-control/invoke` loopback-only（`/plugins/dsh-mobile-bridge/...`）。
- 审批桥 `approval-bridge` 的 `noAlways` 对 phone_control 生效（前端隐藏"始终允许"）。
- `index-inject.js` 含 Promise.withResolvers polyfill（旧 WebView 必须）。
- 静态契约测试 `test/static-contracts.test.mjs` C1–C11 锁定 client.js/locale 多处字符串。

## 环境事实

- 真机 HONOR KKG-AN00 / Android 10 API29 / YXDBB20902201027；`adb reverse tcp:8787` 可用。
- 构建环境全在 D 盘（JAVA_HOME=D:\DevTools\Java\jdk-21、ANDROID_HOME=D:\DevTools\AndroidSdk、GRADLE_USER_HOME=D:\DevTools\gradle-home、ANDROID_USER_HOME=D:\DevTools\android-user-home）。
- HMR 重载流程：cordis.patch.yml 备份→追加无害注释→探针→还原。
- `npm test` / `npm run check` 当前全绿；Gradle assembleDebug 当前成功。

## 基线用途

- 实施计划 `plans/2026-11-28-android-capability-architecture.md` 的对照起点。
