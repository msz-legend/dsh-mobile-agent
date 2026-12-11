# 虚拟屏操作交还（handoff）PC 侧接线

面向实现者。守护进程侧的判定与错误码见 [spec.md](./spec.md) S4；本页只讲 PC 网关这一侧
`lib/shadow-client.js` / `lib/personal-agent/event-envelope.js` / `lib/control-plane.js`
三处是怎么串起来的，以及接上真机后如何跑一次闭环。

## 一图流

```text
 Android 主 App（UI 进程，唯一能看到 keyguard / 虚拟屏窗口 / 前台包名的地方）
   │  WS 上行  {type:'event', event:'screen_state'|'foreground_app', payload:{…}}
   ▼
 event-envelope.js  normalizeDeviceEvent()
   │  screen_state 白名单：state / isInteractive / **locked** / **secure**（本次新增）
   │  foreground_app 白名单：packageName / changed
   │  fail-closed：未知字段丢弃、非布尔删键、非法 state 整条丢弃
   ▼
 control-plane.js  createControlPlane() → type==='event' 分支
   │  personalAgent.handle(msg) 之后：shadow.ingest(msg)（try/catch，绝不影响主流程）
   ▼
 shadow-client.js  createShadowStateTracker()            ← 观测值 + 推导
   │  flags() = { secure, locked, foregroundSensitive }  （三个布尔，恒显式）
   │    locked = payload.locked===true || isInteractive===false || state∈{off,dozing}
   │    secure = payload.secure===true || locked===true   （锁屏即安全态）
   │    foregroundSensitive = isSensitivePackage(pkg)===true（默认 lib/blocklist-guard.js）
   ▼
 shadow-client.js  createShadowClient({tracker, onHandoff})
   │  tap/swipe/type/press_key → params = {...params, ...tracker.flags()}
   │  display_list/screenshot/ui_tree/status/handoff_to_main → 不注入 flag
   ▼
 shell-daemon.js  rpc(43110, verb, params)   ← loopback JSON-RPC，守护进程独立 app_process
   │
   ├─ 通过 ────────────────────────────────► resolve(守护 result)
   │
   ├─ -32007 handoff_required ─► await onHandoff({verb, data, flags})
   │                             └► resolve {ok:false, handoff:true, code:-32007, verb,
   │                                         data, foregroundHint:'activate_main_activity'}
   │                             （**不 throw**：交还是正常业务分支）
   ├─ -32008 confirm_required ─► resolve {ok:false, confirmRequired:true, code:-32008, verb, data}
   └─ 其它（-32009/-32601/连接失败/非 JSON）─► 原样 reject DaemonError
```

`onHandoff` 抛错不会污染返回值：错误文本挂在 `handoffError` 上，交还语义照常。

## 为什么这么接

- **flag 走 `params`**：守护进程是 `app_process` 起的独立进程，读不到主 App 的
  `WindowManager` / `ActivityManager` / `KeyguardManager`。AC4.7 推荐的正是这条路径
  （调用方显式带上 `secure`/`locked`/`foregroundSensitive`，构造 provider 只做 OR 兜底）。
  缺省不写这些键等价于 `false`，对既有调用零误报。
- **`locked` 从事件流推导**：`uiautomator dump` 判不了 keyguard，守护进程拿不到真值。
  App 上报 `locked` 是精确来源；上报之前用 `isInteractive===false` 与
  `state∈{off,dozing}` 做保守近似（屏幕没亮 ⇒ 一定锁着，解锁前一切注入都该交还）。
- **tracker 常驻 control-plane**：`createControlPlane()` 是唯一同时看得到设备 WS 事件流的
  地方；它建一个 tracker，把 `shadowState()` / `shadowSnapshot()` / `makeShadowClient()`
  一起暴露出去。编排层**不要**自己另建 tracker——那样 flag 永远停在初值，守护侧只剩
  provider 兜底。

## 默认 onHandoff 做什么

`control-plane.js` 里的 `defaultShadowHandoff`：

1. 打一行日志 `shadow-client: handoff_required verb=… triggered_by=secure|locked|foregroundSensitive hint=…`；
2. 走既有下行 `notifyPhone()` 尽力发一条通知：title「虚拟屏操作已交还」，body 带动词、
   触发原因与守护给的 hint。`notificationId = 2050`（专属槽，不挤占 session/approval），
   `kind:'shadow'`——Android 的 `PhoneNotify.slotOf()` 见 id 即跳过 kind 映射，未知 kind
   只会落到默认类别，所以不需要改 App 侧；
3. 全程 try/catch，拿不到通道就只 log。**绝不 throw**（`makeShadowClient()` 还会再包一层）。

覆盖方式：`plane.makeShadowClient({ onHandoff: async ({verb, data, flags}) => { … } })`，
或直接自己 `createShadowClient({ tracker: planeShadowTracker, onHandoff })`。

## 调用方怎么用

