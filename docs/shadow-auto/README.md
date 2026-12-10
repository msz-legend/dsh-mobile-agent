# ShadowAuto shell-daemon（MVP）

**一句话定位**：以 shell 权限运行、自带虚拟屏的守护进程，给 App 内 Agent 提供「不抢用户前台」的点击 / 输入 / 截图能力。

守护进程由 `app_process` 拉起，只监听 `127.0.0.1:43110`，通过 JSON-RPC 2.0 暴露 `tap / swipe / type / press_key / screenshot / ui_tree / display_list` 七种能力；所有输入与截屏都落到守护自己创建的虚拟屏（displayId），用户主屏保持可用。

- 规格与验收标准：[spec.md](spec.md)
- 三刀竖切计划：[tasks.md](tasks.md)
- 第 0 步真机验证：[../shadow-auto-step0-verification.md](../shadow-auto-step0-verification.md)
- 一键验收说明：[tasks/verify.md](tasks/verify.md)
- 多机型复验记录（HONOR Android 10 / OPPO Android 17）：[verification-devices.md](verification-devices.md)

## 前置条件

1. **Android 11+**（`app_process` + `DisplayManager.createVirtualDisplay` + `MotionEvent.setDisplayId` 的最低要求）。
2. **adb 无线调试已连接**，`adb devices` 中能看到 TLS 传输：
   ```
   adb-5HCIT48PHU498T55-OKVLFQ._adb-tls-connect._tcp   device
   ```
   若未连接：开发者选项 → 无线调试 → 配对，然后 `adb connect <ip>:<port>`。
3. **设备侧已有 daemon 类文件**（`shell-daemon.jar` 或 daemon dex 已 push 到 `/data/local/tmp`）。
4. **建议先做第 0 步验证**：确认 ROM 支持虚拟副屏与 `--new-display`（scrcpy 3.x）：
   ```
   scrcpy --new-display=720x1600/420 --start-app=com.android.settings --display-ime-policy=local --no-audio
   ```
   结果与结论见 [docs/shadow-auto-step0-verification.md](../shadow-auto-step0-verification.md)。第 0 步不通过时，后续 `display_list` / `screenshot` 大概率会以 `-32004 rom_check_failed` 失败。

## 启动方式

```bash
# 0. 构建单文件 jar（产物：android/app/build/outputs/shell-daemon/dsh-shell-daemon.jar）
cd android && ./gradlew --offline :app:shellDaemonJar

# 1. 推送 daemon 产物
adb push app/build/outputs/shell-daemon/dsh-shell-daemon.jar /data/local/tmp/dsh-shell-daemon.jar

# 2. 生成鉴权 token（32-128 位小写 hex；由 PC 保存，手机侧只经指令 payload 收到）
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"

# 3. 以 shell 权限拉起守护进程（token 必填，否则 main() fail-closed 退出码 2）
TOKEN=<上一步的 hex>
adb shell "CLASSPATH=/data/local/tmp/dsh-shell-daemon.jar app_process /system/bin \
  com.dsh.mobilebridge.shelldaemon.ShellDaemonMain --port 43110 --token $TOKEN --log-requests"

# 4. 把设备端口转发到本机
adb forward tcp:43110 tcp:43110
```

