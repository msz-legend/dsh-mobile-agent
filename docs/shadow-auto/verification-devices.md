# ShadowAuto 多机型复验记录（HONOR Android 10 / OPPO Android 17）

> 本记录对应 `docs/shadow-auto/README.md` 的五件套（tap / swipe / type / press_key / screenshot），
> 目的是证明「同一份 `dsh-shell-daemon.jar` 在不同 ROM 与 Android 版本上可用」，并把适配点固化成代码。

## 1. 设备矩阵

| 设备 | 型号 | Android | SDK | ROM | 角色 |
|---|---|---|---|---|---|
| HONOR | KKG-AN00（X10 Max） | 10 | 29 | EMUI/Magic | 基线机型（minSdk 下限对照） |
| OPPO | PKB110 | 17 | 37 | ColorOS V17.0.0 | 目标机型（hidden API 变更对照） |

## 2. 适配点（由真机排障反推，已落代码）

### 2.1 虚拟屏创建：三级反射顺序

`android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/AndroidDisplayBackend.kt`

| 级别 | 签名 | 适用 | 失败现象 |
|---|---|---|---|
| ① VirtualDisplayConfig（Android 14+/17） | `DisplayManagerGlobal.createVirtualDisplay(Context, MediaProjection, VirtualDisplayConfig, VirtualDisplay.Callback, Executor)` | OPPO Android 17 / 新 AOSP | 方法不存在时反射拿不到 |
| ② 旧 11 参 | `createVirtualDisplay(Context, MediaProjection, String name, int w, int h, int dpi, Surface, int flags, VirtualDisplay.Callback, Handler, String uniqueId)` | Android 10-13 | 新系统已移除该方法 |
| ③ 公开 API | `DisplayManager.createVirtualDisplay(...)` | 兜底 | `SecurityException: packageName must match the owner uid`（公开 API 内部用包名 `android` 的 ContextImpl，而调用 uid 是 shell 2000） |

关键点：即使走 ③，也必须把 `ShellPackageContext`（`getPackageName()/getOpPackageName()` 返回 `com.android.shell`）传进去；否则 system_server 的 `validatePackageName(uid, pkg)` 一定拒。

### 2.2 触摸注入：source 与时间戳

`InputInjector.kt` / `AndroidInputBackend.kt` / `DaemonWiring.kt`

- `MotionEvent.obtain` 必须用 12 参公开重载，并显式 `event.source = InputDevice.SOURCE_TOUCHSCREEN`；用 5 参重载会得到 `SOURCE_UNKNOWN`，InputDispatcher 不当触摸派发（返回 true 但不落地）。
- 注入模式必须 `INJECT_MODE_WAIT_FOR_FINISH = 1`；`MODE_ASYNC(0)` 在 HONOR 上返回 true 但不落地。
- **时间戳必须 `SystemClock.uptimeMillis()`**。用 epoch 毫秒会把 `InputDispatcher` 里该注入设备的 last-down 时间推到 1.79×10^18 ns，之后所有正常 uptime 事件都被判 `Down time went backwards` 而丢弃；毒化状态跨进程重启保持，**只能重启设备**清除（HONOR 与 OPPO 各重启一次才恢复）。

### 2.3 应用落屏

`am start --display <id>` 在 HONOR/OPPO 上都被 `SafeActivityOptions` 拒绝（`SecurityException: launchDisplayId`）。可行路径：

```powershell
adb -s <serial> shell am start -a android.settings.SETTINGS
# 取 taskId（dumpsys activity activities 里 Settings 的 Task 行）
adb -s <serial> shell am display move-stack <taskId> <displayId>
```

### 2.4 脚本侧解析与幂等判定（`test/manual/device-verify.mjs`）

真机排障中踩到的三类「版本方言」，已全部固化进脚本：

