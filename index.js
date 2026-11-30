// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * DSH Mobile Agent — Host 半身。
 *
 * 目标：让手机浏览器在「不重建前端」的前提下接入本机 DSH Desktop。
 * 做法：自建一个边缘网关（edge）把手机流量反代到宿主 webServer，
 * 手机加载的仍是**同一个 Web UI**（同源 WS、同源 HTTP RPC），
 * 于是会话列表、新建会话、流式输出、停止输出全部零改动复用；
 * 只有「审批」需要桥接，因为宿主词表没有 always、且手机不在宿主进程里。
 *
 * 不导出 Config：避免依赖 schemastery 的模块解析，插件在任何 profile 组合下都能加载。
 * 配置由 cordis.patch.yml 的 config 传入，本文件内做默认值归一化。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

import { createStore } from './lib/store.js'
import { createEventHub } from './lib/events.js'
import { createArgsObserver } from './lib/args-observer.js'
import { createSessionOrigin } from './lib/session-origin.js'
import { createAlways } from './lib/always.js'
import { createPairing } from './lib/pairing.js'
import { createBindingManager } from './lib/binding.js'
import { createQuickLink } from './lib/quick-link.js'
import { createApprovalBridge } from './lib/approval-bridge.js'
import { createControlPlane } from './lib/control-plane.js'
import { createPhoneProfileStore } from './lib/phone-profile.js'
import { createAppMemoryStore } from './lib/app-memory-store.js'
import { planStep as orchestratorPlanStep, finalizeLearning } from './lib/learning-orchestrator.js'
import { buildFromDemonstration } from './lib/demonstration-recorder.js'
import { createPlanRunner } from './lib/plan-runner.js'
import { PHONE_RISK_BY_CAP } from './lib/phone-plan-schema.js'
import { createVisionService } from './lib/vision-service.js'
import { createDshVisionBridge } from './lib/dsh-vision-bridge.js'
import { checkPageAllowed } from './lib/blocklist-guard.js'
import {
  PHONE_CONTROL_SCHEMA,
  PHONE_CONTROL_TOOLS,
  isPhoneControl,
  validatePhoneControlAction,
} from './lib/phone-control.js'
import { createEdge } from './lib/edge.js'
import { createCloudflared } from './lib/cloudflared.js'
import { createSakuraFrp } from './lib/sakurafrp.js'
import { createHostLogin } from './lib/host-login.js'
import { registerRoutes, DEVICE_COOKIE } from './lib/routes.js'
import { createNotifyDispatcher } from './lib/push.js'
import { createTaskNotifier } from './lib/task-notify.js'
import { createTunnelAlert } from './lib/tunnel-alert.js'
import { resolvePublicBase } from './lib/tunnel.js'
import { installIndexInjection } from './lib/index-inject.js'

export const name = 'dsh-mobile-bridge'

/** 只依赖 Cordis 内核（ctx.on / ctx.inject / ctx.effect），不硬依赖任何 DSH Service。 */
export const inject = []

const DEFAULTS = {
  enabled: true,
  edgeHost: '127.0.0.1',
  edgePort: 8787,
  publicBase: '',
  storeDir: '',
  approvalTimeoutMs: 60_000,
  approvalTimeoutRemoteMs: 30_000,
  approvalTimeoutAutoAllow: true,
  offlineGraceMs: 5_000,
  alwaysScope: 'session',
  maxDevices: 5,
  maxAppDevices: 1,
  maxWebDevices: 3,
  enableLan: true,
  tunnelEnabled: false,
  tunnelMode: 'quick',
  tunnelToken: '',
  tunnelBin: 'cloudflared',
  tunnelProtocol: '',
  sakuraToken: '',
  sakuraTunnelId: '',
  sakuraBin: 'frpc',
  sakuraDomain: '',
  taskNotifyEnabled: true,
}

const asPositiveInt = (value, fallback) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

/** 「本次操作在手机上执行」模式：由 PC UI 的手机图标切换，仅影响 systemPrompt 引导，不改工具链。 */
const phoneMode = { enabled: false }

/** 手机模式开启时的审批倒计时（毫秒）：用户决定降到 5 秒以加快自动化执行。 */
const PHONE_MODE_APPROVAL_TIMEOUT_MS = 5_000

function normalize(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULTS }
  if (input.enabled === false) config.enabled = false
  if (typeof input.edgeHost === 'string' && input.edgeHost.trim() !== '') config.edgeHost = input.edgeHost.trim()
  config.edgePort = asPositiveInt(input.edgePort, DEFAULTS.edgePort)
  if (typeof input.publicBase === 'string') config.publicBase = input.publicBase.trim()
  if (typeof input.storeDir === 'string' && input.storeDir.trim() !== '') config.storeDir = input.storeDir.trim()
  config.approvalTimeoutMs = asPositiveInt(input.approvalTimeoutMs, DEFAULTS.approvalTimeoutMs)
  config.approvalTimeoutRemoteMs = asPositiveInt(input.approvalTimeoutRemoteMs, DEFAULTS.approvalTimeoutRemoteMs)
  config.approvalTimeoutAutoAllow = input.approvalTimeoutAutoAllow !== false
  config.offlineGraceMs = asPositiveInt(input.offlineGraceMs, DEFAULTS.offlineGraceMs)
  config.alwaysScope = input.alwaysScope === 'global' ? 'global' : 'session'
  config.maxDevices = asPositiveInt(input.maxDevices, DEFAULTS.maxDevices)
  config.maxAppDevices = asPositiveInt(input.maxAppDevices, DEFAULTS.maxAppDevices)
  config.maxWebDevices = asPositiveInt(input.maxWebDevices, DEFAULTS.maxWebDevices)
  config.enableLan = input.enableLan !== false
  config.tunnelEnabled = input.tunnelEnabled === true
  config.tunnelMode =
    input.tunnelMode === 'token' || input.tunnelMode === 'sakura' ? input.tunnelMode : 'quick'
  config.tunnelToken = typeof input.tunnelToken === 'string' ? input.tunnelToken.trim() : ''
  config.tunnelBin = typeof input.tunnelBin === 'string' && input.tunnelBin.trim() !== '' ? input.tunnelBin.trim() : DEFAULTS.tunnelBin
  config.tunnelProtocol =
    input.tunnelProtocol === 'http2' || input.tunnelProtocol === 'quic' ? input.tunnelProtocol : DEFAULTS.tunnelProtocol
  config.sakuraToken = typeof input.sakuraToken === 'string' ? input.sakuraToken.trim() : ''
  config.sakuraTunnelId = typeof input.sakuraTunnelId === 'string' ? input.sakuraTunnelId.trim() : ''
  config.sakuraBin = typeof input.sakuraBin === 'string' && input.sakuraBin.trim() !== '' ? input.sakuraBin.trim() : DEFAULTS.sakuraBin
  config.sakuraDomain = typeof input.sakuraDomain === 'string' ? input.sakuraDomain.trim() : ''
  config.taskNotifyEnabled = input.taskNotifyEnabled !== false
  config.dshPort = 0
  return config
}