```js
// index.js 装配处（示例）
const shadow = controlPlane.makeShadowClient({ timeoutMs: 5000 })

const list = await shadow.displayList()
const res = await shadow.tap({ displayId: 3, x: 120, y: 880 })
if (res.handoff) {
  // 屏幕锁着 / 安全窗口 / 敏感前台：这一步没注入，交还主 App
  await phoneTools.activateMainActivity()   // hint === 'activate_main_activity'
  return { stopped: 'handoff', reason: res.data }
}
if (res.confirmRequired) { /* 首次 in-app 动作或敏感 label：走确认 UI */ }
```

判定顺序保证交还时守护**一次注入都没做**（先 guard，后 `injectInputEvent`），所以 PC 侧
不需要回滚。

## 真机闭环验证（接上设备后）

前置：`adb devices` 能看到设备；App 已装并授予悬浮窗/通知权限（spec S6 的既有流程）。

```bat
:: 1) 装 App + 起守护，确认 /status 与 verbs 名册
adb -s <serial> shell run-as com.dsh.mobilebridge nohup app_process ^
  -Dcom.android.commands.uiautomator.AgentSession= ^
  -cp /data/app/.../base.apk com.dsh.mobilebridge.shelldaemon.ShadowDaemonApp >/dev/null 2>&1 &
adb -s <serial> forward tcp:43110 tcp:43110
```

PC 侧（`node` REPL 或临时脚本，不必改仓库）：

```js
import { ensureShellDaemon } from './lib/shell-daemon.js'
import { createShadowClient, createShadowStateTracker } from './lib/shadow-client.js'

await ensureShellDaemon({ timeoutMs: 15000 })            // 期望 {ok:true, started:'reused'|'spawned'}
const tracker = createShadowStateTracker()
const shadow = createShadowClient({ tracker, onHandoff: (info) => console.log('HANDOFF', info) })

console.log(await shadow.status())                        // 守护活着，verbs 名册含 9 个
console.log(await shadow.displayList())                    // 找到虚拟屏 displayId

// 假事件：喂一条"锁屏"，等价于 App 上报 screen_state{state:'off'}
tracker.ingest({ event: 'screen_state', payload: { state: 'off', isInteractive: false } })
console.log(tracker.flags())                               // { secure:true, locked:true, foregroundSensitive:false }

// 期望 -32007：tap 不注入，onHandoff 被调用，返回 handoff 对象
console.log(await shadow.tap({ x: 100, y: 200 }))
// → { ok:false, handoff:true, code:-32007, verb:'tap',
//     data:{hint:'activate_main_activity', verb:'tap', secure:true, locked:true, foreground_sensitive:false},
//     foregroundHint:'activate_main_activity' }

// 解锁近似后应放行（若前台不是敏感包）
tracker.ingest({ event: 'screen_state', payload: { state: 'on', isInteractive: true, locked: false } })
console.log(await shadow.tap({ displayId: <虚拟屏 id>, x: 100, y: 200 }))   // 期望 {ok:true}

// 敏感前台近似：blocklist 命中 → foregroundSensitive
tracker.ingest({ event: 'foreground_app', payload: { packageName: 'com.tencent.mm' } })
console.log(await shadow.type({ text: 'hi' }))             // 期望同样 -32007
```

逐条对账：

| 检查点 | 期望 |
| --- | --- |
| `shadow.tap` 那次守护日志 / 返回 | `data.locked===true && data.secure===true`，屏幕上**没有**点击效果 |
| `onHandoff` 入参 | `verb==='tap'`、`data` 与 `-32007` 帧的 `data` 一致、`flags` 等于调用瞬间的 `tracker.flags()` |
| 解锁后同一条 tap | `{ok:true}`，屏幕真的动了 |
| PC 日志 | 出现 `shadow-client: handoff_required … triggered_by=locked|secure`；通知栏出现「虚拟屏操作已交还」（走 control-plane 的 `makeShadowClient` 时） |
| 无事件冷启动 | 三条 flag 全 false；非安全窗口里的 tap 应 `{ok:true}`（AC4.5 零误报） |

再补一条真机版：锁屏状态下让 App 自己上报 `screen_state{state:'on', locked:true}`，
确认 `event-envelope` 没把 `locked` 丢掉（`plane.shadowSnapshot()` 里
`payloadLocked===true`）。

## 测试

```bat
node --test test/shadow-client.test.mjs test/event-envelope.test.mjs
```

覆盖：flag 注入（三个布尔恒显式）、SAFE 动词不带 flag、`state:'off'` /
`isInteractive:false` / `payload.locked` 三条推导路径、敏感包近似、`-32007` 单次调用 +
`onHandoff` 入参、`-32008` 的 `confirmRequired`、其它码原样 reject、`handoffToMain`
不带 flag、tracker 初值全 false；envelope 侧覆盖 `locked`/`secure` 透传、非布尔删键、
未知字段仍丢弃。