| 差异点 | Android 10（HONOR） | Android 17（OPPO） | 处理 |
|---|---|---|---|
| Task 行格式 | `TaskRecord{...}` | `Task{...}` | 正则 `Task(?:Record)?\{...\}` |
| 亲和名 A= | `A=com.android.settings` | `A=1000:com.android.settings.root`（uid 前缀 + `.root` 派生名） | 去掉 `uid:` 前缀后先按包名精确匹配，再退到 `<pkg>.` 前缀匹配 |
| move-stack 已在目标屏 | `Trying to move stack ... to its current displayId` | `Trying to move rootTask=Task{...} to its current taskDisplayArea=...` | 统一按 `/to its current/` 判幂等成功 |

另外 Android 10 的 `am display move-stack` 吃 **stackId**、Android 13+ 吃 **taskId**：脚本先传 taskId，输出含 `Unknown stackId` 时退回 `StackId=` 字段。

### 2.5 验收判据：必须用帧哈希，不能信 RPC 的 ok

注入类接口返回 `{"ok":true}` 只代表 `InputManager.injectInputEvent` 没抛异常，**不代表事件被派发落地**。OPPO 上实测到过典型假阳性：14 步全 PASS，但 tap 后画面完全没动（`InputDispatcher` 日志 `Waiting for window because NO_WINDOW`，Settings 任务已不在该屏）。因此脚本在 tap / type 前后各做一次 `screenshot` 并比对 SHA-256，**画面未变即判 FAIL**；swipe 只记录帧变化（内容已在顶部时不必然变化），不据此判失败。

## 3. HONOR KKG-AN00（Android 10 / SDK 29）：全通

| 方法 | 请求 | 结果 |
|---|---|---|
| `display_list` | — | `{"id":4,"width":720,"height":1600,"dpi":420,"flags":75,"degraded":false}` |
| `screenshot` | `{"displayId":4}` | PNG 720x1600，98296 bytes，肉眼确认 Settings 首页 |
| `tap` | `{"x":360,"y":365}` | 打开 Settings 搜索页 |
| `type` | `{"text":"wifi"}` | `{"ok":true,"fallback":0,"chars":4}`，结果过滤出 WLAN |
| `press_key` | BACK(4)、DPAD_DOWN(20) | 均生效 |
| `swipe` | `{x1:360,y1:1300,x2:360,y2:700,durationMs:300}` | `{"ok":true,"steps":19,"displayId":4}` |
| `ui_tree` | — | `[]`（MVP 无 AccessibilityService，预期） |

一键脚本复验（`node test/manual/device-verify.mjs --serial YXDBB20902201027 --port 43110 --stay-awake`）14 步全 PASS，截图落 `.tmp-device-verify-honor/`：

```
PASS ping  proto=1
PASS 唤醒并解锁  keyguard dismissed
PASS 启动目标应用  android.settings.SETTINGS
PASS 创建虚拟屏  id=2 degraded=false
PASS 迁移应用到虚拟屏  stack 1 -> display 2
PASS screenshot  .tmp-device-verify-honor\01-after-move.png (720x1600, 89877B)   # 证据: evidence/honor-01-after-move.png
PASS tap 搜索框  {"ok":true,"displayId":2}
PASS 清空搜索框  24x DEL
PASS type wifi  {"ok":true,"fallback":0,"chars":4}
PASS screenshot（输入后）  ... (720x1600, 24288B)  # 搜索框显示 wifi，结果为 WLAN；证据 evidence/honor-02-typed.png
PASS press_key BACK  {"ok":true,"keyCode":4}
PASS swipe 上滑  {"ok":true,"steps":19,"displayId":2}
PASS screenshot（滑动后）  ... (720x1600, 84724B)；证据 evidence/honor-03-swiped.png
PASS ui_tree  {"ok":true,"nodes":[],"count":0}
```

补充观察：daemon 重启后旧的虚拟屏会随进程（binder）死亡被系统回收，`display_list` 只剩新建的那块（本次 display 1 消失、新建 display 2），不存在跨重启泄漏。

