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
## 任务 A：按键映射 + 文本注入三级降级（纯逻辑层）

交付文件（仅这 4 个）：
1. android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/KeyMapping.kt
2. android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/TextInjection.kt
3. android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/KeyMappingTest.kt
4. android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/TextInjectionTest.kt

### KeyMapping.kt
- object KeyCodes，唯一公开方法 fun resolve(name: String): Int?
- 大小写不敏感：接受 "home" / "HOME" / "dpad_down"；也接受十进制数字字符串，例如 "4" -> 4。
- 前后空白要 trim；空串返回 null；负数/超范围数字返回 null。
- 映射表必须硬编码 AOSP keycode 数值（不许 import android.view.KeyEvent）：
  HOME=3, BACK=4, ENTER=66, DPAD_UP=19, DPAD_DOWN=20, DPAD_LEFT=21, DPAD_RIGHT=22, SPACE=62, TAB=61,
  ESCAPE=111, DEL=67, VOLUME_UP=24, VOLUME_DOWN=25, POWER=26, MENU=82, APP_SWITCH=187, MOVE_HOME=122,
  数字键 0-9 = 7,8,9,10,11,12,13,14,15,16；字母 A-Z = 29..54（A=29，逐个递增）。
- 额外接受常见别名：返回键 "back"，"return" 也映射到 BACK；"esc" 映射 ESCAPE；"delete" 映射 DEL。

### TextInjection.kt
- class TextInjection(private val backend: InputBackend)
- fun type(displayId: Int, text: String): JsonValue
- 返回成功结果 jsonObj("ok" to jsonBool(true), "fallback" to jsonInt(level), "chars" to jsonInt(n))
- 分级：0 级 backend.typeViaKeyCharacterMap(displayId, text) 返回 true -> 立即返回 fallback=0, chars=text.length；
  否则 1 级 backend.typeViaClipboard(displayId, text) 返回 true -> fallback=1, chars=text.length；
  否则 2 级 val n = backend.typeViaPerCharKeyEvents(displayId, text)：n == 0 -> throw RpcException(RpcErrors.DISPLAY_ERROR, "display_error", "text injection failed: all three strategies failed")；n > 0 -> fallback=2, chars=n。
- 边界：text 为空串（或全空白？只判断 isEmpty）时直接返回 ok:true, fallback:0, chars:0，不调用任何后端。

### 测试要求（JUnit4，org.junit.Test + org.junit.Assert）
- KeyMappingTest 至少 5 例：常见键名命中、大小写混合、别名、数字字符串、未知键返回 null（含 ""、"unknown"、"-1"）。
- TextInjectionTest 至少 6 例：空串短路；0 级成功；0 级失败 1 级成功；0/1 级失败 2 级成功 n>0；全失败抛 RpcException 且 code == RpcErrors.DISPLAY_ERROR；多字符文本 chars 值正确。
- fake InputBackend 用匿名对象实现，记录调用到的 displayId / text，并断言降级顺序（例如 0 级返回 true 时 1、2 级不应被调用）。

验收：上述测试全绿（每例断言具体数字/JSON 内容，不允许只断言非空）。
完成后回复：改了哪些文件、tests/failures 数字、任何偏离本任务书的决策。