启动参数：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--port N` | `43110` | 监听端口，仅绑定 `127.0.0.1` |
| `--proto N` | `1` | 支持的协议版本，客户端 `params.proto` 高于此值即拒绝 |
| `--max-connections N` | `8` | 并发连接上限，超出直接关闭新连接 |
| `--debug` | 关闭 | 打印 `shell-daemon:` 前缀日志 |
| `--token <hex>` | — | 鉴权密钥（32-128 位小写 hex）；与 `--allow-anonymous` 都没有时 **拒绝启动**（退出码 2） |
| `--allow-anonymous` | 关闭 | 显式关闭鉴权（仅调试用，等于本机任意进程可注入/截屏） |
| `--log-requests` | 关闭 | 每个 RPC 打印一行 `shell-daemon: rpc <method> -> <ok|error>`（不落参数，避免泄漏输入内容） |
| `--idle-timeout-ms N` | `30000` | 连接空闲超时；`0` 表示不限（默认值防止半开连接长期占位） |
| `--help` / `-h` | — | 打印用法后退出 |

> `app_process` 启动后进程会阻塞在 accept 循环中；用 `Ctrl+C` 或结束 adb shell 会话即可停止。守护进程不监听局域网地址。

## 协议速查

传输：JSON-RPC 2.0 单对象请求（不支持批量）。每个请求的 `params` 都可带 `displayId?`；缺省时回落到默认虚拟屏（懒创建 `720x1600/420`）。成功结果一律 `{ok:true,...}`，失败返回错误信封。

### 方法表

| 方法 | params | 成功返回 |
|---|---|---|
| `ping` | `{proto?}` | `{pong:true, proto:1}` |
| `tap` | `{x:number, y:number, displayId?}` | `{ok:true, displayId:int}` |
| `swipe` | `{x1,y1,x2,y2:number, durationMs?:int=200, displayId?}` | `{ok:true, displayId:int, steps:int}` |
| `type` | `{text:string, displayId?}` | `{ok:true, fallback:0\|1\|2, chars:int}` |
| `press_key` | `{key:string, displayId?}` | `{ok:true, keyCode:int}` |
| `screenshot` | `{displayId?}` | `{ok:true, format:"png", width:int, height:int, bytes:int, dataBase64:string}` |
| `ui_tree` | `{displayId?}` | `{ok:true, nodes:[...], count:int}` |
| `display_list` | 无 | `{ok:true, displays:[{id,width,height,dpi,flags,degraded}]}` |

`swipe` 的 `durationMs` 允许 `0..2000`；`type` 的 `fallback` 层级：`0` = KeyCharacterMap 合成按键，`1` = 剪贴板粘贴，`2` = 逐字符 keyevent。`ui_tree` 在 MVP 中没有 AccessibilityService，通常返回空数组（`count:0`），不会报错。

请求 / 响应示例：

```json
{"jsonrpc":"2.0","id":1,"method":"tap","params":{"displayId":3,"x":100,"y":200}}
{"jsonrpc":"2.0","id":1,"result":{"ok":true,"displayId":3}}

{"jsonrpc":"2.0","id":2,"method":"screenshot","params":{"displayId":3}}
{"jsonrpc":"2.0","id":2,"result":{"ok":true,"format":"png","width":720,"height":1600,"bytes":12345,"dataBase64":"iVBORw0..."}}
```

### 错误码

| code | 名称 | 场景 |
|---|---|---|
| `-32601` | `method_not_found` | 未知方法 |
| `-32602` | `invalid_params` | 参数缺失 / 类型错误 / 数值越界 |
| `-32001` | `protocol_unsupported` | 客户端 `proto` 高于守护支持版本 |
| `-32002` | `unknown_key` | `press_key` 未知键名 |
| `-32003` | `display_error` | 虚拟屏查询失败或输入注入失败 |
| `-32004` | `rom_check_failed` | hidden flags 与基础 flags 均创建失败 |

错误信封固定形状（字段顺序不保证，客户端按字段名解析即可）：

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32002,"message":"unknown_key","data":{}}}
```

`data` 为可选字段：`protocol_unsupported` 带 `{supported,requested}`，`method_not_found` 带 `{available:[...]}`，`rom_check_failed` 带 `{fingerprint:"..."}`。

## 两种传输模式

守护进程在连接建立时读取**第一个字节**决定模式：

| 首字节 | 模式 | 适用场景 |
|---|---|---|
| `0x7B`（`{`） | **换行分隔 JSON**：每条请求一行，响应一行 | `nc` / `curl` / 手工调试 |
| 其它 | **4 字节大端长度前缀分帧**：`[len:u32be][payload:utf8 json]` | 生产路径，二进制安全 |

长度前缀模式约束：