flags 75 = PUBLIC(1) | PRESENTATION(32) | OWN_CONTENT_ONLY(4) | SUPPORTS_TOUCH(64)。

复验（2026-12-09，强化版脚本，含帧哈希断言）14 步全 PASS，截图落 `docs/shadow-auto/evidence/honor/`：

```
PASS tap 搜索框  {"ok":true,"displayId":5}  07d90d1e9b76bedd -> cb55ebe89b9936de
PASS type wifi  {"ok":true,"fallback":0,"chars":4}  cb55ebe89b9936de -> c44715aacb43d8cf
PASS swipe 上滑  {"ok":true,"steps":19,"displayId":5}  frame a6ef64ad96ebefd1 -> 4470f8b4a38e131e
```

即：tap / type 之后画面哈希确实变了，注入是真落地，不是只有 RPC 返回 ok。

### 3.5 App 自启守护（legacy 明文 TCP）实测（2026-12-10）

HONOR KKG-AN00 的 EMUI 10 开发者选项 124 项里没有任何「无线调试/配对」条目（AOSP 11 才有该框架），SPAKE2 配对路线在此机平台级不可行。落地走 legacy 模式：PC 一次性 `adb tcpip 5555`，App 内地址填 `127.0.0.1:5555`、配对码留空。

- 首次连接弹「允许 USB 调试」，USB adb 自动点允许并勾选「始终允许」；此后密钥落 `adb_keys`，重连全程静默（本次复测无弹窗）。
- **踩坑 1（根因级）**：libadb 默认 v1 shell 服务（`shell:`）下，EMUI 10 adbd 在 sh 退出瞬间回收整个进程组——守护拉起后 16ms 即死（无 crash 记录，PC CLI 同款命令却存活）。修复：服务串改 `shell,v2,raw:`（与 PC adb CLI 同路径）+ `setsid sh -c '…' &` 脱离会话。见 `LibAdbTransport.kt` SHELL_SERVICE 注释。
- **踩坑 2**：EMUI 10 无 BouncyCastle，libadb 生成 X.509 证书抛 `NoClassDefFoundError`。降级方案 `PublicKeyOnlyCertificate`（明文 TCP 只用公钥），单测 `PublicKeyOnlyCertificateTest`。
- **踩坑 3**：后台守护占住 shell 流的 fd，`AdbStream.read` 无限阻塞（源码 `mReadQueue.wait()`）。launchDaemon 改独立 reader 线程 + 15s 封顶强制关流，关流后 v2 下守护不受 CLSE 影响（已验证存活）。

结果（生产 APK，无调试代码）：App 自启守护 43114（pid 8575，ppid 已脱离），UI 显示 `守护已就绪（127.0.0.1:43114）` + token（EncryptedSharedPreferences 持久化，两次自启复用同一 token）；PC `adb forward tcp:43163 tcp:43114` 后：

```
ping       -> {"pong":true,"proto":1}   # handshake ok (hmac-sha256)
screenshot -> 720x1600 PNG 4588B（熄屏黑帧，链路正常）
```

证据：`evidence/honor-selfstart.png`（守护截图）、UI 就绪截图见会话记录。wireless 包 JVM 单测 31 例（DaemonLaunchSpecTest 断言 setsid 命令串与 v2 前缀）。
## 4. OPPO PKB110（Android 17 / SDK 37 / ColorOS V17.0.0）

### 4.1 已验证

| 项 | 结果 |
|---|---|
| 虚拟屏创建（VirtualDisplayConfig 路径） | `display_list` → `{"id":4,"width":720,"height":1600,"dpi":420,"flags":17483,"degraded":false}`；日志 `created display via VirtualDisplayConfig path` |
| 归属校验 | `dumpsys display` 显示 `owner com.android.shell (uid 2000)`、`uniqueId virtual:com.android.shell,2000,dsh-shell-0,1` |
| 截图（主屏亮屏） | PNG 720x1600，95952 bytes，肉眼确认锁屏通知设置页 |
| 时间戳毒化修复 | 改 uptimeMillis 后不再出现 `Down time went backwards`（复测前设备已重启） |

