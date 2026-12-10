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

## Non-goals（本期不做）

- H.264/MediaCodec 推流；多屏并发调度；root/LSPosed 档；iOS/鸿蒙；触摸安全校验（observe 降级不做）。

## 失败路径

- hidden flags 反射失败 → 基础 flags 降级（AC2.1 degraded:true）→ 仍失败 → rom_check_failed（AC2.2）。
- IME 不可用 → 剪贴板粘贴 → 逐字符 keyevent（AC3.2 fallback 层级）。