- 头部 4 字节无符号大端整数，`0x00000000` 表示空载荷（合法）；
- 载荷上限 8MB（`8388608`），超限视为协议错误；
- 响应使用与请求相同的模式写回；通知（无 `id`）不回包；
- 分帧器允许半包 / 粘包，按顺序切帧（契约测试见 `test/shell-daemon-protocol.test.mjs`）。

手工联调示例（换行模式）：

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"ping"}\n' | nc 127.0.0.1 43110
```

## 鉴权（HMAC-SHA256 握手，可选开启）

`--token` 模式下，任何 RPC 之前必须先在同一连接上完成两段握手（帧格式与正常 RPC 相同）：

1. client → `hello` `{nonce: 16-64 位 hex}`；
2. server → `{scheme:'hmac-sha256', nonce: 32 位 hex(serverNonce), proof: HMAC(key=token, "s|"+serverNonce+"|"+clientNonce)}`；
3. client 校验 server proof（防本机冒名监听）→ `auth` `{proof: HMAC(key=token, "c|"+clientNonce+"|"+serverNonce)}`；
4. server → `{ok:true, proto:1}`，此后连接进入 OPEN 态。

约束：握手完成前调用其它方法 → `-32005 auth_required`；proof 不匹配 → `-32006 auth_failed` 且服务端立即关闭连接。两个实现的编码用固定 KAT 钉死（Node `test/shell-daemon.test.mjs` 与 Kotlin `DaemonAuthTest.proofMatchesCrossLanguageKnownAnswerVectors` 断言同一组向量），任一侧改动都会立刻失败。

token 的流转：PC 生成 → `--token` 传给设备守护 → PC 侧 `rpc()` 用 `options.token` 握手；手机 App 侧由指令 payload 的 `authToken` 字段带给 `InstructionExecutor.executeShellRpc`，再透传给 `ShellDaemonBridge.call(method, params, authToken)`。
## PC 侧调用（Node）

> 手工跑任何脚本前，先确认 token 一致：守护用 `--token X` 启动，脚本就必须 `--token X`（或 `DSH_DAEMON_TOKEN=X`）；token 不一致会得到 `-32006 auth_failed` 并断连。

手动三步等价于 `lib/shell-daemon.js` 的 `ensureShellDaemon()`：构建（可选）→ push → `app_process` 拉起 → `adb forward` → 轮询 ping。

```js
import { ensureShellDaemon, rpc } from './lib/shell-daemon.js'

const daemon = await ensureShellDaemon({
  serial: 'adb-5HCIT48PHU498T55-OKVLFQ._adb-tls-connect._tcp',
  androidDir: 'android',       // 用于定位 jar 产物
  port: 43110,
  token,                        // 省略则自动生成；handle.token 是最终生效值，必须留存复用
})

try {
  console.log(await rpc(daemon.port, 'display_list', undefined, { token: daemon.token }))
  await rpc(daemon.port, 'tap', { x: 360, y: 365 }, { token: daemon.token })
} finally {
  await daemon.stop()          // 撤 forward + pkill 守护
}
```

约定：`ensureShellDaemon` 默认**不构建**（`build:false`），jar 缺失时抛 `DaemonError('jar')` 并提示 `:app:shellDaemonJar`；`rpc()` 一请求一短连接，`error` 信封转成 `DaemonError('rpc')` 并保留原始 `code`。

正确调用顺序（顺序错了会得到 `-32003 display_error`）：

1. **建屏**：第一次 `screenshot` / `tap` 会懒创建虚拟屏（此时屏上无窗口，`screenshot` 可能仍报 `display_error`，属正常）；
2. **查屏**：`display_list` 拿到 `id`；
3. **落应用**：`am start` 后 `am display move-stack <stackId|taskId> <displayId>` 把目标 App 迁到该屏；
4. **再注入**：此后 `tap / type / press_key / swipe / screenshot` 才稳定成功。

真机实测（HONOR，`lib/shell-daemon.js` 全链路）：

```
[log] push android\app\build\outputs\shell-daemon\dsh-shell-daemon.jar
[log] start daemon on port 43112
[log] daemon ready (proto 1, 2 ping)
display_list: {"ok":true,"displays":[{"id":4,"width":720,"height":1600,"dpi":420,"flags":75,"degraded":false}]}
tap:    {"ok":true,"displayId":4}
type:   {"ok":true,"fallback":0,"chars":4}
shot:   720x1600 24288B
back:   {"ok":true,"keyCode":4}
swipe:  {"ok":true,"steps":19,"displayId":4}
```

调试单发一条请求：

```bash
node test/manual/daemon-call.mjs 43110 display_list
node test/manual/daemon-call.mjs 43110 tap '{"x":360,"y":365}'