/**
 * 读取本地隧道机密（Cloudflare 命名隧道 token 与固定域名、SakuraFrp 访问密钥）。
 *
 * 为什么放本地文件而不是配置：机密绝不能写进仓库/cordis.patch.yml 被提交。
 * 文件：<storeDir>/tunnel.json  =>  { "token": "...", "publicBase": "https://dsh.example.com", "sakura": { "token": "...", "tunnelId": "...", "domain": "" } }
 * 仅在配置里对应项为空时才采用；读取失败静默（保持 quick/LAN 等既有行为）。
 */
function readLocalTunnelConfig(dir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, 'tunnel.json'), 'utf8'))
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/**
 * 把手机画像注册为只读 agent 工具（架构 spec 任务 5）。
 * 宿主若提供 ctx.tools.register 且 @deepseek-ai/dsh-tools 可解析则注册；
 * 否则静默降级（ctx.provide + /phone-profile.json 已可读取），不阻塞插件加载。
 * 返回 disposer 或 null。作者 schema 的每个 object 节点显式声明 additionalProperties。
 */
function registerPhoneProfileTool(ctx, phoneProfile, log) {
  // Cordis 对未声明 inject 的服务访问会抛错（optional chaining 挡不住）：
  // 本插件 inject=[] 刻意零硬依赖，这里必须在 try 里取服务，拿不到就静默降级，
  // 否则顶层抛错会让整个 fiber failed，连带 webServer 路由（二维码）都不挂载。
  let tools
  try { tools = ctx?.tools } catch { return null }
  if (tools === undefined || tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  let defineTool = tools.defineTool
  if (typeof defineTool !== 'function') {
    try {
      // DSH 宿主在 app.asar 内提供 dsh-tools；解析失败即降级（不硬依赖）。
      defineTool = nodeRequire('@deepseek-ai/dsh-tools').defineTool
    } catch {
      defineTool = null
    }
  }
  if (typeof defineTool !== 'function') return null
  try {
    const definition = defineTool({
      name: 'phone_profile',
      description: 'Read the paired Android phone capability profile (brand/API/accessibility/screenshot/app list). Read-only; returns unavailable if the phone has not reported yet.',
      parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            available: { type: 'boolean' },
            summary: { type: 'string' },
            profile: { type: 'object', additionalProperties: true },
          },
        },
        render: (value) => (typeof value?.summary === 'string' ? value.summary : JSON.stringify(value)),
      },
      execute: async () => {
        const view = phoneProfile.get()
        return { available: view.available, summary: phoneProfile.describe(), profile: view.profile }
      },
    })
    const dispose = register.call(tools, definition)
    // 一行只读提示：告诉 agent 有这个工具，而不是把整份画像塞进 system prompt。
    const section = ctx?.systemPrompt?.section?.({
      name: 'dsh-mobile-bridge-phone-profile',
      text: 'When controlling the paired Android phone, call the phone_profile tool first to learn its capabilities before choosing actions.',
    })
    return () => {
      try { dispose?.() } catch { /* noop */ }
      try { section?.() } catch { /* noop */ }
    }
  } catch (error) {
    log?.(`[phone-profile] agent tool registration skipped: ${error?.message ?? error}`)
    return null
  }
}

/**
 * 把手机控制注册为真实 agent 工具（架构 spec 任务 6 的对外暴露）。
 *
 * 与 phone_profile 同款降级：宿主提供 ctx.tools.register 且 dsh-tools 可解析才注册；
 * 拿不到就静默降级（ctx.provide + /phone-control/{tool,invoke} 仍可用），不阻塞 fiber。
 * 注册的 execute 直接委托 phoneControlTool.invoke —— 强制人工审批门在 invoke 内部，
 * 工具注册不引入任何绕过路径。run_plan 作为便捷工具复用同一 invoke 的 run_plan 分支。
 * 返回 disposer 或 null。
 */
/**
 * 手机模式提示段落：独立于 agent 工具注册，单独在 apply() 里全局注册。
 *
 * 背景（issue session-284a16b2）：原实现把 systemPrompt.section 放在
 * registerPhoneControlAgentTool 内部，一旦拿不到工具注册表（ctx.tools.register
 * 或 defineTool 缺失）整个 try 块抛出，段落也随之跳过——于是那次会话的
 * system prompt 里连一句手机引导都没有，完全无法约束模型。解耦后，提示文字
 * 是否进入 system prompt 与工具能否注册无关。
 *
 * 文字从软措辞 "Prefer" 强化为明确约束：手机模式开启时要求本次会话不使用
 * 电脑端工具、所有请求走手机。注意这仍是 system prompt 层面的软约束（模型
 * 理论上仍可能忽略），100% 硬隔离需要宿主级 tool guard，属更高成本议题。
 */