flags 17483 = 0x444B，含 ColorOS 追加的私有位；与 HONOR 的 75 不同但 `degraded:false`，说明 hidden flag 反射成功。

### 4.2 注入复验结果：五件套全通过，但暴露 daemon 稳定性问题

2026-12-09 两次完整跑（强化版脚本）：第一次 14 步全 PASS；第二次在 tap 前 daemon 进程直接消失（`ECONNREFUSED`），同一份 jar 在 HONOR 上从未出现。

第一次（有效）：`task 38913 -> display 4`、screenshot 720x1600 117265B（肉眼确认 Settings 首页 + 搜索框 + WLAN 行）、tap `{"ok":true,"displayId":4}` 后进入搜索页（帧哈希变化）、type `{"ok":true,"fallback":0,"chars":4}`、swipe steps 19。**结论：Android 17 的 MotionEvent 注入路径是通的。**

补充一个易踩点：若设备事先停在「设置 → 无线调试」页，`am start -a android.settings.SETTINGS` 只会把已有的 Settings 任务前提，不会回到首页——脚本后续在首页坐标系 tap (360,365) 就会落空（实测截图证据 `evidence/oppo/01-after-move.png` 显示的就是无线调试页）。验收前先把 Settings 退到首页，或在脚本里加一次 `am force-stop com.android.settings`。

### 4.3 已知风险：ColorOS 后台清理会杀 daemon

- 现象：验证跑到中途 daemon 消失，`adb forward` 还在但端口 `ECONNREFUSED`；随后设备无线调试整体掉线（`adb devices` 为空、`adb mdns services` 无记录）。
- 判定：与 `shell-daemon.js` 的 RPC 无关（同一版本在 HONOR 连续多轮稳定），更像 ColorOS 的省电/后台管控把 `app_process`（uid 2000 的 shell 子进程）回收，或无线调试服务被系统挂起。
- 对产品的含义：**OPPO/ColorOS 上必须有守护存活策略**（前台服务保活、自愈重启、或干脆改用 `scrcpy` 式 `--keep-active` 搭配 shell 侧的定期探活），否则 Agent 跑到一半会丢连接。这条应作为「非 HONOR 机型上线前必做」。

### 4.4 USB 复验：15/15 全 PASS（2026-12-10，帧哈希全部落地）

晨间 USB 连接（serial 5HCIT48PHU498T55）复跑强化版脚本，**15 步全 PASS**，截图落 `docs/shadow-auto/evidence/oppo/`：

```
PASS tap 搜索框  {"ok":true,"displayId":7}  2b4874485e73f6f6 -> 66ced0182075f8cd
PASS type wifi  {"ok":true,"fallback":0,"chars":4}  65a67319f465c71f -> ff18214debee1ba4
PASS swipe 上滑  {"ok":true,"steps":19,"displayId":7}  frame 49edeafc3f470e0b -> 589170d8326970bc
```

02-typed.png 肉眼确认搜索框含 "wifi" 且结果页渲染（WLAN 控制 / WLAN 条目）；03-swiped.png 确认列表滚动。

### 4.5 晨间排查出的两个 ColorOS 特有坑（已固化到脚本）