# 守护带 --token 时：--token 或环境变量 DSH_DAEMON_TOKEN 二选一
node test/manual/daemon-call.mjs 43110 ping --token <hex>
DSH_DAEMON_TOKEN=<hex> node test/manual/daemon-smoke.mjs 43111
```

## PC 侧存活看门狗（掉线自愈）

`app_process` 守护的已知风险是**无声消失**：ColorOS 等 ROM 的后台管控会在设备休眠或长时间运行后杀掉 uid 2000 的子进程，此时 `adb forward` 还在但端口 `ECONNREFUSED`（OPPO / Android 17 上实测过）。`lib/daemon-watchdog.js` 把「探活 → 重启 → 复测」收成一个 supervisor，手工脚本与后续网关共用：

```js
import { createDaemonSupervisor } from './lib/daemon-watchdog.js'

const supervisor = createDaemonSupervisor({
  serial: 'adb-5HCIT48PHU498T55-OKVLFQ._adb-tls-connect._tcp',
  port: 43110,
  build: false,          // 重启时是否先构建 jar
  logger: (line) => console.log('[watchdog]', line),
})

const result = await supervisor.ensureAlive()
// result: {alive, restarted, proto, error?}；token 跨重启固定复用（supervisor.token）
supervisor.startPolling(15000)   // 每 15s 探活一次，挂了就自动 ensureShellDaemon 重建
// ...用 supervisor.token 走 rpc...
await supervisor.stop()          // 只代管自己拉起的守护；外部已启动的不动
```

单飞：并发调用 `ensureAlive()` 共享同一次恢复流程，不会出现两个 adb push 互相踩。轮询用 `setTimeout` 链并 `unref`，不会吊住进程退出。

等价 CLI（手工验收推荐先跑它，再跑 `device-verify.mjs`）：

```bash
node test/manual/daemon-ensure.mjs --serial <serial> --port 43110 --interval 15000
# 输出：daemon ready port=43110 proto=1 token=<hex> restarted=false
# Ctrl-C 默认不杀守护（保留 forward 供后续脚本用）；--stop-on-exit 才撤 forward + pkill

