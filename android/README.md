# DSH Mobile Agent — Android 瘦客户端

基于 [`docs/design/TECH-DESIGN.md`](../docs/design/TECH-DESIGN.md) §4 实现的 Android 远程设备控制瘦客户端。手机端仅执行 PC 端下发、经人工审批的 `phone_control` 指令，不跑模型 / Node.js。

## 目录结构

```
android/
  settings.gradle.kts / build.gradle.kts / gradle.properties
  gradlew / gradlew.bat / gradle/wrapper/     Gradle 8.6 wrapper（开箱即用，无需系统 Gradle）
  app/
    build.gradle.kts / proguard-rules.pro
    src/main/
      AndroidManifest.xml
      java/com/dsh/mobilebridge/
        MainActivity.kt               WebView 宿主 + 配对 UI + 前台服务启动
        AccessibilityServiceImpl.kt   无障碍服务：UI 树 / 手势 / 截图
        InstructionExecutor.kt        action → AccessibilityService 映射 + 高危动作黑名单
        DeviceAuthStore.kt            EncryptedSharedPreferences：设备令牌 + publicBase
        ConnectionService.kt          前台服务（保活 WebSocket）
        control/
          FrameCodec.kt               JSON 帧 + 0x01 二进制截图帧编解码
          PendingInstructionStore.kt  256 条环形幂等去重
          WebSocketManager.kt         控制通道 / 心跳 / 单飞重连（generation 代次守卫）
      res/
        xml/network_security_config.xml      允许明文 HTTP（仅本地/开发地址配对）
        xml/accessibility_service_config.xml
        layout/activity_main.xml
        values/{strings,colors,themes}.xml
        drawable/{ic_launcher,...}.xml
```

## 构建（开箱即用）

**环境要求**：JDK 21、Android SDK Platform 35 + Build Tools 35.0.0（minSdk 29 / targetSdk 35）。

```bash
cd android
./gradlew assembleDebug          # Windows: gradlew.bat assembleDebug
# 产物：app/build/outputs/apk/debug/app-debug.apk
```

或在 Android Studio 中 File → Open → 选择 `android/` → Sync Now → Build APK(s)。

> 若在国内网络下载 Gradle 发行版 / 依赖困难，可配置阿里云镜像（`init.gradle`）并把 `ANDROID_HOME` 指向本地 SDK。本仓库已在 JDK 21 + Gradle 8.6 + SDK 35 环境完成真机编译与部署验证，详见 [`docs/qa/ACCEPTANCE-REPORT.md`](../docs/qa/ACCEPTANCE-REPORT.md)。

## 主页面布局与引导（v1.1 UI/UX 改造）

- **顶部原生工具栏**（独立占用空间，不再悬浮覆盖 WebView）：左侧状态点 + 连接状态文案（可换行、不截断），右侧「手动配对」与「设备画像」按钮。此前悬浮在右上角的 `statusCard` 会遮挡 DSH Web UI 的「工作数」等文案，已移除。
- **无障碍提醒 Banner**：仅在知情同意已给出、且无障碍服务未开启时，于工具栏下方显示一条浅橙横幅（警告图标 + 说明 + 「立即开启」/「稍后」）。点「稍后」本次收起；**不再每次进入都跳到全屏引导页**。系统不允许程序化开启无障碍，故仍需点「立即开启」跳转系统设置手动打开。
- **未配对弹窗**：进入主页面时若尚未配对，弹出「设备未配对」对话框，提供「扫码配对」（调起相机扫 `dshmobile://` 二维码）、「手动配对」（打开手动配对页）、「不再提醒」。主流程不再被全屏配对页打断。
- **扫码/深链配对**：配对动作本身不依赖无障碍服务（POST `/pair` 不需要），深链回填地址+连接码后直接发起配对，落回主页面；无障碍未开启仅由 Banner 提醒。
- **手动配对页**：仅当用户主动点「手动配对」入口/弹窗按钮时进入；底部「返回主页面」不再强制要求先配对。
- **图标**：自适应图标（adaptive icon），前景为海豚/鲸 + 机器人 + 橙色天线火花的蓝紫渐变图案；源素材（透明/不透明 PNG）保留在 `app/icon-source/`，成品前景 `res/drawable-nodpi/ic_launcher_fg_art.png`，背景渐变 `res/drawable/ic_launcher_background.xml`。真机桌面已确认新图标生效。

## 配对流程（已实现并真机验证）

**方式 A：扫码 / 深链一键配对（推荐）**

1. PC 端 DSH Web UI → 设置 → DSH Mobile Agent → 点「扫码连接」：宿主签发一次性 6 位连接码（内存态，5 分钟有效、单次消费），生成 `dshmobile://pair/?base=…&code=…` 深链二维码。
2. 手机端从主页面弹窗点「扫码配对」扫描二维码（或顶部「手动配对」页的扫码按钮）；或直接以 `dshmobile://pair/…` 深链冷/热启动 App。
3. App 自动解析深链回填服务地址 + 连接码，落回主页面后直接发起配对（无需手输密码、无需先进入无障碍引导页）；无障碍未开启时由顶部 Banner 提醒。
4. 配对成功后清除连接码输入框；连接码 replay 会被拒绝（单用户），过期返回 `pairing_code_expired`。

**方式 B：手动配对（保留兼容）**

1. 在引导页填写服务地址（如 `http://127.0.0.1:8787` 或公网 HTTPS）、绑定密码、设备名，点「配对并连接」。
2. App 以 `followRedirects(false)` POST `/plugins/dsh-mobile-bridge/pair`（`password` 或 `code` 二选一），从 303 响应的 `Set-Cookie` 中解析 `dmb=<token>`；403 → 密码/连接码错误；429 → 设备数超限。