1. **主屏熄屏会把虚拟屏一起拖入 sleep**：`dumpsys window displays` 显示 `mDisplayId=7 ... mSleeping=true`、`mCurrentFocus=null`、FocusRequest `NO_WINDOW`。此状态下合成与注入**全部静默停止**——帧黑（4588B 纯黑 PNG）、tap/type 返回 ok 但不落地。`KEYCODE_WAKEUP` 只亮主屏不一定唤醒虚拟屏窗口树，需 `wm dismiss-keyguard` 真正解锁后才恢复。**对策**：脚本 `--stay-awake` 现在建屏前补一次 WAKEUP + dismiss-keyguard；「唤醒并解锁」步骤检测 `showing=true` + `deviceLocked=1`（安全锁屏）时直接报错提示手动解锁，避免后续步骤集体假阴性。
2. **Settings 首页搜索框坐标随账号卡片漂移**：登录态下首页账号卡片把搜索框挤到 (360,478) 而非 (360,365)，固定坐标 tap 落在空白处 → 帧不变 → 假阴性。**对策**：tap 搜索框先试 478，帧不变回退 365。

另注：ColorOS 锁屏页本身会在虚拟屏上渲染（锁屏时间/锁图标可见），keyguard 未解锁时虚拟屏帧显示锁屏而非黑屏，可作为「设备被安全锁屏卡住」的可视化信号。

### 4.6 遗留风险（不阻塞验收）

- 无线 adb 下 ColorOS 省电策略仍可能杀 daemon / 掉线（见 4.3），USB 下未复现；**PC 侧已补自愈策略**：`lib/daemon-watchdog.js`（探活 → 自动 ensureShellDaemon 重启 → 周期轮询，token 跨重启固定）+ CLI `test/manual/daemon-ensure.mjs`，见 README「PC 侧存活看门狗」。设备侧重启策略（前台服务/ROM 白名单）仍未做。
- `pm disable-user com.oplus.pantanal.ums` 返回 `default` 未生效（需 root），但本轮未观察到该包干扰，暂不处理。
- `ui_tree` 仍返回空（MVP 无 AccessibilityService，见 5.x）；tap/type/swipe/press_key/screenshot 五件套全部可用。

### 4.7 App 自启 token 持久化 P0：cgroup freezer 根因与修复（2026-12-10）

**症状**：App 自启 daemon 后 token 不落盘——`prefs.xml` mtime 停在 18:02，重启后 `readToken()` 读不到，握手失败。

**根因链（实验证实）**：

1. `DebugSelfStartReceiver` 用 `goAsync()` 跑配对，但广播宽限期仅 **~10s**；超时后 ColorOS 把进程降为 cached（oom adj 706 / procState CEM），并通过 **cgroup v2 freezer 冻结整个进程**（直接证据：`/sys/fs/cgroup/apps/uid_10556/pid_<pid>/cgroup.freeze` = `1`，线程 State=S 挂死）。
2. 冻结点在 `launchDaemon` 的 `done.await(15_000)`：daemon 用 setsid 成功脱离后 shell 流不 EOF，launch 等满 15s → 在第 ~10s 被冻结，probe 与 save 全部胎死腹中。反证：daemon 启动失败（EADDRINUSE）时崩溃输出立即到达，launch +774ms 就返回——失败反而「更快」。
3. 排除项：SecurePrefs/Keystore 初始化仅 117-140ms（分段日志 `prefs-warm-done +117ms` / `identity-done +130ms`），非阻塞点；daemon 本身完全健康（PC `adb forward` 握手 hello→auth→ping 全通）。

**已落地修复**（`node --test` 237/237 + Android 单测通过）：

| 文件 | 修复 |
|---|---|
| `LibAdbTransport.kt` | `launchTimeoutMs` 15s → **2.5s**（关键：全流程贴进 10s 窗口）；launch 不再把非空输出当失败（EADDRINUSE 乱码消除，存活交给 probe）；`probeDaemon` 用 500ms connect / 1.5s read 快参数 |
| `DaemonTokenStore.kt` | `save()` 改 `commit()` + `save commit=<bool>` 日志 |
| `DebugSelfStartReceiver.kt` | 分段计时日志；`probeAttempts=8, probeIntervalMs=300`；`stage=probe` 失败时冻结前 last-chance 探活兜底 save |
| `ShellDaemonClient.kt` | connect / authHandshake 计时日志 |