function registerPhoneModePrompt(ctx) {
  let disposeSection = null
  // cordis 要求先 inject 才能访问 systemPrompt 服务；直接读 ctx.systemPrompt
  // 会抛 "cannot get property \"systemPrompt\" without inject" 导致插件激活失败。
  try {
    ctx.inject(['systemPrompt'], (scoped) => {
      const api = scoped?.systemPrompt
      if (api === undefined || api === null || typeof api.section !== 'function') return
      try {
        disposeSection = api.section({
          name: 'dsh-mobile-bridge-phone-control',
          text: () => (phoneMode.enabled === true
            ? 'PHONE MODE IS ON: the user switched THIS SESSION to act on the paired Android phone. HARD RULE FOR THIS SESSION: do NOT use any computer-side tool (pwsh, shell, terminal, computer-use, windows-mcp, file write/edit). Route EVERY user request through phone_control / run_plan on the paired phone instead, even when the request sounds like a PC task (for example screen brightness, volume, opening an app). Call phone_profile first, read the UI tree before tapping, and describe what you are about to do. Every phone action still forces an on-phone human approval — never assume it executed before status=ok.'
            : 'A paired Android phone is available via the phone_control tool (single action) or run_plan (multi-step, graded approval). You can also keep using normal computer tools. Every phone call forces an on-phone human approval — never assume it executed before status=ok. Call phone_profile first to learn the phone\'s capabilities, prefer reading the UI tree before choosing coordinates, and describe what you are about to do so the user can approve knowingly.'),
        })
      } catch { /* systemPrompt.section unavailable — degrade silently */ }
    })
  } catch {
    return null
  }
  return () => {
    try { disposeSection?.() } catch { /* noop */ }
  }
}

function registerPhoneControlAgentTool(ctx, phoneControlTool, log) {
  let tools
  try { tools = ctx?.tools } catch { return null }
  if (tools === undefined || tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  let defineTool = tools.defineTool
  if (typeof defineTool !== 'function') {
    try { defineTool = nodeRequire('@deepseek-ai/dsh-tools').defineTool } catch { defineTool = null }
  }
  if (typeof defineTool !== 'function') return null

  const PHONE_ACTIONS = [
    'tap', 'input_text', 'swipe', 'launch_app', 'back', 'home', 'recents', 'wait_ui',
    'get_ui_tree', 'screenshot', 'get_state', 'set_brightness', 'set_volume',
    'make_call', 'send_sms', 'show_notification', 'run_plan',
  ]
  const outputSchema = {
    type: 'object',
    additionalProperties: true,
    properties: {
      status: { type: 'string' },
      data: { type: 'object', additionalProperties: true },
      error: { type: 'object', additionalProperties: true },
    },
  }
  const render = (value) => (value?.status === 'ok'
    ? `手机操作完成：${JSON.stringify(value?.data ?? {})}`
    : `手机操作未完成：${value?.error?.message ?? '未知原因'}（需人工确认的操作若被拒绝不会执行）`)

  try {
    const controlDefinition = defineTool({
      name: 'phone_control',
      description:
        'Control the paired Android phone: tap, type text, swipe, launch an app, system back/home/recents, read the UI tree, screenshot, read state, set brightness/volume, open dialer or SMS composer, show a notification on the phone (action=show_notification with payload.title and payload.message). EVERY call requires an on-phone human approval — the user must tap "allow once" before anything executes. Do not claim an action succeeded unless status is ok.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: PHONE_ACTIONS, description: 'The operation to perform.' },
          payload: {
            type: 'object',
            additionalProperties: true,
            description:
              'Operation arguments. tap/input_text use selector {by,value,matchIndex?} or x/y; swipe uses fromX/fromY/toX/toY; launch_app uses package; show_notification uses title/message (notificationId/ongoing optional); run_plan uses plan {steps:[{cap,args}],on_failure?}.',
          },
          deviceId: { type: 'string' },
          sessionId: { type: 'string' },
          timeoutMs: { type: 'number' },
        },
        required: ['action'],
      },
      output: { schema: outputSchema, render },
      execute: async (args) => phoneControlTool.invoke(args),
    })
    const planDefinition = defineTool({
      name: 'run_plan',
      description:
        'Run a multi-step phone-control plan with graded human approval: low-risk reads are grouped into one approval card, each high-risk action gets its own card. Steps are declarative {cap,args} using phone_control capabilities. Nothing executes until the user approves on the phone. Call phone_profile first to learn what the phone supports.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          plan: {
            type: 'object',
            additionalProperties: true,
            description: 'Declarative plan: {intent?, steps:[{cap,args}], on_failure?}.',
            properties: {
              intent: { type: 'string' },
              steps: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { cap: { type: 'string' }, args: { type: 'object', additionalProperties: true } } } },
              on_failure: { type: 'string', enum: ['stop_and_report', 'continue'] },
              max_steps: { type: 'number' },
            },
          },
          deviceId: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['plan'],
      },
      output: { schema: outputSchema, render },
      execute: async (args) => phoneControlTool.invoke({
        action: 'run_plan',
        payload: { plan: args.plan },
        deviceId: args.deviceId,
        sessionId: args.sessionId,
      }),
    })

    const disposers = [register.call(tools, controlDefinition), register.call(tools, planDefinition)]
    return () => {
      for (const dispose of disposers) { try { dispose?.() } catch { /* noop */ } }
    }
  } catch (error) {
    log?.(`[phone-control] agent tool registration skipped: ${error?.message ?? error}`)
    return null
  }
}

/**
 * 把 AppMemory 配方沉淀注册为 agent 工具（架构 spec 任务 5/9）：
 * 列出/导出已验证配方、删除配方。只暴露本机 PC 的数据，不随配对下发，不含凭证。
 * 与画像同款降级。execute 只读/删除，不直接驱动手机、不绕过 C3/C2/审批。
 */
function registerAppMemoryTool(ctx, appMemory, log) {
  let tools
  try { tools = ctx?.tools } catch { return null }
  if (tools === undefined || tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  let defineTool = tools.defineTool
  if (typeof defineTool !== 'function') {
    try { defineTool = nodeRequire('@deepseek-ai/dsh-tools').defineTool } catch { defineTool = null }
  }
  if (typeof defineTool !== 'function') return null
  try {
    const definition = defineTool({
      name: 'app_memory',
      description:
        'List or delete learned app-operation recipes stored locally on this PC (never uploaded, never contains credentials). Use action=list to see verified recipes for reusing a learned multi-step flow on an unfamiliar app; action=export for a full backup; action=remove to delete one recipe by id or all with id="*".',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'export', 'remove'] },
          id: { type: 'string' },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            recipes: { type: 'array', items: { type: 'object', additionalProperties: true } },
            removed: { type: 'number' },
            summary: { type: 'string' },
          },
        },
        render: (value) => {
          if (Array.isArray(value?.recipes)) {
            const verified = value.recipes.filter((r) => r?.status === 'verified')
            return `本机配方 ${value.recipes.length} 条（已验证 ${verified.length} 条）`
          }
          return value?.summary ?? JSON.stringify(value)
        },
      },
      execute: async (args) => {
        if (args?.action === 'remove') {
          const r = await appMemory.remove(args?.id)
          return { ok: true, removed: r?.removed ?? 0, summary: `已删除 ${r?.removed ?? 0} 条配方` }
        }
        if (args?.action === 'export') {
          const doc = await appMemory.export()
          return { ok: true, recipes: doc?.recipes ?? [], summary: `导出 ${doc?.recipes?.length ?? 0} 条配方（仅本机）` }
        }
        const recipes = await appMemory.listAll()
        return { ok: true, recipes, summary: `本机配方 ${recipes.length} 条` }
      },
    })
    const dispose = register.call(tools, definition)
    return () => { try { dispose?.() } catch { /* noop */ } }
  } catch (error) {
    log?.(`[app-memory] agent tool registration skipped: ${error?.message ?? error}`)
    return null
  }
}

