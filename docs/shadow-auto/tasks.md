# 三刀竖切（每刀 15 分钟可跑）

| 刀 | 内容 | 通路 | AC | 优先 |
|---|---|---|---|---|
| 1 | JSON-RPC 骨架：ShellDaemonMain + JsonRpcServer（ServerSocket 单线程 + 线程池）+ ping/proto 协商 + 错误信封 | 真机 app_process → 43110 → adb forward → curl 可 ping | AC1.1-1.3, AC3.5 | must |
| 2 | 注入五件套：InputInjector(tap/swipe/type/press_key) + VirtualDisplayManager(create/list/降级) | ping→tap→screenshot 全链路真机可演示 | AC2.1-2.3, AC3.1-3.4 | must |
| 3 | App 桥接：ShellDaemonBridge.kt（App 内连 127.0.0.1:43110，WS 消息→守护路由，重连退避） | 网关 WS 指令 → App → 守护 → 虚拟屏 | 复用 A3 拓扑 | nice（刀2 后看余量） |

每刀 = 失败测试(红) → 实现(绿) → 读 diff → commit。
刀1/刀2 的 Kotlin 单测用 JUnit + Robolectric-free 纯逻辑测试（JSON 解析、错误码、键名映射、协议协商），framework 交互（ServerSocket/MotionEvent）用接口抽象 + fake 实现，保证 JVM 单测可跑。