node test/manual/device-verify.mjs --serial <serial> --port 43110 --token <上面的 hex> --stay-awake
```

真机五件套一键复验（唤醒 → 启动应用 → 迁移到虚拟屏 → tap / type / press_key / swipe / screenshot，截图落 `.tmp-device-verify/`）：

```bash
node test/manual/device-verify.mjs --serial 192.168.0.111:39169 --port 43111 --stay-awake
```

脚本每一步打印 `PASS/FAIL` 与原始响应，任一步失败即以非 0 退出；`--app` 可换目标 Activity，`--out` 换截图目录。

## 一键验收

```bash
make verify
```

依次做四件事：

1. `make test-daemon`：`gradlew --offline :app:testDebugUnitTest --tests "com.dsh.mobilebridge.shelldaemon.*"`；
2. `make test-protocol`：`node --test test/shell-daemon-protocol.test.mjs`；
3. `make test-shell-daemon`：`node --test test/shell-daemon.test.mjs`（PC 侧生命周期模块，17 例）；
4. `make ac-table`：打印 S1/S2/S3 的 AC 与测试文件对照表。

独立运行：

```bash
cd android && ./gradlew --offline :app:testDebugUnitTest --tests "com.dsh.mobilebridge.shelldaemon.*" --console=plain
node --test test/shell-daemon-protocol.test.mjs test/shell-daemon.test.mjs
```

详细期望输出与故障排查见 [tasks/verify.md](tasks/verify.md)。

### AC 覆盖对照

| 故事 | AC | 测试文件 |
|---|---|---|
| S1 启动与协议 | AC1.1-1.3 | `ShellDaemonServerTest.kt`、`JsonRpcProtocolTest.kt` |
| S2 虚拟屏 | AC2.1-2.3 | `VirtualDisplayManagerTest.kt`、`PngSizeTest.kt` |
| S3 五件套 | AC3.1-3.5 | `InputInjectorTest.kt`、`GestureMathTest.kt`、`KeyMappingTest.kt`、`TextInjectionTest.kt`、`ScreenServiceTest.kt` |
| 跨语言线格式 | — | `test/shell-daemon-protocol.test.mjs` |
| PC 侧生命周期 | — | `test/shell-daemon.test.mjs`（`lib/shell-daemon.js`） |

Kotlin 测试均位于 `android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/`。

## App 自启守护（不依赖 PC adb）

守护进程通常由 PC 侧 `adb shell` 拉起；本机 App 也可以自己完成「配对/连接 → 拉起 → 探活」，适合「手机单独跑 Agent、PC 只做展示」的场景。两种模式：

- **TLS 配对模式**（Android 11+「无线调试」）：App 内做 SPAKE2 配对 + mDNS TLS 连接，全程不需要 PC；
- **明文 TCP 模式（legacy）**（Android 10 及以下，如 HONOR KKG-AN00 / EMUI 10——开发者选项里根本没有「无线调试」条目）：PC 先执行一次 `adb tcpip 5555`，App 里地址填 `127.0.0.1:5555`、配对码留空。首次连接手机会弹「允许 USB 调试」，勾选「始终允许」后密钥落进 `adb_keys`，之后重启/重连都静默。

**前置**：`/data/local/tmp/dsh-shell-daemon.jar` 已存在（首次仍要 PC 推一次：`make daemon-jar` + `adb push`）。

**操作**：

1. TLS 模式：开发者选项 → 无线调试 → **使用配对码配对设备**，记下对话框给出的 `IP:端口` 和 6 位配对码（对话框关闭即失效）；legacy 模式：PC 执行 `adb tcpip 5555` 后设备保持充电/亮屏即可；
2. App → 设备画像 → **无线调试自启守护**，填入地址、配对码（legacy 留空）、daemon 端口（默认 43110），点「开始自启」；
3. 成功提示 `守护已就绪（127.0.0.1:<端口>）` + token，token 已加密保存（EncryptedSharedPreferences），下次自启复用。

**内部流程**（`android/.../wireless/`，纯逻辑全部有 JVM 单测）：

```
SelfStartFlow.run()
  → PairingInput.parseEndpoint / isPairingCode 校验（拒绝 IPv6、空白、shell 元字符）
  → LibAdbTransport.pair()      SPAKE2 + TLS（libadb-android 3.1.1，证书由 AdbIdentityStore 生成并持久化）
  → LibAdbTransport.connect() / connectLegacy()
                                TLS: AdbMdns._adb-tls-connect._tcp；legacy: connect("127.0.0.1", 5555) 等授权弹窗（60s 超时）
  → launchDaemon()              openStream("shell,v2,raw:setsid sh -c 'CLASSPATH=... app_process /system/bin ... --port N --token <hex> </dev/null >/dev/null 2>&1' &")
  → probeDaemon()               ShellDaemonClient(port, token).handshake() 轮询 15 次 × 600ms
