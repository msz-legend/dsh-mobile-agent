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

# 2. 以 shell 权限拉起守护进程
adb shell "CLASSPATH=/data/local/tmp/dsh-shell-daemon.jar app_process /system/bin \
  com.dsh.mobilebridge.shelldaemon.ShellDaemonMain --port 43110 --debug"

# 3. 把设备端口转发到本机
adb forward tcp:43110 tcp:43110
```

启动参数：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--port N` | `43110` | 监听端口，仅绑定 `127.0.0.1` |
| `--proto N` | `1` | 支持的协议版本，客户端 `params.proto` 高于此值即拒绝 |
| `--max-connections N` | `8` | 并发连接上限，超出直接关闭新连接 |
| `--debug` | 关闭 | 打印 `shell-daemon:` 前缀日志 |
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

## PC 侧调用（Node）

手动三步等价于 `lib/shell-daemon.js` 的 `ensureShellDaemon()`：构建（可选）→ push → `app_process` 拉起 → `adb forward` → 轮询 ping。

```js
import { ensureShellDaemon, rpc } from './lib/shell-daemon.js'

const daemon = await ensureShellDaemon({
  serial: 'adb-5HCIT48PHU498T55-OKVLFQ._adb-tls-connect._tcp',
  androidDir: 'android',       // 用于定位 jar 产物
  port: 43110,
})

try {
  console.log(await rpc(daemon.port, 'display_list'))
  await rpc(daemon.port, 'tap', { x: 360, y: 365 })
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
