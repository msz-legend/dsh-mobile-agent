你在 D:\AI-Agent-Projects\dsh-mobile-bridge 仓库工作（Android Kotlin 单模块 :app + Node 网关）。
目标：为 ShadowAuto shell-daemon MVP 补一块并行开发切片。严格遵守文件边界，不许改别人负责的文件。

必读（动手前全部读完）：
- android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/Contracts.kt  ← 公共契约，**只读不改**
- android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/RpcHandler.kt  ← RpcException/RpcErrors/RpcMethod
- android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/MiniJson.kt   ← jsonObj/jsonStr/jsonInt/jsonBool/JsonValue
- docs/shadow-auto/spec.md

硬约束：
1. 只许新建/修改任务里列出的文件，其它文件一律不许动（尤其 Contracts.kt、RpcHandler.kt、MiniJson.kt、ShellDaemonMain.kt、build.gradle.kts）。
2. 纯逻辑文件里禁止 import android.*（单测跑在 mockable android.jar 上会抛 "Stub!"）；framework 交互一律通过 Contracts.kt 接口，真机实现单独放 *Android*.kt，且不在单测里实例化。
3. 不引入新依赖，不启用 Robolectric。注释用中文，2 空格缩进。
4. 测试命令：`cd android; .\gradlew.bat --offline :app:testDebugUnitTest --tests "com.dsh.mobilebridge.shelldaemon.<YourTest>" --console=plain`。
   可能有其它并行会话同时构建，遇到 "Timeout waiting to lock" 就 sleep 60 秒重试，最多 4 次。
5. 不许 git commit / git add。
## 任务 D：截屏与 UI 树服务层

交付文件（仅这 3 个）：
1. android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/ScreenService.kt（纯逻辑）
2. android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/AndroidCaptureBackend.kt（framework 实现，单测不加载）
3. android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/ScreenServiceTest.kt

### ScreenService.kt（纯逻辑）
- class ScreenService(private val capture: CaptureBackend, private val uiTree: UiTreeBackend)
- fun screenshot(displayId: Int): JsonValue
  val png = capture.capturePng(displayId)，捕获异常 -> throw RpcException(RpcErrors.DISPLAY_ERROR, "display_error", "capture failed: " + message)；
  val size = PngSize.of(png)（Contracts 里已有）——为 null 说明不是合法 PNG，抛 DISPLAY_ERROR "capture returned malformed png"；
  成功返回 jsonObj("ok" to jsonBool(true), "format" to jsonStr("png"), "width" to jsonInt(w), "height" to jsonInt(h), "bytes" to jsonInt(png.size), "dataBase64" to jsonStr(base64(png)))。
  注意顺序：先校验 PNG 头再转 base64，避免把垃圾大字符串回给客户端（本方法还有 8MB 帧上限约束，超过 4MB 的 PNG 直接抛 DISPLAY_ERROR "screenshot too large"）。
- base64 用 java.util.Base64.getEncoder().encodeToString（纯 JVM，可用）。
- fun uiTree(displayId: Int): JsonValue：val json = uiTree.dumpJson(displayId)；用 MiniJson.parse 校验，解析失败或不是 Arr -> 返回 jsonObj("ok" to jsonBool(true), "nodes" to Arr 空)；成功 -> jsonObj("ok" to jsonBool(true), "nodes" to Arr, "count" to jsonInt(size))。绝不抛异常（AC3.4 容错）。

### AndroidCaptureBackend.kt（真机实现）
- class AndroidCaptureBackend(private val context: Context, private val surfaceProvider: (Int) -> android.view.Surface) : CaptureBackend
- capturePng(displayId)：用 ImageReader.newInstance(w,h,PixelFormat.RGBA_8888,2) 绑定 surface 的方式实现会与 DisplayBackend 冲突，因此这里按「由 DisplayBackend 提供 Surface，本类只读帧」的契约：从 surfaceProvider 拿 Surface（拿不到抛 IllegalStateException），实际读帧用 PixelCopy 到 Bitmap（PixelCopy.request(surface, bitmap, listener, handler) 在 API 24+ 可用，用 CountDownLatch 阻塞 500ms），Bitmap.compress(PNG, 100, ByteArrayOutputStream)。
- 若 PixelCopy 在无窗口 Surface 上返回错误码，注释说明并抛 IllegalStateException，由上层转成 DISPLAY_ERROR。
- 同时提供 object EmptyUiTree : UiTreeBackend { override fun dumpJson(displayId: Int) = "[]" }（守护进程内无 AccessibilityService，MVP 返回空数组）。

### 测试要求 ScreenServiceTest 至少 7 例（fake CaptureBackend + fake UiTreeBackend）
- 正常截图：伪造 8 字节以上合法 PNG 头（1x1），断言 width/height 来自 PNG 头、dataBase64 可被 java.util.Base64 解回原始字节、bytes 精确。
- capture 抛异常 -> RpcException DISPLAY_ERROR。
- 返回非 PNG 字节 -> DISPLAY_ERROR "malformed png"。
- 返回 > 4MB 字节 -> DISPLAY_ERROR "too large"（构造 4MB+1 数组，注意别拖慢测试）。
- uiTree 返回 "[]" -> ok,count=0；返回非法 JSON -> ok,count=0 且不抛；返回 [{"a":1}] -> count=1。

验收：测试全绿。完成后回复：改了哪些文件、tests/failures、PixelCopy 在无窗口 Surface 的限制说明。