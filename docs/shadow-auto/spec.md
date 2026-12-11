# shell-daemon MVP 规格（v1，单虚拟屏五件套）

> 流水线：vibe-coding-delivery 五段三闸 · 假设来源 docs/shadow-auto-assumptions.md A1-A4
> 验收命令：`make verify`（见仓库根 Makefile）= `gradlew :app:testDebugUnitTest --tests "ShellDaemon*"` + `node --test test/shell-daemon-protocol.test.mjs`

## User stories & AC

### S1 守护进程可在真机 app_process 下启动并监听 127.0.0.1:43110
- AC1.1 `ShellDaemonMain.main(args)` 用最小依赖启动 JSON-RPC over TCP 服务，监听 127.0.0.1:43110，`--port` 可覆盖。
- AC1.2 客户端连上后发送 `{"jsonrpc":"2.0","id":1,"method":"ping"}` 收到 `{"jsonrpc":"2.0","id":1,"result":{"pong":true,"proto":1}}`。
- AC1.3 协议版本不匹配的客户端（`proto` 字段 > 守护版本）收到错误码 `-32001 protocol_unsupported`。

### S2 虚拟屏创建与查询
- AC2.1 `VirtualDisplayManager.create(720, 1600, 420)` 优先用反射 hidden flags（TRUSTED|OWN_FOCUS|PUBLIC…）；反射失败降级基础 flags 并在结果标 `degraded:true`。
- AC2.2 创建失败返回结构化错误 `rom_check_failed` + `Build.FINGERPRINT`，不抛异常。
- AC2.3 `display_list` 方法返回当前守护创建的所有虚拟屏（id/flags/degraded）。

### S3 五件套指令执行
- AC3.1 `tap/swipe` 经 InputManager.injectInputEvent 注入到指定 displayId（MotionEvent 写入 displayId）；无 displayId 时用默认虚拟屏。
- AC3.2 `type` 对可注入字符串走 KeyCharacterMap 合成按键；失败降级剪贴板粘贴，再失败逐字符 keyevent（ASCII），结果标 `fallback` 层级。
- AC3.3 `press_key` 支持 HOME/BACK/ENTER 等映射；未知键名返回错误码 `-32002 unknown_key`。
- AC3.4 `screenshot` 对虚拟屏走 ImageReader 取帧返回 PNG base64；`ui_tree` 返回该屏可访问性节点 JSON（容错：无节点时返回空数组不报错）。
- AC3.5 所有方法共享统一错误信封：`{"error":{"code":-320xx,"message":..,"data":..}}`；未知 method 返回 `-32601 method_not_found`。

### S4 固定动词契约 + 敏感交还（handoffToMain）策略

> 参照 dsh-go 的 `PrivilegedProtocol` 固定动词集与 `BackgroundPolicy.mustHandBack`。本 App 有两条路径：无障碍服务是主 driver，shell daemon 只做副屏。敏感/锁屏页面必须把操作交还用户，不让 Agent 在副屏上盲操作。

- AC4.1 守护只暴露固定动词集（revision `dsh-shadow-1`），共 9 个：`display_list / tap / swipe / type / press_key / screenshot / ui_tree / handoff_to_main / status`。`ping` 由 JSON-RPC 层保留，不占动词名册；装配期对名册外的名字 fail-fast，严格分派模式下名册外动词返回 `-32009 forbidden_verb`（`data.allowed` 列出合法动词）。
- AC4.2 每个动词有稳定风险分级，随 `status` 返回 `{ok:true, revision, verbs:[...], risk:{verb:level}, policy, policyVersion}`：
  - `SENSITIVE`：`tap / swipe / type / press_key`（会改变界面）；
  - `SAFE`：`display_list / screenshot / ui_tree / status`（只读）；
  - `HANDOFF_ONLY`：`handoff_to_main`（只是通知，自身不注入）。
