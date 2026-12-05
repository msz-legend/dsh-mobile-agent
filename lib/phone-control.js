// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * phone_control 工具集合与「设备遗失后可破解」最小禁止集。
 *
 * 设计原则（2026-11-28 用户决断，取代原 §5.3 的 18 项全禁策略）：
 *   - C3 禁止集彻底禁止执行（不进审批）：删除数据/转账支付经济往来/关机/解锁/还原系统/移除锁屏/设备管理器劫持/授予权限；
 *   - 其余动作（拨号/短信/安装卸载/改设置/启动任意 App/视觉点击等）放开，但仍必须逐次人工审批；
 *   - phone_control 仍必须逐次人工审批，never 绕过 always（该红线未变更）；C3 不进审批、不被自动通过/always/学习配方覆盖。
 */

// ---- 工具名集合 ----

/**
 * 所有 phone_control 相关工具名（v1 统一用 phone_control）。
 * 后续可按需拆分为细粒度工具，但第一个版本用统一入口。
 */
export const PHONE_CONTROL_TOOLS = new Set([
  'phone_control',
  'phone_tap',
  'phone_input',
  'phone_swipe',
  'phone_screenshot',
  'phone_ui_tree',
  'phone_launch',
])

/**
 * 判断给定工具名是否为旧 phone_control 统一工具/别名。
 * @param {unknown} toolName
 * @returns {boolean}
 */
export const isPhoneControl = (toolName) => PHONE_CONTROL_TOOLS.has(String(toolName ?? '').toLowerCase())

/**
 * 新工具表面（原子工具 + phone_flow）到 phone_control action 的映射。
 *
 * 这些工具最终都委托 phoneControlTool.invoke，但宿主审批 waterfall 看到的是
 * 注册名（例如 phone_get_state），不是内部 action。手机模式自动放行必须按
 * 注册名识别它们，否则用户已经开启「AI 控制手机」仍会看到读工具审批卡。
 *
 * 注意：这里只做「工具名 → 内部 action」的受控映射，不允许模型用参数里的
 * action 字段改写原子工具的动作；phone_control 兼容别名仍从 args.action 读取。
 */
export const PHONE_TOOL_ACTIONS = Object.freeze({
  phone_control: '',
  phone_tap: 'tap',
  phone_input: 'input_text',
  phone_input_text: 'input_text',
  phone_swipe: 'swipe',
  phone_launch: 'launch_app',
  phone_launch_app: 'launch_app',
  phone_back: 'back',
  phone_home: 'home',
  phone_recents: 'recents',
  phone_wait_ui: 'wait_ui',
  phone_get_ui_tree: 'get_ui_tree',
  phone_screenshot: 'screenshot',
  phone_observe: 'observe',
  phone_get_state: 'get_state',
  phone_set_brightness: 'set_brightness',
  phone_set_volume: 'set_volume',
  phone_show_notification: 'show_notification',
  phone_flow: 'run_plan',
  run_plan: 'run_plan',
})

/**
 * 判断给定工具名是否为手机相关工具（旧统一入口 + 新原子工具 + 兼容别名）。
 * @param {unknown} toolName
 * @returns {boolean}
 */
export const isPhoneTool = (toolName) => {
  const name = String(toolName ?? '').toLowerCase()
  return isPhoneControl(name) || Object.prototype.hasOwnProperty.call(PHONE_TOOL_ACTIONS, name)
}

/**
 * 解析工具调用对应的 phone_control action。
 * - phone_control 兼容入口：从 args.action 读取；
 * - 原子工具/phone_flow：用受控映射，忽略模型可能传入的 action 字段。
 * @param {unknown} toolName
 * @param {unknown} args
 * @returns {string}
 */
export const actionForPhoneTool = (toolName, args) => {
  const name = String(toolName ?? '').toLowerCase()
  if (!isPhoneTool(name)) return ''
  if (name === 'phone_control') {
    return args !== null && typeof args === 'object' && typeof args.action === 'string'
      ? args.action.trim().toLowerCase()
      : ''
  }
  return PHONE_TOOL_ACTIONS[name] ?? ''
}

// ---- 高危 action 黑名单（C3 禁止集：彻底禁止执行，不进审批）----

/**
 * C3 禁止集（2026-11-28 用户决断 Q2 + 彻底禁止执行 Q1）。
 *
 * 硬禁止（连审批都不给机会；学习/配方/模型不得覆盖；服务端+端侧双重拒绝）：
 *   1. 删除数据：delete_data / wipe_data / factory_reset / format / delete_files / delete_contact / delete_photos；
 *   2. 转账/支付/经济往来：pay / payment / transfer / send_money / purchase / recharge；
 *   3. 关机：shutdown / power_off；
 *   4. 解锁/绕过屏幕锁：unlock_screen / remove_screen_lock / disable_screen_lock；
 *   5. 还原系统/抹除数据：factory_reset / wipe_data；
 *   6. 设备级控制权劫持：device_admin / grant_permission。
 *
 * 其余动作（拨号/短信/安装卸载/改设置/打开任意 App/视觉点击等）放开，
 * 但**所有动作仍必须逐次人工审批**；拨号/短信的超时自动通过仅限已学习的固定对象/页面（Q4），不得覆盖 C3。
 * 注：本集合只增加更严的硬拦截，不削弱现有审批门；C3 不进审批，approvalTimeoutAutoAllow 不影响 C3。
 */
