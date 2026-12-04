// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 原子手机工具的声明式清单。
 *
 * 设计取舍（用户 2026-12-02 选择「原子工具展开」）：
 * - 内部 16 个能力仍由手机 CapabilityCatalog.kt 定义；这里只把非 C3 的常用动作
 *   暴露为独立 agent tool，让模型看到单一职责的 schema。
 * - make_call / send_sms 属于长期红线，不提供独立 tool；旧 phone_control alias
 *   仍会在入口硬拒绝。
 * - 每个原子 tool 最终仍委托 phoneControlTool.invoke，因此审批、C2/C3、fail-closed
 *   都走同一条门，不开旁路。
 */

const object = (properties = {}, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
})

const string = (description) => ({ type: 'string', description })
const number = (description) => ({ type: 'number', description })
const boolean = (description) => ({ type: 'boolean', description })

const selector = object({
  by: string('控件匹配字段：text | resourceId | description | class | package'),
  value: string('匹配值'),
  matchIndex: number('同名字控件中的序号，从 0 开始'),
}, ['by', 'value'])

const device = {
  deviceId: string('目标设备 ID（单设备可省略）'),
}

const pick = (args, keys) => {
  const out = {}
  for (const key of keys) {
    if (args?.[key] !== undefined && args[key] !== null) out[key] = args[key]
  }
  return out
}

export const ATOMIC_PHONE_TOOL_SPECS = Object.freeze([
  {
    name: 'phone_tap',
    action: 'tap',
    description: 'Tap a UI element on the paired phone. Use a selector or absolute x/y coordinates. Coordinates should come from phone_observe / phone_screenshot / vision_locate.',
    parameters: object({ ...device, selector, x: number('绝对横坐标'), y: number('绝对纵坐标') }),
    buildPayload: (a) => (a.selector ? { selector: a.selector } : pick(a, ['x', 'y'])),
  },
  {
    name: 'phone_input_text',
    action: 'input_text',
    description: 'Type text into the focused field or a field selected by selector/coordinates. Never use for credentials on sensitive pages.',
    parameters: object({ ...device, text: string('要输入的文本'), selector, x: number('绝对横坐标'), y: number('绝对纵坐标') }, ['text']),
    buildPayload: (a) => ({ text: a.text, ...(a.selector ? { selector: a.selector } : pick(a, ['x', 'y'])) }),
  },
  {
    name: 'phone_swipe',
    action: 'swipe',
    description: 'Swipe between two screen points. Requires screen-on; off-screen gestures are queued by the Personal Agent rule engine when applicable.',
    parameters: object({ ...device, fromX: number('起点 x'), fromY: number('起点 y'), toX: number('终点 x'), toY: number('终点 y'), durationMs: number('滑动持续时间') }, ['fromX', 'fromY', 'toX', 'toY']),
    buildPayload: (a) => pick(a, ['fromX', 'fromY', 'toX', 'toY', 'durationMs']),
  },
  {
    name: 'phone_launch_app',
    action: 'launch_app',
    description: 'Launch an installed Android app by package name. Package existence may be read from the phone profile without exposing contacts or messages.',
    parameters: object({ ...device, package: string('应用包名，例如 com.android.settings') }, ['package']),
    buildPayload: (a) => ({ package: a.package }),
  },
  {
    name: 'phone_back',
    action: 'back',
    description: 'Press the Android system back button.',
    parameters: object({ ...device }),
    buildPayload: () => ({}),
  },
  {
    name: 'phone_home',
    action: 'home',
    description: 'Press the Android system home button.',
    parameters: object({ ...device }),
    buildPayload: () => ({}),
  },
  {
    name: 'phone_recents',
    action: 'recents',
    description: 'Open the Android recent-apps overview.',
    parameters: object({ ...device }),
    buildPayload: () => ({}),
  },
  {
    name: 'phone_wait_ui',
    action: 'wait_ui',
    description: 'Wait until a UI element appears or a timeout elapses. Read-only.',
    parameters: object({ ...device, selector, timeoutMs: number('等待超时（毫秒）') }),
    buildPayload: (a) => ({ ...(a.selector ? { selector: a.selector } : {}), ...pick(a, ['timeoutMs']) }),
  },
  {
    name: 'phone_get_ui_tree',
    action: 'get_ui_tree',
    description: 'Read the current accessibility UI tree as compact text. Returns a bounded summary plus an observation ref for detail.',
    parameters: object({ ...device, maxDepth: number('最大遍历深度'), compact: boolean('是否紧凑输出') }),
    buildPayload: (a) => pick(a, ['maxDepth', 'compact']),
  },
  {
    name: 'phone_screenshot',
    action: 'screenshot',
    description: 'Capture the phone screen. The image is stored locally as an immutable attachment; the tool result contains a screenshotRef, not a base64 blob.',
    parameters: object({ ...device, format: string('png | jpeg'), maxWidth: number('最大宽度') }),
    buildPayload: (a) => pick(a, ['format', 'maxWidth']),
  },
  {
    name: 'phone_observe',
    action: 'observe',
    description: 'Combined observation: UI tree and screenshot; local OCR and Set-of-Marks are opt-in. Prefer phone_get_ui_tree when a screenshot is unnecessary. Sensitive pages are blocked from image persistence.',
    parameters: object({
      ...device,
      format: string('png | jpeg'),
      withOcr: boolean('是否本地 OCR'),
      withSom: boolean('是否生成 Set-of-Marks'),
      ocrLanguage: string('例如 chi_sim+eng'),
      maxDepth: number('UI 树最大深度'),
      compact: boolean('是否紧凑输出'),
    }),
    buildPayload: (a) => pick(a, ['format', 'withOcr', 'withSom', 'ocrLanguage', 'maxDepth', 'compact']),
  },
  {
    name: 'phone_get_state',
    action: 'get_state',
    description: 'Read coarse phone state (screen, foreground app, battery, connectivity) without reading message or contact content.',
    parameters: object({ ...device }),
    buildPayload: () => ({}),
  },
  {
    name: 'phone_set_brightness',
    action: 'set_brightness',
    description: 'Set screen brightness to a 0-255 level.',
    parameters: object({ ...device, level: number('亮度 0-255') }, ['level']),
    buildPayload: (a) => ({ level: a.level }),
  },
  {
    name: 'phone_set_volume',
    action: 'set_volume',
    description: 'Set volume level for a named audio stream.',
    parameters: object({ ...device, level: number('音量百分比'), stream: string('music | ring | alarm | notification | call') }, ['level']),
    buildPayload: (a) => pick(a, ['level', 'stream']),
  },
  {
    name: 'phone_show_notification',
    action: 'show_notification',
    description: 'Show a local notification on the paired phone. Notification metadata stays on-device.',
    parameters: object({ ...device, title: string('通知标题'), message: string('通知正文'), notificationId: number('可选 ID'), ongoing: boolean('是否常驻') }, ['title', 'message']),
    buildPayload: (a) => pick(a, ['title', 'message', 'notificationId', 'ongoing']),
  },
])

export const ATOMIC_PHONE_TOOL_NAMES = Object.freeze(ATOMIC_PHONE_TOOL_SPECS.map((s) => s.name))

/**
 * 把声明式 spec 转成宿主 tools.register() 可接受的定义。
 */
export function buildAtomicDefinition(spec, { outputSchema, render, invoke }) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: { schema: outputSchema, render },
    execute: async (args, exec) => invoke({
      action: spec.action,
      payload: spec.buildPayload(args ?? {}),
      deviceId: args?.deviceId,
    }, exec),
  }
}
