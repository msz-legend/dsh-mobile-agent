你在 D:\AI-Agent-Projects\dsh-mobile-bridge 仓库工作（Android Kotlin 单模块 :app + Node 网关）。
目标：为 ShadowAuto shell-daemon MVP 补一块并行开发切片。严格遵守文件边界，不许改别人负责的文件。

必读（动手前全部读完）：
- android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/Contracts.kt  ← 公共契约，**只读不改**
- android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/RpcHandler.kt  ← RpcException/RpcErrors/RpcMethod
- android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/MiniJson.kt   ← jsonObj/jsonStr/jsonInt/jsonBool/JsonValue
- docs/shadow-auto/spec.md

硬约束：
1. 只许新建/修改任务里列出的文件，其它文件一律不许动（尤其 Contracts.kt、RpcHandler.kt、MiniJson.kt、ShellDaemonMain.kt、build.gradle.kts、settings.gradle.kts）。
2. 纯逻辑文件里禁止 import android.*（单测跑在 mockable android.jar 上会抛 "Stub!"）；framework 交互一律通过 Contracts.kt 里的接口，真机实现单独放 *Android*.kt 文件，且这些文件不在单测里被实例化。
3. 不引入任何新依赖，不启用 Robolectric。
4. 代码注释用中文，风格与现有 shelldaemon 文件一致（Kotlin，4 空格缩进已用 2 空格，保持 2 空格）。
5. 编译/测试命令：`cd android; .\gradlew.bat --offline :app:testDebugUnitTest --tests "com.dsh.mobilebridge.shelldaemon.<YourTest>" --console=plain`。
   注意：可能有其它并行会话同时构建，遇到 "Timeout waiting to lock" / "file lock" 就 sleep 60 秒重试，最多 4 次；不要因此改 build 目录或加 --no-daemon 以外的参数。
6. 不许 git commit / git add / 改 git 配置。
## 任务 C：输入注入（tap/swipe 手势数学 + 按键 + display 定向）

交付文件（仅这 4 个）：
1. android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/InputInjector.kt（纯逻辑）
2. android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/AndroidInputBackend.kt（framework 实现，单测不加载）
3. android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/InputInjectorTest.kt
4. android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/GestureMathTest.kt

### InputInjector.kt（纯逻辑，核心）
- class InputInjector(private val backend: InputBackend)
- fun tap(displayId: Int, x: Float, y: Float): JsonValue
  生成 down + up，downTime 与 eventTime 相同（用 System.nanoTime()/1000000 由构造注入的 clock 提供，便于测试：构造参数 private val clock: () -> Long = { System.currentTimeMillis() }）；
  两次注入任一失败 -> throw RpcException(RpcErrors.DISPLAY_ERROR, "display_error", "inject failed at down/up")；
  成功返回 jsonObj("ok" to jsonBool(true), "displayId" to jsonInt(displayId))。
- fun swipe(displayId: Int, x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Int): JsonValue
  校验 durationMs in 0..2000（否则 RpcException(INVALID_PARAMS, "invalid_params", "durationMs out of range")）；
  用 GestureMath.steps(durationMs) 决定步数（见下），按时间均匀发 MOVE，最后一帧 UP 落在终点；
  返回 ok + steps 数 + displayId。
- fun pressKey(displayId: Int, keyCode: Int, metaState: Int = 0): JsonValue 成功返回 ok+keyCode；失败 -> DISPLAY_ERROR。

### GestureMath.kt 或放同文件 object GestureMath（测试文件 GestureMathTest 覆盖它）
- fun steps(durationMs: Int): Int：durationMs <= 0 -> 1；否则 max(2, min(60, durationMs / 16 + 1))（约 60fps 上限）。
- fun lerp(from: Float, to: Float, index: Int, total: Int): Float：总帧数 total，index in 0..total，返回线性插值；total=0 时返回 to。
- fun points(x1,y1,x2,y2,durationMs): List<Triple<Int,Float,Floating>>？——用 data class GesturePoint(index: Int, x: Float, y: Float, eventTimeMillis: Long)，返回 total+1 个点（含起点与终点，终点 eventTime = downTime + durationMs）。

### AndroidInputBackend.kt（真机实现）
- class AndroidInputBackend(private val context: Context) : InputBackend
- 通过 android.hardware.input.InputManager 反射拿 injectInputEvent(ev, mode)（mode=INJECT_INPUT_EVENT_MODE_ASYNC=0）；
- MotionEvent.obtain(downTime, eventTime, action, x, y, metaState) 后调 motionEvent.setDisplayId(displayId)（API 29+ 公开方法，直接调用即可）再注入；
- 按键用 KeyEvent(KeyEvent.ACTION_DOWN/UP, keyCode) 并 setDisplayId（若可用）后注入；
- typeViaKeyCharacterMap：KeyCharacterMap.getEvents / get(displayId?) —— 用 KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD)，对每个字符取 getEvents，能全映射才注入并返回 true，否则 false；
- typeViaClipboard：复制到 ClipboardManager 后注入 Ctrl+V（KEYCODE_A with META_CTRL_ON），返回 true（真实是否粘贴成功无法同步确认，注释说明这是 best-effort）；
- typeViaPerCharKeyEvents：逐个字符用 KeyCharacterMap.getEvents 或 ASCII 映射，累计成功数返回。

### 测试要求
- GestureMathTest 至少 5 例：steps 边界（0、16、1000、2000、负数）；lerp 端点与中点；points 数量 = steps+1 且首尾坐标正确、终点 eventTime 精确等于 durationMs。
- InputInjectorTest 至少 6 例（fake InputBackend + 固定 clock）：tap 注入 down/up 两次且坐标/时间正确；tap 注入失败抛 DISPLAY_ERROR；swipe 帧序列单调递增且最后一帧是终点；durationMs 越界抛 INVALID_PARAMS；pressKey 成功/失败两条路径；返回值 JSON 含 displayId。

验收：测试全绿；所有时间相关的断言都依赖注入的 clock，不许用 Thread.sleep 断言时序。
完成后回复：改了哪些文件、tests/failures 数字、AndroidInputBackend 反射注入的降级点。