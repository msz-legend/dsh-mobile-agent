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
## 任务 B：虚拟屏管理层（hidden flag 反射 + 降级 + rom_check_failed）

交付文件（仅这 4 个）：
1. android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/VirtualDisplayManager.kt（纯逻辑，实现 Contracts 的 DisplayBackend 之上）
2. android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/AndroidDisplayBackend.kt（framework 实现，单测不加载）
3. android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/VirtualDisplayManagerTest.kt
4. android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/PngSizeTest.kt（验证 Contracts.kt 里 PngSize.of 解析 PNG 头；构造最小 PNG 头字节数组即可）

### VirtualDisplayManager.kt（纯逻辑，核心）
- class VirtualDisplayManager(private val backend: DisplayBackend, private val fingerprint: () -> String)
- fun create(width: Int, height: Int, dpi: Int): DisplayInfo
  三级：先 backend.create(w,h,dpi,useHiddenFlags=true)；捕获任何异常（不要吞 Error）后重试 backend.create(w,h,dpi,useHiddenFlags=false)；
  再失败 -> throw RpcException(RpcErrors.ROM_CHECK_FAILED, "rom_check_failed", "virtual display creation failed", jsonObj("fingerprint" to jsonStr(fingerprint())))
- fun list(): List<DisplayInfo>
- 维护 defaultDisplay: DisplayInfo?；fun ensureDefault(): DisplayInfo 懒创建 720x1600/420 并缓存；
- fun resolve(displayId: Int?): DisplayInfo：null -> ensureDefault()；非 null 但不在自己创建的列表里 -> throw RpcException(RpcErrors.DISPLAY_ERROR, "display_error", "unknown displayId: N", jsonObj("available" to Arr of ids))。
- fun releaseAll(): 释放所有并清空 defaultDisplay（关闭守护时用）。

### AndroidDisplayBackend.kt（真机实现，参考仓库现有 Android 代码风格）
- class AndroidDisplayBackend(private val context: android.content.Context) : DisplayBackend
- create() 里用反射读 android.hardware.display.DisplayManager 的 hidden 常量：VIRTUAL_DISPLAY_FLAG_PUBLIC / OWN_CONTENT_ONLY / PRESENTATION / SUPPORTS_TOUCH / TRUSTED / OWN_FOCUS，按名字反射，拼成 hidden flag 组合，失败返回 null 表示不可用；
- 用 DisplayManager.createVirtualDisplay(name, w, h, dpi, surface=null, flags) 创建；surface=null 允许创建成功但无内容（截图另行绑定），若该重载在 API 35 不可用则用带 Surface 的版本并持有 ImageReader 的 surface；
- 自增 id：从返回的 Display.getDisplayId() 读取；外边维护按 id 的 Display 引用便于 release；
- release(id) 调 Display.release()，异常返回 false。
- 该类不许在单测里被实例化；不要 import 它到 VirtualDisplayManager.kt。

### 测试要求
- VirtualDisplayManagerTest 至少 6 例（fake DisplayBackend）：hidden flags 首次成功不重试；hidden 抛异常后基础 flags 成功且 degraded=true；两次都失败 -> RpcException code=ROM_CHECK_FAILED 且 data 里含 fingerprint；resolve(null) 触发 ensureDefault 且只创建一次；resolve(未知 id) -> DISPLAY_ERROR；list() 反映已创建的屏。
- PngSizeTest 至少 3 例：合法 PNG 头（1x1 和 720x1600）、非 PNG 魔数返回 null、长度不足 24 返回 null。

验收：测试全绿；不要在测试里构造任何 android.* 对象。
完成后回复：改了哪些文件、tests/failures 数字、AndroidDisplayBackend 里反射到的 flag 名列表与失败降级点。