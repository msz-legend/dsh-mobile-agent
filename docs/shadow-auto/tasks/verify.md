# shell-daemon 一键验收说明（make verify）

> 配套文档：[README.md](../README.md) · 规格 [spec.md](../spec.md)

本页说明如何在本机跑完 ShadowAuto shell-daemon MVP 的自动验收，以及正常 / 异常输出分别长什么样。`make verify` 不接触真机，只跑纯 JVM 单测与 Node 协议契约测试；真机验证见第 0 步文档。

## 前置条件

| 依赖 | 版本 / 要求 |
|---|---|
| JDK | 17+（能运行 Android Gradle 构建即可） |
| Android SDK | 已配置 `ANDROID_HOME` / `local.properties`，且离线依赖已缓存 |
| Node.js | **20+**（使用内置 `node:test`，无需安装依赖） |
| GNU Make | Windows 可用 Git Bash / MSYS2 / WSL 提供的 `make` |
| Gradle | 仓库自带 `android/gradlew`，无需全局安装 |

> Windows 下 Makefile 会自动选择 `gradlew.bat`；检测到 `sh`（Git Bash / WSL）时改用 `./gradlew`。

## 跑法

在**仓库根目录**执行：

```bash
make verify
```

等价于依次执行：

```bash
make test-daemon
make test-protocol
make test-shell-daemon
make ac-table
```

也可以只跑其中一项：

```bash
make test-daemon        # Kotlin shelldaemon 包单测
make test-protocol      # Node 跨语言线格式契约测试
make test-shell-daemon  # PC 侧生命周期模块（lib/shell-daemon.js）单测
make ac-table        # 只打印 AC 覆盖表
make help            # 查看所有 target
```

不用 make 时：

```bash
cd android && ./gradlew --offline :app:testDebugUnitTest --tests "com.dsh.mobilebridge.shelldaemon.*" --console=plain
node --test test/shell-daemon-protocol.test.mjs test/shell-daemon.test.mjs
```

## 期望输出

### 1. `make test-daemon`

末尾应看到：

```
BUILD SUCCESSFUL in ...
```

以及 Gradle 报告的单测数量（`tests` 全通过、`failures 0`）。测试类均在
`android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/`：

- `ShellDaemonServerTest`：长度前缀 / 换行两种模式的 ping 往返、粘包独立应答、连接上限；
- `JsonRpcProtocolTest`：ping、proto 协商、未知方法、解析错误、通知不回包、分帧；
- `VirtualDisplayManagerTest` / `PngSizeTest`：虚拟屏创建、hidden flag 降级、PNG 头解析；
- `InputInjectorTest` / `GestureMathTest`：tap/swipe/press_key 注入与轨迹；
- `KeyMappingTest` / `TextInjectionTest`：键名映射、三级文本注入降级；
- `ScreenServiceTest`：截图 base64、非 PNG / 超大图 / 空 UI 树容错。

若输出 `> Task :app:testDebugUnitTest FAILED`，向上翻到第一个 `FAILED` 用例与断言消息即可定位。

### 2. `make test-protocol`

终局统计应为：

```
ℹ tests 8
ℹ pass 8
ℹ fail 0
```

覆盖：长度前缀头（`00 00 00 28`）、粘包、逐字节半包、空载荷（长度 0，不死循环）、负长度头报错、9MB 超限头报错，以及错误信封字段顺序无关 + 仅接受 spec 的 6 个错误码。

### 3. `make test-shell-daemon`

终局统计应为：

```
ℹ tests 17
ℹ pass 17
ℹ fail 0
```

覆盖 `lib/shell-daemon.js` 的四组行为：分帧往返/半包/超限；`rpc()` 的成功、错误信封、超时、不可达；`adb` / `gradlew` 命令序列（push、app_process 拉起、forward、pkill、killall 回退、构建失败）；`waitForDaemon` 重试与 `ensureShellDaemon` 的编排及 `stop()` 清理顺序。

### 4. `make ac-table`

打印类似：

```
ShadowAuto shell-daemon AC 覆盖:
S1 AC1.1-1.3 JSON-RPC 启动/协议协商/错误信封:
  android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/ShellDaemonServerTest.kt
  ...
S3 AC3.1-3.5 注入/文本/按键/截屏/统一错误:
  ...
跨语言线格式:
  test/shell-daemon-protocol.test.mjs
```

与 README 里的「AC 覆盖对照」表一致。

## 常见问题

### `Timeout waiting to lock ...`

其它并行会话正在构建同一个 Gradle 工程。等待 60 秒后重试，最多 4 次；不要删除 `android/.gradle` 锁目录。

```bash
sleep 60
make verify
```

### `Invalid or corrupt jarfile gradle-wrapper.jar` / 无法下载依赖

确认使用 `--offline` 且本机已有依赖缓存；首次验收需先在联网环境跑一次 `:app:testDebugUnitTest` 预热。不要为了绕过网络问题引入新依赖。

### `make` 不存在（Windows）

用 Git Bash / MSYS2 安装 `make`，或直接执行上文的等价命令。PowerShell 下没有 make 时，Gradle 与 Node 两条命令可分别运行。

### `node --test` 报 `test is not defined`

Node 版本低于 20。升级到 Node 20+ 后重跑；本项目不引入任何测试框架依赖。

### 单测撞上 `java.lang.RuntimeException: Stub!`

说明纯逻辑代码里引入了 `android.*`。本 MVP 约定：framework 交互只经 `Contracts.kt` 接口，真机实现单独放在 `*Android*.kt`，且不在单测里实例化。验收报告出现 `Stub!` 即视为回归，需修实现而不是跳过测试。

## 执行记录（2026-12-09，Windows + Node v25.2.1）

本机未安装 GNU Make（`make: 术语 'make' 不会被识别`），按上文「不用 make 时」的等价命令执行：

| 项 | 命令 | 结果 |
|---|---|---|
| Kotlin 单测 | `cd android && .\gradlew.bat --offline :app:testDebugUnitTest --tests "com.dsh.mobilebridge.shelldaemon.*" --console=plain` | `BUILD SUCCESSFUL`，11 个测试类 86 例全过 |
| Node 契约 + 生命周期 | `node --test "test/*.test.mjs"` | `tests 212 / pass 212 / fail 0`（其中协议 8 例、生命周期 17 例） |
| jar 产物 | `:app:shellDaemonJar` | `BUILD SUCCESSFUL`，产物 629040 bytes |
| 真机 | `node test/manual/device-verify.mjs --serial <serial> --port <fwd> --stay-awake` | HONOR 14 步全 PASS（详见 [verification-devices.md](../verification-devices.md)） |

结论：AC1.x / AC2.x / AC3.x 的自动判据全部满足；真机侧 HONOR（Android 10）已全通，OPPO（Android 17）见复验记录。

## 验收通过判据

- `make verify` 返回码为 `0`；
- Gradle 输出 `BUILD SUCCESSFUL`，`failures 0`；
- Node 契约测试输出 `pass 8 / fail 0`，PC 侧生命周期输出 `pass 17 / fail 0`；
- AC 对照表完整打印（S1/S2/S3 + 跨语言线格式）。