```

两个用真机踩出来的硬结论（改动前务必读）：

- **shell 服务必须用 `shell,v2,raw:` 前缀**。libadb 默认的 v1 服务（`shell:`）在 EMUI 10 的 adbd 上有个致命差异：sh 主进程一退出，adbd 立刻回收整个进程组——实测拉起命令返回后 **16ms** 守护进程就被杀（setsid/nohup 都来不及脱离），且无 crash 记录。PC adb CLI 一直用的就是 v2，所以同款命令 PC 拉得活、App 拉不活。v2 下 CLSE 不再回收进程树。
- **拉起命令用 `setsid sh -c '…' &` 而不是 nohup**：确保守护脱离 adbd 的会话与进程组，双保险。
- **EMUI 10 没有 BouncyCastle**：libadb 的证书生成会抛 `NoClassDefFoundError`（`org.bouncycastle.asn1.x500.X500Name`）。`AdbIdentityStore` 检测 BC 不可用时降级为 RSA 密钥对 + `PublicKeyOnlyCertificate` 占位证书——明文 TCP 只用到公钥，不受影响；TLS 配对模式在这类 ROM 上本来就不可用（无无线调试）。

**PC 侧如何用这个守护**：token 只在手机里，PC 端 `shell_rpc` 的参数写 `authToken: "@local"`，由 App 的 `ShellDaemonBridge.localTokenProvider` 换成自己保存的 token。

```json
{ "tool": "shell_rpc", "payload": { "method": "tap", "params": { "x": 360, "y": 674 }, "authToken": "@local" } }
```

**限制**：

- 仍需 PC 把 jar 推到 `/data/local/tmp`（一次性）；
- 从电脑访问守护仍要 `adb forward tcp:<port> tcp:<port>`（守护只绑 `127.0.0.1`，这是安全边界，不要为了省 forward 改成绑 `0.0.0.0`）；
- 设备重启后无线调试默认关闭，需要重新开启并再点一次「开始自启」（未做开机自启，因为重启后无线调试不可用）；legacy 模式同理，重启后 adbd 回到 USB-only，需 PC 再 `adb tcpip 5555` 一次；
- `AbsAdbConnectionManager.close()` 会 `destroy()` 私钥，所以每次自启都用新载入的 identity 实例，不能复用缓存。

**HONOR KKG-AN00（EMUI 10）实测（2026-12-10，USB + `adb tcpip 5555`）**：App 自启守护 43114，pid 由 App 经 libadb 拉起，无授权弹窗（key 已持久化），UI 显示 `守护已就绪（127.0.0.1:43114）`；PC `adb forward tcp:43163 tcp:43114` 后 `ping` 返回 `{"pong":true,"proto":1}`、`screenshot` 返回 720x1600 PNG（握手日志 `handshake ok (hmac-sha256)`）。证据：[evidence/honor-selfstart.png](evidence/honor-selfstart.png)、UI 截图见 verification-devices.md。

## 视觉闭环演示（看图 → 注入 → 用帧哈希验收）

`test/manual/demo-vision-loop.mjs` 把「模型看图决策」拆成两步，避免在脚本里硬编码坐标：

```bash
# 1) 起守护 + 唤醒 + 启动设置 + 迁虚拟屏 + 截首帧
node test/manual/demo-vision-loop.mjs prepare --serial <serial> --port 43162 --start
# 2) 打开 evidence/vision-loop/vision-01-start.png，读出目标（例如「电池」条目 y≈674）
node test/manual/demo-vision-loop.mjs apply --port 43162 --token <hex> --tap 360,674
node test/manual/demo-vision-loop.mjs apply --port 43162 --token <hex> --swipe 360,1300,360,700 --tag vision-03-swiped
node test/manual/demo-vision-loop.mjs apply --port 43162 --token <hex> --key BACK --tag vision-04-back
```

每次 `apply` 都返回 `frame <before> -> <after>`；只有哈希真的变了才算注入落地（RPC 返回 `ok` 不代表事件到达窗口）。

**HONOR（Android 10，720x1600）实测**：

| 动作 | 帧哈希 | 画面确认 |
|---|---|---|
| prepare（设置首页） | `11c56af4439b4320` | 搜索框 + 应用和服务/电池/存储… |
| tap(360,674) | `11c56af4…` → `78c7ade4…` | 电池页：100% / 电池已充满 / 性能模式… |
| swipe(360,1300→700) | `78c7ade4…` → `a6bbfe93…` | 滚出「电量百分比显示方式」「更多电池设置」 |
| key BACK | `…` → `11c56af4439b4320` | 回到设置首页（与首帧哈希一致，证明是回退而非重绘） |

证据图在 [evidence/vision-loop/](evidence/vision-loop/)，每步一张 PNG。

## 已知限制

- **FLAG_SECURE 应用黑帧**：`screenshot` 对设置了 `FLAG_SECURE` 的窗口只能拿到黑帧或空帧；这是系统安全策略，无 root / LSPosed 时无法绕过。
- **IME 必须投到虚拟屏**：输入法窗口需随虚拟屏落位（第 0 步的 `--display-ime-policy=local` 只能验证参数被接受）。若 IME 仍留在主屏，`type` 会按 `fallback` 逐级降级，最终可能只注入部分 ASCII。
- **ROM hidden flag 差异导致 degraded**：部分 ROM 裁剪了 `VIRTUAL_DISPLAY_FLAG_TRUSTED / OWN_FOCUS / PUBLIC` 等 hidden 常量，守护会降级到基础 flags，并在 `display_list` 结果里标 `degraded:true`；降级屏的触摸焦点与截屏行为可能不完整。
- **MVP 无 AccessibilityService**：`ui_tree` 返回空数组是预期行为，不是故障。
- **单虚拟屏**：多屏并发调度、H.264 推流、root 档不在本期范围（见 spec.md 的 Non-goals）。
- **主屏熄屏时虚拟屏不出帧**：主屏进入 Doze/熄屏后虚拟屏的 Surface 停止合成，`screenshot` 会返回 `display_error`。调用前先 `adb shell input keyevent KEYCODE_WAKEUP` 并 `wm dismiss-keyguard`（守护侧不做自动唤醒，避免意外点亮用户的屏）。
- **点击后立即截图会拿到旧帧**：注入事件到合成完成之间有一帧以上延迟（入场动画更久），冒烟脚本统一 `await sleep(800)` 再截图；自动化脚本请按「注入→等待→取证」顺序编排。
- **应用落屏要用 `am display move-stack`**：`am start --display <id>` 在多数 ROM 上被 `SafeActivityOptions` 拒绝（`SecurityException: launchDisplayId`）。可行路径是先把应用启动在主屏，再用 `adb shell am display move-stack <id> <displayId>` 迁移。注意 `<id>` 的含义随版本变化：Android 10（HONOR）要 **stackId**（`StackId=`，通常 1），Android 13+（OPPO ColorOS 17）要 **taskId**；传错会报 `Unknown stackId=<n>`，已在目标屏时会报 `Trying to move stack ... to its current displayId`（幂等成功）。`test/manual/device-verify.mjs` 自动先试 taskId、再退回 stackId。
- **注入时间戳必须 `SystemClock.uptimeMillis()`**：用 epoch 毫秒会让 InputDispatcher 把该值记成注入设备的「上次按下时间」，之后所有正常事件（包括原生 `adb shell input`）都被判 `Down time went backwards` 而丢弃，且毒化状态跨进程重启保持，只能重启设备清除。守护已固定用 uptime，不要改回 `currentTimeMillis`。
- **Android 17 / ColorOS 17 的 hidden 签名变化**：该版本 `DisplayManagerGlobal.createVirtualDisplay` 只剩 `(Context, MediaProjection, VirtualDisplayConfig, VirtualDisplay.Callback, Executor)` 五参重载，旧 11 参已移除；守护按「五参 VirtualDisplayConfig → 旧 11 参 → 公开 API」三级顺序反射，前两级都不可用时公开 API 会因包名不匹配被 system_server 拒绝（此时 `display_list` 报 `-32004`，日志含 `hidden signature unavailable`）。