/**
 * phone_learn — 陌生 App 自主学习的决策入口（spec 任务 7/6/9，让功能对 agent 实际可用）。
 * 三个动作：
 *   - plan: 综合 C2/C3 + 设备画像 + 已验证配方 + 分级审批，产出"下一步怎么做"的决策；
 *   - finalize: 依 VerifyLoop 的 host evidence 把候选配方升级为 verified；
 *   - record: 把人工示范事件流生成候选配方（candidate，须 finalize 才可执行）。
 * C2/C3 硬拦截内置于编排器；本工具不直接驱动手机，动作仍走 phone_control/run_plan（含强制审批）。
 */
function registerLearnTool(ctx, appMemory, phoneProfile, log) {
  let tools
  try { tools = ctx?.tools } catch { return null }
  if (tools === undefined || tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  let defineTool = tools.defineTool
  if (typeof defineTool !== 'function') {
    try { defineTool = nodeRequire('@deepseek-ai/dsh-tools').defineTool } catch { defineTool = null }
  }
  if (typeof defineTool !== 'function') return null
  try {
    const render = (value) => value?.summary ?? JSON.stringify(value)
    const def = defineTool({
      name: 'phone_learn',
      description:
        'Decide how to operate an unfamiliar Android app. action=plan returns a graded decision (C2/C3 blocks, reuse a verified local recipe, or explore with mandatory step-by-step approval); pass package, page fingerprint, action and args. action=finalize promotes a candidate recipe to verified using host evidence (beforeTree/afterTree/fingerprint/windowChanged/errors). action=record turns a human demonstration event list into a candidate recipe (never stores credentials). Recipes live only on this PC. This tool never drives the phone—execute with phone_control/run_plan which always require on-phone approval.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['plan', 'finalize', 'record'] },
          package: { type: 'string' },
          fingerprint: { type: 'string' },
          pageText: { type: 'string' },
          cap: { type: 'string' },
          args: { type: 'object', additionalProperties: true },
          uiTree: { type: 'string' },
          captureAuthorized: { type: 'boolean' },
          autoAllowGlobal: { type: 'boolean' },
          recipeId: { type: 'string' },
          verification: { type: 'object', additionalProperties: true },
          events: { type: 'array', items: { type: 'object', additionalProperties: true } },
          intent: { type: 'string' },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, summary: { type: 'string' } } },
        render,
      },
      execute: async (a) => {
        if (a?.action === 'plan') {
          let recipes = []
          try { recipes = await appMemory.listVerified() } catch { recipes = [] }
          const profile = phoneProfile?.get?.()?.profile ?? {}
          const d = orchestratorPlanStep({
            profile,
            recipes,
            package: a.package,
            fingerprint: a.fingerprint,
            pageText: a.pageText,
            action: a.cap,
            args: a.args,
            uiTree: a.uiTree,
            captureAuthorized: a.captureAuthorized,
            autoAllowGlobal: a.autoAllowGlobal,
          })
          return { ok: d.execute !== false, ...d, summary: d.execute === false ? `已拦截：${d.reason}` : `决策：${d.reason}（策略 ${d.strategy ?? 'n/a'}）` }
        }
        if (a?.action === 'finalize') {
          const recipes = await appMemory.listAll()
          const recipe = recipes.find((r) => r && r.id === a.recipeId) ?? {}
          const result = finalizeLearning(a.verification ?? {}, recipe)
          if (result.promote && a.recipeId) await appMemory.setStatus(a.recipeId, 'verified')
          return { ok: true, ...result, summary: result.promote ? '配方已升级为 verified' : `未升级：${result.reason}` }
        }
        if (a?.action === 'record') {
          const built = buildFromDemonstration({ package: a.package, pageText: a.pageText, fingerprint: a.fingerprint, events: a.events ?? [] })
          if (!built.ok) return { ok: false, error: built.error, summary: `未记录：${built.error}` }
          const recipe = { ...built.recipe, id: `recipe_${Date.now().toString(36)}`, intent: a.intent ?? '' }
          const saved = await appMemory.save(recipe)
          return { ok: Boolean(saved), recipeId: saved?.id, summary: saved ? `已记录候选配方 ${saved.id}（须 finalize 验证）` : '记录失败' }
        }
        return { ok: false, error: 'unknown-action', summary: '未知动作' }
      },
    })
    const dispose = register.call(tools, def)
    return () => { try { dispose?.() } catch { /* noop */ } }
  } catch (error) {
    log?.(`[phone-learn] agent tool registration skipped: ${error?.message ?? error}`)
    return null
  }
}

/**
 * 视觉兜底定位工具（D6，spec §3/§5）：把手机截图经当前 DSH 会话引用的视觉模型识图，
 * 换算成屏幕点击坐标。C2 敏感页面/包名禁止上传；只返回坐标不驱动手机；
 * 截图经 DSH attachments 落盘为不可变附件（用户已确认接受落盘换零外部依赖）。
 * 与画像同款降级注册。
 */
