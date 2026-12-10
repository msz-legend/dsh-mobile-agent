你在 D:\AI-Agent-Projects\dsh-mobile-bridge 仓库工作（Android Kotlin 单模块 :app + Node 网关）。
目标：为 ShadowAuto shell-daemon MVP 补文档/一键验收/跨语言协议测试。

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
## 任务 E：README + make verify + 跨语言协议测试

交付文件（仅这 4 个）：
1. docs/shadow-auto/README.md
2. Makefile（仓库根；若已存在则合并，不要覆盖已有 target）
3. test/shell-daemon-protocol.test.mjs（Node 20+，node:test + node:assert）
4. docs/shadow-auto/tasks/verify.md（说明怎么跑、期望输出）

### README.md 必须包含
- 一句话定位：shell 权限守护进程 + 虚拟屏，给 App 内 Agent 提供「不抢用户前台」的点击/输入/截图能力。
- 前置条件：Android 11+；adb 无线调试已连接（adb devices 显示 ..._adb-tls-connect._tcp）；已 push 类文件或用 scrcpy 3.x --new-display 做第 0 步验证（链接到 docs/shadow-auto-step0-verification.md）。
- 启动方式：app_process 命令行示例（classpath 指向 daemon dex/jar，--port 43110 --debug），以及 `adb forward tcp:43110 tcp:43110`。
- 协议速查表：方法名、params、返回值（tap/swipe/type/press_key/screenshot/ui_tree/display_list）、错误码表（-32601/-32602/-32001/-32002/-32003/-32004）。数据形状直接抄 docs/shadow-auto/spec.md。
- 两种传输模式：换行分隔 JSON 与 4 字节大端长度前缀分帧（说明首字节判定规则）。
- 一键验收：`make verify` 做三件事——gradle 单测（shelldaemon 包）、node 协议测试、打印 AC 覆盖对照表。
- 已知限制：FLAG_SECURE 应用黑帧；IME 需投到虚拟屏；ROM hidden flag 差异导致 degraded。

### Makefile
- target: verify / test-daemon / test-protocol / help。用 .PHONY。Windows 下用 gradlew.bat，检测到 sh 则用 gradlew。
- make verify = test-daemon + test-protocol + 打印 AC 覆盖表（S1 AC1.1-1.3 / S2 AC2.1-2.3 / S3 AC3.1-3.5 对应测试文件路径）。

### test/shell-daemon-protocol.test.mjs
这是**跨语言**协议契约测试：用 JS 独立实现长度前缀分帧器，验证与 Kotlin 实现字节兼容，不要启动 Java 进程（避免环境依赖）。至少 6 例：
1. 长度前缀帧构造（payload {"jsonrpc":"2.0","id":1,"method":"ping"} 的 4 字节头应为 00 00 00 28）；
2. 粘包：把两帧拼一起，分帧器按顺序切出两个 payload；
3. 半包：逐字节喂入也能切出完整帧；
4. 空 payload 长度 0 -> 返回空串 payload（并断言不会死循环）；
5. 负长度头（0xFF 0xFF 0xFF 0xFF 解成 -1）应当报错；
6. 超过 8MB 上限的头部应当报错（构造 header = 9 * 1024 * 1024，不实际分配 payload）。
另外加一例断言：Kotlin 端错误信封形状 {"jsonrpc":"2.0","id":X,"error":{"code":N,"message":"..."}} 的字段顺序无关紧要、但 code 必须是 spec 里那 6 个之一（用一个常量表校验）。

验收：`node --test test/shell-daemon-protocol.test.mjs` 全绿（你负责跑这个，不需要 gradle）。完成后回复：改了哪些文件、node 测试的 pass/fail 数、Makefile 的 target 列表。