**配对后的连接（两种方式共用）**

- `publicBase` 与令牌存入 `EncryptedSharedPreferences`；App 以 WebView 加载 `publicBase`（复用 DSH Web UI），并以 `Cookie: dmb=<token>` 建立 `ws(s)://<publicBase>/plugins/dsh-mobile-bridge/control` 控制通道。
- **关键**：配对令牌会同步写入 WebView 的 `CookieManager`（`dmb` cookie）。否则 DSH Web UI 的审批 SSE（`/events`, `withCredentials`）拿不到设备 cookie → 宿主判定无在线设备 → 审批 fail-closed，模拟点击指令无法下发。此缺陷已修复并真机验证。
- 地址需为 `http(s)` 且带 host；开发阶段明文 HTTP 通过 `network_security_config.xml` 放行，生产建议 HTTPS。
- 设备在线状态由 SSE `/events` 的设备连接判定；`overview` 中 `devices.online`、`devices.app`、`devices.web` 分别表示在线总数、APP 在线数、Web 浏览器在线数，后两项用于确认双通道就绪。浏览器半身加载回执 `clientHalf` 仍保留在 `/status` 供调试，但不再出现在设置页概览。

## 开启无障碍服务

主页面顶部 Banner「立即开启」跳转系统设置（首次安装知情同意页只展示一次）：

1. **Android 13+ 受限设置**：设置 → 应用 → DSH Mobile Agent → 更多（三点菜单）→ 允许受限设置 → 开启「获取应用操作」（侧载 APK 必需；Android 10 无此门禁）。
2. **无障碍**：设置 → 无障碍 → 已下载的应用 → DSH Mobile Agent → 开启服务。
3. 建议配置电池优化白名单 / 自启动 / 后台活动权限，避免 OEM 杀后台。

配置：`canRetrieveWindowContent=true`（读 UI 树）、`canPerformGestures=true`（点击/滑动）、`canTakeScreenshot=true`（API 30+ 用 `takeScreenshot()`；API 29 截图返回 `screenshot_unsupported`）。

## 安全说明

- 设备令牌以 Cookie `dmb=<token>` 携带；令牌与服务器地址均加密存储，Android Keystore AES-GCM 加密的 EncryptedSharedPreferences。
- 方向保护：手机端只发 result/event/ping/pong 帧；收到 `event` 帧一律忽略，**绝不从手机侧发送 instruction 帧**。
- 高危动作防护：PC 审批 Gate（人工 once/reject，禁止 always）+ 手机端仅拦截 8 项「设备遗失后可被破解」的动作（解锁/移除锁屏/关机/重启/恢复出厂/擦除数据/设备管理器，`action_blocked`，不进入审批）；拨号/短信/亮度/音量/启动应用等已放开，详见 `docs/qa/RESTRICTIONS-LOOSEN-REPORT.md`。
- 每台设备的每一次指令都必须人工审批，无法静默绕过；审批超时 / 设备离线 fail-closed。
- 知情同意披露页明示会用无障碍服务读屏并模拟点击，仅人工确认后逐条执行。

## 协议实现要点

- 帧结构（§2.2）：`instruction` / `result` / `event` / `ping` / `pong`，JSON 文本帧；截图为 `0x01` 类型字节 + 4 字节 big-endian id 长度 + id + 图片字节；**结果帧先于二进制帧**，PC 端以 5s 兜底合并。
- 心跳：应用层 ping 20s，连续 2 次未收 pong 主动重连；OkHttp 协议层 pingInterval 20s。
- 重连：single-flight（同一时刻仅一个重连协程）+ generation 代次守卫废弃过期 socket 回调；退避 1s → 30s + 0–199ms 抖动。
- 幂等：256 条环形缓冲；进行中的重复指令返回 `duplicate`，已完成回放缓存结果。
- 选择器：`text/resourceId/description/class/package` 精确匹配 + `matchIndex`；0 匹配 → `node_not_found`，多匹配未指定下标 → `ambiguous_match`（不猜测）。
- action 集合：tap / input_text / swipe / launch_app / back / home / recents / wait_ui / get_ui_tree / screenshot / get_state；有副作用 action 不自动重试。

## 已知限制

- **OEM 杀后台**：小米 / 华为 / OPPO / vivo 需手动加入电池白名单 / 自启动管理；v1 不使用 root。
- **v1 单设备**：`deviceId` 字段保留但不参与路由。
- **截图能力**：API 29 设备截图返回 `screenshot_unsupported`（真机 HONOR Android 10 已验证降级路径）。
- **无障碍服务需手动开启**：系统不允许程序化开启（侧载分发）；未开启时由主页面 Banner 提醒，点「立即开启」跳系统设置手动打开（10 项高危 action 仍需人工审批；黑名单仅拦截解锁/关机/擦除等 8 项，见 RESTRICTIONS-LOOSEN-REPORT）。
- **明文 HTTP 仅用于本地/开发**：生产应切 HTTPS，否则令牌存在被嗅探风险。

## 构建前检查清单

- [ ] JDK 21 已安装，`JAVA_HOME` 正确
- [ ] Android SDK Platform 35 + Build Tools 35.0.0（或 34.0.0）已安装，`ANDROID_HOME` 指向 SDK 根目录
- [ ] 依赖可访问 maven 镜像（国内可配置阿里云 init.gradle）
- [ ] PC 端 edge 已加载 `/plugins/dsh-mobile-bridge/control` WS 升级路径（插件热重载见验收报告）
- [ ] 侧载安装后完成知情同意、无障碍设置与配对