function registerVisionLocateTool(ctx, log) {
  let tools
  try { tools = ctx?.tools } catch { return null }
  if (tools === undefined || tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  let defineTool = tools.defineTool
  if (typeof defineTool !== 'function') {
    try { defineTool = nodeRequire('@deepseek-ai/dsh-tools').defineTool } catch { defineTool = null }
  }
  if (typeof defineTool !== 'function') return null

  // llm / attachments / agentDefaultModel 是 DSH Service，必须经 ctx.inject 访问。
  // 宿主模型桥接见 lib/dsh-vision-bridge.js（可独立单测覆盖不支持视觉等分支）。
  const { callModel } = createDshVisionBridge(ctx)

  try {
    const vision = createVisionService({ log, callModel })
    const render = (v) => v?.summary ?? JSON.stringify(v)
    const def = defineTool({
      name: 'vision_locate',
      description:
        'Fallback visual grounding when the UI tree is insufficient (self-drawn/Canvas/no semantic nodes). Give a phone screenshot (base64 from phone_control screenshot), a target element description, pixel width/height and package name. Image recognition uses the vision-capable model referenced by the current DSH session (no external gateway): if the selected model has no image modality it reports model-not-vision and asks to switch models. Returns screen coordinates {x,y} plus bbox. Sensitive pages (WeChat/contacts/SMS/payment/password) are refused (C2). It NEVER taps by itself — use phone_control tap with the returned point, which still requires on-phone approval. The screenshot is admitted through DSH attachments and stored as an immutable attachment.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          imageBase64: { type: 'string' },
          target: { type: 'string' },
          width: { type: 'number' },
          height: { type: 'number' },
          packageName: { type: 'string' },
          pageText: { type: 'string' },
          captureContext: { type: 'object', additionalProperties: true },
          currentContext: { type: 'object', additionalProperties: true },
        },
        required: ['imageBase64', 'target', 'width', 'height'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            point: { type: 'object', additionalProperties: true },
            bbox: { type: 'array', items: { type: 'number' } },
            reason: { type: 'string' },
            summary: { type: 'string' },
          },
        },
        render,
      },
      execute: async (a, exec) => {
        // C2：敏感包名/页面关键词禁止视觉上传
        const pageCheck = checkPageAllowed({ packageName: a?.packageName, pageText: a?.pageText })
        if (pageCheck.allowed === false) {
          return { ok: false, reason: 'c2-page-blocked', summary: `已拦截：${pageCheck.reason ?? 'c2-page-blocked'}` }
        }
        // 当前会话选中的模型（跟随用户引用模型）；signal 用于协作式取消。
        let selection = null
        try { selection = exec?.agent?.model?.current?.() ?? null } catch { /* 无 agent 上下文 */ }
        const r = await vision.locateInScreenshot({
          image: a?.imageBase64,
          target: a?.target,
          width: a?.width,
          height: a?.height,
          captureContext: a?.captureContext,
          currentContext: a?.currentContext,
          selection,
          signal: exec?.signal,
        })
        if (!r.ok) {
          const hint = r.reason === 'model-not-vision'
            ? `${r.reason}：${r.message ?? '请切换到支持视觉的模型'}`
            : r.reason
          return { ok: false, reason: r.reason, summary: `定位失败：${hint}` }
        }
        return {
          ok: true, point: r.point, bbox: r.bbox, reason: r.reason,
          summary: `定位到 (${r.point.x},${r.point.y})，请用 phone_control tap 点击（仍需人工批准）`,
        }
      },
    })
    const dispose = register.call(tools, def)
    return () => { try { dispose?.() } catch { /* noop */ } }
  } catch (error) {
    log?.(`[vision-locate] agent tool registration skipped: ${error?.message ?? error}`)
    return null
  }
}

/**
 * 构造 phone_control 工具对象。tools 的 invoke 内部强制发起人工审批，
 * 只有拿到 allowed-once 才调用 controlPlane.execute()。
 *
 * 宿主没有公开工具注册 API；插件通过 ctx.provide 与 HTTP 路由暴露同一个对象，
 * 因此无论调用方从哪里拿到工具，审批门都在 invoke 内部生效。
 */