export const HIGH_RISK_ACTIONS = new Set([
  // 解锁 / 绕过屏幕锁
  'unlock_screen',
  'remove_screen_lock',
  'disable_screen_lock',

  // 逃避追踪 / 销毁证据 / 还原系统 / 删除数据
  'shutdown',
  'power_off',
  'factory_reset',
  'wipe_data',
  'delete_data',
  'delete_files',
  'delete_contact',
  'delete_photos',
  'format',

  // 转账 / 支付 / 经济往来
  'pay',
  'payment',
  'transfer',
  'send_money',
  'purchase',
  'recharge',

  // 设备级控制权劫持
  'device_admin',
  'grant_permission',
])

/**
 * 判断某 action 是否在高危黑名单中。
 * @param {string} action
 * @returns {boolean}
 */
export const isHighRiskAction = (action) => {
  if (typeof action !== 'string' || action.trim() === '') return false
  return HIGH_RISK_ACTIONS.has(action.toLowerCase().trim())
}

/**
 * 对 phone_control 工具调用参数进行黑名单校验。
 *
 * 硬性红线：任何高危 action 均返回 false，调用方必须拒绝执行。
 *
 * @param {object} instruction - 控制指令，结构为 { action: string, payload?: object }
 * @returns {{ ok: boolean, error?: string, action: string }}
 */
export const validatePhoneControlAction = (instruction) => {
  if (instruction === null || instruction === undefined || typeof instruction !== 'object') {
    return { ok: false, error: 'invalid-instruction', action: '' }
  }
  const action = typeof instruction.action === 'string' ? instruction.action.trim().toLowerCase() : ''
  if (action === '') {
    return { ok: false, error: 'action-required', action: '' }
  }
  if (isHighRiskAction(action)) {
    return {
      ok: false,
      error: 'high-risk-action-blocked',
      action,
    }
  }
  return { ok: true, action }
}

// ---- 工具描述（供 Agent 使用）----

/**
 * phone_control 工具的描述元数据。
 * Agent 看到的就是这些字段。
 */
export const PHONE_CONTROL_SCHEMA = {
  name: 'phone_control',
  description: '在已配对的手机上执行设备控制操作（点击、输入、滑动、截图、观察、提醒等）。observe 是低风险只读组合动作：UI 树 + 截图 + 本地 OCR + Set-of-Marks 标注。手机模式开启时，除 C3 高危动作外自动执行；手机模式关闭时需要人工审批确认。C3 高危动作永久禁止。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        description:
          '操作类型：tap | input_text | swipe | launch_app | back | home | recents | wait_ui | get_ui_tree | screenshot | observe | get_state | set_brightness | set_volume | make_call | send_sms | collect_list | show_notification | run_plan | record_start | record_stop',
        enum: [
          'tap',
          'input_text',
          'swipe',
          'launch_app',
          'back',
          'home',
          'recents',
          'wait_ui',
          'get_ui_tree',
          'screenshot',
          'observe',
          'get_state',
          'set_brightness',
          'set_volume',
          'make_call',
          'send_sms',
          'collect_list',
          'show_notification',
          'run_plan',
          'record_start',
          'record_stop',
        ],
      },
      payload: {
        type: 'object',
        description: '操作参数，取决于 action 类型',
        properties: {
          selector: {
            type: 'object',
            description: '控件选择器：{ by: "text"|"resourceId"|"description"|"class"|"package", value: string, matchIndex?: number }',
          },
          x: { type: 'number', description: '绝对横坐标（像素）' },
          y: { type: 'number', description: '绝对纵坐标（像素）' },
          text: { type: 'string', description: '要输入的文本' },
          fromX: { type: 'number', description: '滑动起点横坐标' },
          fromY: { type: 'number', description: '滑动起点纵坐标' },
          toX: { type: 'number', description: '滑动终点横坐标' },
          toY: { type: 'number', description: '滑动终点纵坐标' },
          durationMs: { type: 'number', description: '滑动持续时间（毫秒）' },
          package: { type: 'string', description: '应用包名' },
          timeoutMs: { type: 'number', description: '等待超时（毫秒）' },
          format: { type: 'string', description: '截图格式：png | jpeg（observe 默认 png）' },
          withOcr: { type: 'boolean', description: 'observe 是否执行本地 OCR（默认 false）' },
          withSom: { type: 'boolean', description: 'observe 是否生成 Set-of-Marks 标注图（默认 false）' },
          ocrLanguage: { type: 'string', description: 'observe 的 OCR 语言，例如 chi_sim+eng 或 eng' },
          maxWidth: { type: 'number', description: '截图最大宽度（像素）' },
          maxDepth: { type: 'number', description: 'UI 树最大遍历深度' },
          compact: { type: 'boolean', description: '是否使用紧凑格式（默认 true）' },
          level: { type: 'number', description: 'set_brightness/set_volume 的目标值：亮度用 0-255，音量用 0-100 或流类型对应的百分比' },
          stream: {
            type: 'string',
            description: 'set_volume 的音频流：music | ring | alarm | notification | call（默认 music）',
          },
          number: { type: 'string', description: 'make_call/send_sms 的目标号码' },
          message: { type: 'string', description: 'send_sms 的短信正文；show_notification 的提醒正文' },
          title: { type: 'string', description: 'show_notification 的提醒标题（必填）' },
          notificationId: { type: 'number', description: 'show_notification 的通知 ID（可选，用于覆盖同一条提醒）' },
          ongoing: { type: 'boolean', description: 'show_notification 是否常驻不可清除（默认 false）' },
          plan: {
            type: 'object',
            description:
              'run_plan 专用：声明式计划 {intent?,steps:[{cap,args}],on_failure?,max_steps?}。steps 的 cap 必须是已注册能力；脚本不得包含条件/循环或改写风险分级。分级审批由 PC 侧按能力 riskLevel 编排。',
          },
        },
      },
      deviceId: {
        type: 'string',
        description: '目标设备 ID（v1 单设备可省略）',
      },
    },
    required: ['action'],
  },
}