**验证（USB serial 5HCIT48PHU498T55，全流程 2958ms）**：

```
step=before-run +136ms
LibAdbTransport: launch read still blocked after 2500ms; force-closed stream, probing anyway
ShellDaemonClient: connect 127.0.0.1:43110 +4ms → authHandshake done +8ms
LibAdbTransport: probe ok port=43110 +16ms
step=after-run +2946ms
DaemonTokenStore: save commit=true
tokenSaved=6f5cee4626f033b4fdc0fc04cc1933ae6a15a53bccadc136438277980d3c9ed9
step=token-saved +2958ms → READY port=43110
```

- `prefs.xml` mtime 18:02 → **22:07**，大小 5664 → 6024B；daemon cmdline token 与落盘 token **完全一致**。
- 用落盘 token 在 PC 侧握手：serverProof 校验 ok、auth `{ok:true,proto:1}`、ping `{pong:true,proto:1}` —— 证明 token 可复用。
- 紧接着全链路 `device-verify.mjs` **15/15 PASS**（`--serial 5HCIT48PHU498T55 --port 14310 --token <落盘token>`）：display id=9、screenshot 119159B、tap 帧 `6cbec79a→747513bc`、type 帧 `298bcacf→f1ac3048`、swipe steps 19 帧 `9fa3d33e→06353458`，截图落 `evidence/oppo/`。
- 目视确认虚拟屏**真实渲染、非黑帧**（彻底排除晨间「帧卡死」环境性问题）。但受 Settings 任务复用坑（见 4.2）影响，虚拟屏显示的是「无线调试/开发者选项」页而非 Settings 首页，tap/type 的帧变化来自开关高亮与页面切换——注入落地确凿，语义层「搜索框输入 wifi」本轮未严格达成（HONOR 上已达成）。`ui_tree` 仍空（预期）。

**兜底方案（若仍冻结）**：改用前台服务（foreground service）跑 `SelfStartFlow`，彻底免疫 cached 冻结。

## 4bis. PC 侧模块（`lib/shell-daemon.js`）全链路实测（HONOR）

`ensureShellDaemon()` 一行完成 push → `app_process` 拉起 → `adb forward` → 轮询 ping，实测输出：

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
stopped
```

调用顺序坑：`tap` 在虚拟屏上**还没有窗口**时返回 `-32003 display_error`（`data.stage="down"`）。必须先 `screenshot`（触发建屏）→ `display_list` → `am display move-stack` 把 App 迁过去，再注入。

## 5. 复现命令

```powershell
$s = "<serial>"
adb -s $s push android/app/build/outputs/shell-daemon/dsh-shell-daemon.jar /data/local/tmp/dsh-shell-daemon.jar
adb -s $s forward tcp:43110 tcp:43110
adb -s $s shell "nohup sh -c 'CLASSPATH=/data/local/tmp/dsh-shell-daemon.jar app_process /system/bin com.dsh.mobilebridge.shelldaemon.ShellDaemonMain --port 43110 --debug' >/dev/null 2>&1 &"
node test/manual/daemon-call.mjs 43110 ping
node test/manual/daemon-call.mjs 43110 display_list
node test/manual/daemon-call.mjs 43110 tap '{"x":360,"y":365}'
```

排障第一现场永远是 `adb logcat -d | Select-String -Pattern 'InputDispatcher|injection|AndroidInputBackend'`，看 `reason:` 字段。

## 6. 回归基线

- Kotlin：`cd android; .\gradlew.bat --offline :app:testDebugUnitTest --tests "com.dsh.mobilebridge.shelldaemon.*" --console=plain` → BUILD SUCCESSFUL，86 tests / 0 fail。
- Node：`node --test "test/*.test.mjs"` → 237 pass / 0 fail（含 `test/shell-daemon.test.mjs` 17 例、`test/shell-daemon-protocol.test.mjs` 8 例）。