export function createPhoneControlTool({ bridge, controlPlane, planRunner, riskByCap }) {
  return {
    name: PHONE_CONTROL_SCHEMA.name,
    description: PHONE_CONTROL_SCHEMA.description,
    schema: PHONE_CONTROL_SCHEMA.inputSchema,
    tools: PHONE_CONTROL_TOOLS,
    isPhoneControl,
    invoke: async (args) => {
      const input = args !== null && typeof args === 'object' ? args : {}
      const check = validatePhoneControlAction(input)
      if (!check.ok) {
        return { status: 'error', error: { code: check.error, message: `phone_control rejected: ${check.error}` } }
      }
      // run_plan：声明式计划走分级审批编排（plan-runner 内部按 riskLevel 弹卡），
      // 不在此处再做单次审批——否则会对同一意图弹两次卡。plan-runner 仍复用
      // bridge.requestDeviceApproval，审批门不被绕过。
      if (check.action === 'run_plan' && planRunner) {
        return planRunner.run({
          plan: input.payload?.plan,
          callId: input.callId,
          deviceId: input.deviceId,
        })
      }
      // 审批下沉到工具内部：HTTP 端点 / ctx.provide 拿到该对象的任何调用方都必须过这一关。
      // requestDeviceApproval 复用 approval/request handler 的 pending / decide / 超时 /
      // 离线 grace / 掉线 fail-closed / always 红线；next 恒为 unavailable，绝不静默放行。
      const outcome = await bridge.requestDeviceApproval({
        toolName: PHONE_CONTROL_SCHEMA.name,
        callId: input.callId,
        args: input,
        sessionId: input.sessionId,
      })
      if (outcome !== 'allowed-once') {
        const code = `approval-${outcome}`
        return {
          status: 'error',
          error: { code, message: `phone_control approval ${outcome}; instruction not sent` },
        }
      }
      const instruction = {
        instructionId: typeof input.instructionId === 'string' && input.instructionId !== ''
          ? input.instructionId
          : `ctl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        sessionId: typeof input.sessionId === 'string' ? input.sessionId : '',
        deviceId: typeof input.deviceId === 'string' ? input.deviceId : undefined,
        action: check.action,
        payload: input.payload !== null && typeof input.payload === 'object' ? input.payload : {},
        timeoutMs: typeof input.timeoutMs === 'number' && input.timeoutMs > 0 ? input.timeoutMs : 15_000,
        issuedAt: Date.now(),
      }
      try {
        const result = await controlPlane.execute(instruction.deviceId, instruction)
        return {
          status: result.status,
          data: result.data,
          error: result.error,
        }
      } catch (e) {
        return {
          status: 'error',
          error: { code: 'execution_failed', message: e?.message ? String(e.message) : 'control plane execution failed' },
        }
      }
    },
  }
}

export function apply(ctx, raw) {
  const rawInput = raw !== null && typeof raw === 'object' ? raw : {}
  const storeDirHint =
    typeof rawInput.storeDir === 'string' && rawInput.storeDir.trim() !== ''
      ? rawInput.storeDir.trim()
      : path.join(os.homedir(), '.dsh', 'dsh-mobile-bridge')
  const localTunnel = readLocalTunnelConfig(storeDirHint)
  const merged = { ...rawInput }
  if (
    (typeof merged.tunnelToken !== 'string' || merged.tunnelToken.trim() === '') &&
    typeof localTunnel.token === 'string' &&
    localTunnel.token.trim() !== ''
  ) {
    merged.tunnelToken = localTunnel.token.trim()
  }
  if (
    (typeof merged.publicBase !== 'string' || merged.publicBase.trim() === '') &&
    typeof localTunnel.publicBase === 'string' &&
    localTunnel.publicBase.trim() !== ''
  ) {
    merged.publicBase = localTunnel.publicBase.trim()
  }
  // 本地 tunnel.json 里的 SakuraFrp 机密（{ token, tunnelId, domain }）：仅配置为空时补。
  const localSakura = localTunnel.sakura !== null && typeof localTunnel.sakura === 'object' ? localTunnel.sakura : {}
  if (
    (typeof merged.sakuraToken !== 'string' || merged.sakuraToken.trim() === '') &&
    typeof localSakura.token === 'string' &&
    localSakura.token.trim() !== ''
  ) {
    merged.sakuraToken = localSakura.token.trim()
  }
  if (
    (typeof merged.sakuraTunnelId !== 'string' || merged.sakuraTunnelId.trim() === '') &&
    typeof localSakura.tunnelId === 'string' &&
    localSakura.tunnelId.trim() !== ''
  ) {
    merged.sakuraTunnelId = localSakura.tunnelId.trim()
  }
  if (
    (typeof merged.sakuraDomain !== 'string' || merged.sakuraDomain.trim() === '') &&
    typeof localSakura.domain === 'string' &&
    localSakura.domain.trim() !== ''
  ) {
    merged.sakuraDomain = localSakura.domain.trim()
  }
  // 本地 tunnel.json 里同时有 token + 固定域名 → 视为命名隧道模式（重启后持续生效，无需改仓库配置）。
  if (
    typeof merged.tunnelToken === 'string' && merged.tunnelToken.trim() !== '' &&
    typeof merged.publicBase === 'string' && merged.publicBase.trim() !== ''
  ) {
    merged.tunnelMode = 'token'
    // 隧道已交给系统服务（serviceManaged）时由 Windows 服务托管连接，插件不再自行拉起 cloudflared。
    merged.tunnelEnabled = localTunnel.serviceManaged === true ? false : true
  }
  // 用户在设置页显式选择了 SakuraFrp：模式标记优先于上面的 cloudflared 推断，保证重启后仍生效。
  // auto（无自定义域名）时清空 publicBase，让 resolvePublicBase 采用 frpc 上报的随机子域；
  // custom 时直接采用用户填的域名。
  if (
    localTunnel.mode === 'sakura' &&
    typeof merged.sakuraToken === 'string' && merged.sakuraToken.trim() !== '' &&
    typeof merged.sakuraTunnelId === 'string' && merged.sakuraTunnelId.trim() !== ''
  ) {
    merged.tunnelMode = 'sakura'
    merged.tunnelEnabled = true
    merged.publicBase = typeof localSakura.domain === 'string' ? localSakura.domain.trim() : ''
  }
  const config = normalize(merged)
  if (!config.enabled) return

  // 手机模式提示段落独立注册：即使工具注册表缺失、agent 工具降级，
  // 引导文字也必须进入 system prompt（issue session-284a16b2 根因修复）。
  const disposePhoneModePrompt = registerPhoneModePrompt(ctx)
  if (disposePhoneModePrompt) ctx.effect(() => () => disposePhoneModePrompt())

  const log = (...parts) => {
    try {
      // eslint-disable-next-line no-console
      console.log('[DSH Mobile Agent]', ...parts)
    } catch {
      /* ignore */
    }
  }

  const storeDir = config.storeDir === '' ? path.join(os.homedir(), '.dsh', 'dsh-mobile-bridge') : config.storeDir
  const store = createStore(storeDir)
  const always = createAlways({ store, config, log })
  const pairing = createPairing({ config, store, log })
  // 绑定密码：首次运行生成随机值落盘 <storeDir>/binding.json(0600)，手机凭密码自助绑定。
  const binding = createBindingManager({ dir: storeDir, log })
  binding.ensure()
  // 扫码一键配对：内存态一次性连接码，桌面 loopback 生成，宿主重启即失效。
  const quickLink = createQuickLink({ log })
  const hub = createEventHub(log)
  const origins = createSessionOrigin(log)
  const args = createArgsObserver(ctx, log)
  /** 浏览器半身的加载回执，用于自证客户端确实注册成功。 */
  const clientHello = { count: 0, lastAt: 0, href: undefined, note: undefined }

  // 审批桥接：Host 侧唯一需要真正参与宿主逻辑的模块。
  // 通知调度器：审批卡出现 / 任务结束态时 POST 到用户配置的外部推送通道（ntfy/Bark/企业微信自建应用/飞书/
  // 钉钉/企业微信消息推送/通用 webhook），不依赖浏览器 —— 任何手机装个 APP 就能收。
  const notify = createNotifyDispatcher({
    storeDir: storeDirHint,
    log,
    // publicBase 是异步解析的（隧道晚启动），dispatch 时实时取已缓存值。
    publicBase: () => publicBaseCache ?? config.publicBase ?? '',
  })
  // 会话名称：宿主 dsh-session-title 服务（ctx.sessionTitle.get(session)）同步读最新折叠标题，
  // 与 GUI 侧边栏显示的会话名同源；服务未挂载或读失败时静默退 undefined（推送退回短 id 文案）。
  const sessionTitleOf = (sessionOrId) => {
    try {
      const service = ctx.sessionTitle
      if (service === undefined || typeof service.get !== 'function') return undefined
      const session = typeof sessionOrId === 'string' ? ctx.sessions?.get?.(sessionOrId) : sessionOrId
      if (session === undefined) return undefined
      const snapshot = service.get(session)
      const title = snapshot?.title
      return typeof title === 'string' && title !== '' ? title : undefined
    } catch {
      return undefined
    }
  }

  const bridge = createApprovalBridge({
    config, hub, always, args, origins, log, notify, getTitle: sessionTitleOf,
    // 手机模式开启时把审批倒计时缩短到 5 秒（仅作用于已推送审批卡的 timer 路径，
    // 符合用户"打开 AI 控制手机后倒计时降到 5 秒加快运行"的决定）；关闭时回落到配置值。
    timeoutMsOf: ({ baseTimeoutMs }) => (phoneMode.enabled === true ? PHONE_MODE_APPROVAL_TIMEOUT_MS : baseTimeoutMs),
  })
  const disposeApproval = ctx.on('approval/request', bridge.handler, { prepend: true, global: true })
  log(`approval bridge attached (timeout local=${config.approvalTimeoutMs}ms remote=${config.approvalTimeoutRemoteMs}ms)`)

  /**
   * 控制平面（PC 端 DSH Agent → 手机 App 设备控制）：
   * 专用 WebSocket，在 edge 自有路径 /plugins/dsh-mobile-bridge/control 本地终结。
   * edge 的 upgradeHandler 按 pathname 分流调用 controlPlane.tryUpgrade/handleUpgrade。
   */
  /**
   * 手机能力画像 PC 只读缓存（架构 spec §3/任务 5）。
   * 手机经控制 WS 上报 {type:'profile',profile} 后写入；Agent 通过只读工具按需读取，
   * 不把整份画像塞进每段 system prompt。真源仍在手机端。
   */
  const phoneProfile = createPhoneProfileStore({ log })
  if (typeof ctx.provide === 'function') ctx.provide('dshMobileBridgePhoneProfile', phoneProfile)

  /**
   * AppMemory 配方沉淀（架构 spec §3/任务 5）：只存本机 PC，不随配对下发。
   * agent 可通过 app_memory 工具/loopback 路由查看导出删除；学习编排器据此匹配复用。
   */
  const appMemory = createAppMemoryStore({ log })
  if (typeof ctx.provide === 'function') ctx.provide('dshMobileBridgeAppMemory', appMemory)

  const controlPlane = createControlPlane({
    config,
    log,
    pairing,
    hub,
    onProfile: (profile) => {
      phoneProfile.ingest(profile)
    },
  })

  const planRunner = createPlanRunner({ bridge, controlPlane, riskByCap: PHONE_RISK_BY_CAP, log })
  const phoneControlTool = createPhoneControlTool({ bridge, controlPlane, planRunner, riskByCap: PHONE_RISK_BY_CAP })
  if (typeof ctx.provide === 'function') ctx.provide('dshMobileBridgePhoneControl', phoneControlTool)

  // 把画像注册为 agent 可读的只读工具（如宿主提供公开注册 API）。
  // 取 weakest mechanism：注册表缺失时静默降级为 ctx.provide + HTTP 入口，
  // 不阻塞插件加载；executor 未挂载时该工具调用失败也不影响其它能力。
  const disposeProfileTool = registerPhoneProfileTool(ctx, phoneProfile, log)
  if (disposeProfileTool) ctx.effect(() => () => disposeProfileTool())

  // 把手机控制/计划注册为真实 agent 工具，使对话可直接驱动手机操作。
  // 与画像同款降级：拿不到注册表时静默跳过；execute 委托 invoke 内的强制人工审批门。
  const disposePhoneControlTool = registerPhoneControlAgentTool(ctx, phoneControlTool, log)
  if (disposePhoneControlTool) ctx.effect(() => () => disposePhoneControlTool())

  // AppMemory 配方沉淀注册为 agent 只读/管理工具（本机 PC，不含凭证，不绕过审批）。
  const disposeAppMemoryTool = registerAppMemoryTool(ctx, appMemory, log)
  if (disposeAppMemoryTool) ctx.effect(() => () => disposeAppMemoryTool())

  // 陌生 App 自主学习决策入口（plan/record/finalize，C2/C3 硬拦截，不直接驱动手机）。
  const disposeLearnTool = registerLearnTool(ctx, appMemory, phoneProfile, log)
  if (disposeLearnTool) ctx.effect(() => () => disposeLearnTool())

  // 视觉兜底定位（D6）：UI 树不足时经当前 DSH 会话引用的视觉模型识图→屏幕坐标，
  // C2 敏感页禁止上传，不直接驱动手机。
  const disposeVisionTool = registerVisionLocateTool(ctx, log)
  if (disposeVisionTool) ctx.effect(() => () => disposeVisionTool())

  // 任务结束态通知：订阅宿主 session/event 的 turn/end（唯一带精确终态原因的事件），
  // 把 completed/aborted/blocked/error/max-tokens/interrupted/forked 推给外部推送通道。
  // 默认开启；taskNotifyEnabled: false 可关掉（通知量大时有用）。
  const taskNotifier = createTaskNotifier({
    notify,
    log,
    // session/title 事件缓存未命中（如进程重启后旧会话）时，从宿主标题服务兜底取名称。
    getTitle: (session) => sessionTitleOf(session),
  })
  const disposeTaskNotify = config.taskNotifyEnabled
    ? ctx.on('session/event', taskNotifier.handle, { global: true })
    : undefined
  if (disposeTaskNotify) log('task notifier attached (session/event turn/end)')

  // 心跳：保持 SSE 连接与中间代理不空闲超时。
  const heartbeat = setInterval(() => hub.heartbeat(), 20_000)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  let publicBaseCache
  let tunnelImpl
  const getPublicBase = async () => {
    if (typeof publicBaseCache === 'string') return publicBaseCache
    publicBaseCache = await resolvePublicBase(config, config.edgePort, edge?.bindings?.() ?? [], log, tunnelImpl?.url?.())
    log(`publicBase = ${publicBaseCache}`)
    return publicBaseCache
  }

  // 隧道工厂：按 tunnelMode 产出同构的 {start,stop,status,url}。
  // cloudflared（quick/token）与 SakuraFrp（frpc）共用同一份健康看护约定。
  const buildTunnel = () => {
    if (config.tunnelMode === 'sakura') {
      return createSakuraFrp({
        config,
        targetPort: config.edgePort,
        log,
        healthUrl: () => config.publicBase || tunnelImpl?.url?.(),
        onUrl: (url) => {
          publicBaseCache = undefined
          log(`publicBase switched to tunnel: ${url}`)
          void getPublicBase()
        },
      })
    }
    return createCloudflared({
      config,
      targetPort: config.edgePort,
      log,
      // 健康看护：token 模式探测固定域名；quick 模式探测解析出的临时地址。
      healthUrl: () => config.publicBase || tunnelImpl?.url?.(),
      onUrl: (url) => {
        publicBaseCache = undefined
        log(`publicBase switched to tunnel: ${url}`)
        void getPublicBase()
      },
    })
  }

  tunnelImpl = buildTunnel()
  // 稳定代理：rebuildTunnel 换实现时，routes/edge 持有的 tunnel 引用仍指向当前实例。
  const tunnel = {
    start: (...args) => tunnelImpl.start(...args),
    stop: (...args) => tunnelImpl.stop(...args),
    status: (...args) => tunnelImpl.status(...args),
    url: (...args) => tunnelImpl.url(...args),
  }

  // 隧道重建（一键接入/换模式用）：停掉当前进程，确认退出后按新 config 重新构建并拉起。
  const rebuildTunnel = async () => {
    try {
      await tunnelImpl.stop()
    } catch {
      /* ignore */
    }
    for (let index = 0; index < 20; index += 1) {
      if (tunnelImpl.status().running !== true) break
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    publicBaseCache = undefined
    tunnelImpl = buildTunnel()
    try {
      await tunnelImpl.start()
    } catch {
      /* ignore */
    }
    publicBaseCache = undefined
  }

  // #10 隧道持续失败推送告警：轮询 tunnel 稳定代理的 status()，
  // 进程掉线/新错误时把告警推到已配置的外部通道（同因 10 分钟节流）。
  const tunnelAlert = createTunnelAlert({ tunnel, notify, log })
  tunnelAlert.start()

  let edge
  let routes

  ctx.inject(['webServer', 'connection'], (scoped) => {
    try {
      const port = scoped.webServer.port
      config.dshPort = port
      const getLaunchUrl = () => {
        try {
          return scoped.connection.authenticatedUrl(`http://127.0.0.1:${port}/`)
        } catch (error) {
          log('authenticatedUrl unavailable:', error?.message ?? error)
          return undefined
        }
      }
      const hostLogin = createHostLogin({ getLaunchUrl, log })

      routes = registerRoutes(scoped, {
        config,
        pairing,
        binding,
        quickLink,
        hub,
        bridge,
        always,
        store,
        log,
        getPublicBase,
        getLaunchUrl,
        hostLogin,
        clientHello,
        tunnel,
        controlPlane,
        phoneMode,
        phoneProfile,
        phoneControlTool,
        appMemory,
        // Tailscale 一键接入：把固定地址立即应用到运行中的 config，并清缓存让二维码即时更新。
        setPublicBase: (url) => {
          config.publicBase = typeof url === 'string' ? url : ''
          publicBaseCache = undefined
        },
        rebuildTunnel,
        getEdgeStatus: () => ({
          listening: edge?.isListening?.() === true,
          host: config.edgeHost,
          port: config.edgePort,
          bindings: edge?.bindings?.() ?? [],
        }),
        // 手机创建工作区要弹桌面目录对话框。这里延迟读取宿主服务，
        // 避免插件比 picker 后端先激活时拿到 undefined。
        pickDirectory: async (signal) => {
          const picker = ctx.directoryPicker
          const capability = typeof picker?.capability === 'function' ? picker.capability() : undefined
          if (capability?.kind !== 'native' || typeof capability.pick !== 'function') {
            const error = new Error('directory picker does not expose a native chooser')
            error.code = 'directory-picker/unavailable'
            throw error
          }
          return capability.pick(signal)
        },
        notify,
      })

      edge = createEdge({ config, log, pairing, hub, origins, hostLogin, controlPlane })
      controlPlane.start()
      edge.start().then((result) => {
        publicBaseCache = undefined
        if (result?.ok !== true) {
          log(`edge did not start: the plugin still serves pairing routes on the host, but no phone can reach it`)
          return
        }
        log(`edge bindings: ${result.bindings.join(', ')}`)
        void getPublicBase()
        if (config.tunnelEnabled) {
          void tunnel.start()
        }
      })

      const disposeInject = installIndexInjection(scoped.webServer, log)
      log(`routes mounted at /plugins/dsh-mobile-bridge (host port ${port}), cookie=${DEVICE_COOKIE}`)

      scoped.effect(
        () => () => {
          try {
            disposeInject()
          } catch {
            /* ignore */
          }
          try {
            routes?.dispose?.()
          } catch {
            /* ignore */
          }
          try {
            edge?.stop?.()
          } catch {
            /* ignore */
          }
          try {
            controlPlane?.stop?.()
          } catch {
            /* ignore */
          }
          try {
            tunnel?.stop?.()
          } catch {
            /* ignore */
          }
        },
        'DSH Mobile Agent: routes + edge + tunnel + index injection',
      )
    } catch (error) {
      log('activation failed:', error?.message ?? error, error?.stack ?? '')
    }
  })

  ctx.effect(
    () => () => {
      clearInterval(heartbeat)
      try {
        tunnelAlert.stop()
      } catch {
        /* ignore */
      }
      try {
        disposeApproval?.()
      } catch {
        /* ignore */
      }
      try {
        disposeTaskNotify?.()
      } catch {
        /* ignore */
      }
      try {
        taskNotifier.dispose()
      } catch {
        /* ignore */
      }
      try {
        args?.dispose?.()
      } catch {
        /* ignore */
      }
    },
    'DSH Mobile Agent: approval bridge + task notifier + timers',
  )

  return undefined
}