- AC4.3 `handoff_to_main` 接受可选 `{reason}`，返回 `{ok:true, handoff:true, reason, foregroundHint}`。语义是**通知调用方**"此操作应交还用户主屏处理"；守护本身不切前台、不注入、不释放虚拟屏。
- AC4.4 敏感动词执行前先判 `mustHandBack(secure, locked, foregroundSensitive) = secure || locked || foregroundSensitive`。任一命中即返回 `-32007 handoff_required`，`data.hint` 给出上层应执行的动作；命中时不建屏、不产生任何 `input.motions`/按键/文本注入。
- AC4.5 `needsConfirm(risk, firstInAppAction, labelSensitive) = risk == SENSITIVE && (firstInAppAction || labelSensitive)`，命中返回 `-32008 confirm_required`。两个 flag 只从请求的显式布尔参数读取，缺省 false —— 默认策略下对既有调用零 false positive。
- AC4.6 判定顺序：交还（硬阻断）→ 确认（软阻断）→ 参数校验 → 解析/创建屏 → 注入。交还优先级高于确认，因为敏感界面下任何"再确认一次"都不改变"不该盲操作"的事实。
- AC4.7 三项状态既可来自构造注入的 provider（`isSecure/isLocked/foregroundSensitive`，缺省 false），也可来自每次请求 `params` 的同名可选布尔字段 `secure`/`locked`/`foregroundSensitive`，两者取 OR（`provider || params`）。这是真机接线的推荐路径：daemon 是独立 `app_process`，拿不到主 App 的无障碍窗口状态；PC 网关/上层在知道当前锁屏或敏感页面时随请求带上 `{"secure":true}` 即可让 daemon 拒绝并返回 `-32007`，daemon 继续保持纯 JVM、不跨进程取状态。
- AC4.8 PC 网关侧闭环（`lib/shadow-client.js`）：App 随 `screen_state` 事件上报真实 `locked`/`secure`（亮屏且无锁屏键时由 `state==='off'|'dozing'|'unknown'` 或 `isInteractive===false` 保守推导；`ACTION_USER_PRESENT` 解锁广播即时补报，防"屏幕常亮不锁"卡误交还），`foreground_app` 携带 `packageName`；`event-envelope.js` 对 `isInteractive/locked/secure` 统一严格布尔透传（非布尔删键，fail-closed 不变）。control-plane 以 `createShadowStateTracker` 累积三态（per-field 粘性：缺省字段保留旧观测），`plane.makeShadowClient()` 生成的客户端对敏感动词自动注入三 flag，SAFE 动词不加；收到 `-32007` 不重试注入，resolve `{ok:false,handoff:true,code,verb,data,foregroundHint}` 并回调 `onHandoff`（缺省实现经既有 `notifyPhone` 下行通道给手机发交还通知，notificationId 2050 专属槽，绝不 throw）；`-32008` resolve `{ok:false,confirmRequired:true,...}`；其它错误原样抛。调试口：`plane.shadowState()` / `plane.shadowSnapshot()`（含 screenEvents/foregroundEvents/ignoredEvents 计数）。接线手册：`docs/shadow-auto/pc-handoff-wiring.md`。

## 数据形状

- 请求：`{"jsonrpc":"2.0","id":N,"method":"tap","params":{"displayId":3,"x":100,"y":200}}`
- 屏幕操作 params 统一含 `displayId?`（预留多屏）；结果一律 `{ok:true,...}` 或错误信封。
- screenshot 结果：`{ok:true,format:"png",width,height,dataBase64}`。

## 错误码

| code | 名称 | 场景 |
|---|---|---|
| -32601 | method_not_found | 未知方法 |
| -32602 | invalid_params | 参数缺失/类型错 |
| -32001 | protocol_unsupported | proto 版本超守护版本 |
| -32002 | unknown_key | press_key 未知键名 |
| -32003 | display_error | 虚拟屏创建/查询失败 |
| -32004 | rom_check_failed | hidden flag + 降级均失败 |
| -32007 | handoff_required | 安全锁屏/锁屏/敏感前台下的敏感动词，交还用户主屏 |
| -32008 | confirm_required | 敏感动词带首次进入应用或敏感标签 flag，需上层确认 |
| -32009 | forbidden_verb | 严格动词闸开启时，动词名不在 ShadowVerbs.ALLOWED 内 |

## Non-goals（本期不做）

- H.264/MediaCodec 推流；多屏并发调度；root/LSPosed 档；iOS/鸿蒙；触摸安全校验（observe 降级不做）。
- 守护不自行切到主屏：`handoff_to_main` 与 `-32007` 只返回 `foregroundHint`（`activate_main_activity`），由上层（无障碍主 driver / PC 网关）执行交还。守护跑在 shell uid，没有合法的 Activity 启动身份，也不该在用户不可见时替用户做前台切换决策。
- 守护不实现确认 UI：`-32008` 只把"需要确认"的事实回报给上层，弹窗/授权交互归主 App。
- 本期不做动词级权限模型（按连接来源区分可调用动词）：固定动词集是全量并集，来源鉴别仍由 hello/auth 握手处理。

## 失败路径

- hidden flags 反射失败 → 基础 flags 降级（AC2.1 degraded:true）→ 仍失败 → rom_check_failed（AC2.2）。
- IME 不可用 → 剪贴板粘贴 → 逐字符 keyevent（AC3.2 fallback 层级）。
