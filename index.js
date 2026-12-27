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
import { lookup } from 'node:dns/promises'

import { createStore } from './lib/store.js'
import { createAgentRouter } from './lib/agent-router.js'
import { registerAgentRouteTool } from './lib/register-agent-route-tool.js'
import { createPhoneModeStore } from './lib/phone-mode-store.js'
import { createStarCadence } from './lib/star-cadence.js'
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
import { createPersonalAgent } from './lib/personal-agent.js'
import { createLlmClient } from './lib/personal-agent/llm-client.js'
import { createAgentRuntime } from './lib/personal-agent/agent-runtime.js'
import { createMcpHub, parseMcpServerConfig } from './lib/personal-agent/mcp-hub.js'
import { createActionExecutor } from './lib/personal-agent/action-executor.js'
import { createAutomationGrants } from './lib/personal-agent/automation-grants.js'
import { createScheduler } from './lib/personal-agent/scheduler.js'
import { createCalendarPoller } from './lib/personal-agent/calendar-source.js'
import { createConnectorRegistry } from './lib/personal-agent/connector-registry.js'
import { createHttpConnector } from './lib/personal-agent/http-connector.js'
import { createImapClient, createEmailConnector } from './lib/personal-agent/email-connector.js'
import { createTelegramConnector } from './lib/personal-agent/im-bot.js'
import { createEventStore } from './lib/personal-agent/event-store.js'
import { classifyActionRisk } from './lib/personal-agent/policy-engine.js'
import { summarizeTrigger } from './lib/personal-agent/event-envelope.js'
import { createSecretResolver, loadSecrets } from './lib/personal-agent/secrets.js'
import { planStep as orchestratorPlanStep, finalizeLearning } from './lib/learning-orchestrator.js'
import { buildFromDemonstration } from './lib/demonstration-recorder.js'
import { createPlanRunner } from './lib/plan-runner.js'
import { createFlowRunner } from './lib/flow-runner.js'
import { createSkillStore } from './lib/skill-store.js'
import { createSkillRunner } from './lib/skill-runner.js'
import { createSkillLearningStore } from './lib/skill-learning-store.js'
import { createSkillLearningWorker } from './lib/skill-learning-worker.js'
import { createPhoneActivityTracker } from './lib/phone-activity-tracker.js'
import { registerSkillTool } from './lib/register-skill-tool.js'
import { PHONE_RISK_BY_CAP } from './lib/phone-plan-schema.js'
import {
  ATOMIC_PHONE_TOOL_NAMES,
  ATOMIC_PHONE_TOOL_SPECS,
  buildAtomicDefinition,
} from './lib/atomic-phone-tools.js'
import { createVisionService } from './lib/vision-service.js'
import { createDshVisionBridge } from './lib/dsh-vision-bridge.js'
import { createScreenshotStore } from './lib/screenshot-store.js'
import { createOcrService } from './lib/ocr-service.js'
import { createSomService } from './lib/som-service.js'
import { checkPageAllowed } from './lib/blocklist-guard.js'
import {
  PHONE_CONTROL_SCHEMA,
  PHONE_CONTROL_TOOLS,
  isPhoneControl,
  validatePhoneControlAction,
} from './lib/phone-control.js'
import { createEdge } from './lib/edge.js'
import { startTunnelWatchdog } from './lib/tunnel-watchdog.js'
import { createCloudflared } from './lib/cloudflared.js'
import { createSakuraFrp } from './lib/sakurafrp.js'
import { createGatewayLog } from './lib/gateway-log.js'
import { createHostLogin } from './lib/host-login.js'
import { resolveLaunchUrl } from './lib/host-launch-url.js'
import { registerRoutes, DEVICE_COOKIE } from './lib/routes.js'
import { createPhoneNotifier } from './lib/phone-notify.js'
import { createMobilePersonalAgentBridge } from './lib/personal-agent/mobile-bridge.js'
import { lanAddresses, resolvePublicBase } from './lib/tunnel.js'
import { installIndexInjection } from './lib/index-inject.js'

export const name = 'dsh-mobile-bridge'

/**
 * 必须声明对 tools 服务的硬依赖。
 *
 * 注册函数用 ctx.get('tools') 取工具注册表，而 ctx.get 是严格取值：
 * cordis/lib/index.js 的 _getImpl 要求提供方 fiber.state === 2，否则返回 undefined。
 * 若这里写 inject = []，插件会在 tools 服务 active 之前激活，10 个 register*()
 * 会因 resolveTools() 返回 null 而全部静默降级成 no-op —— 工具表因此一个手机工具都没有。
 * prompt 段与工具门用的是 ctx.inject(...)，会等待服务就绪，所以它们照常工作，
 * 这正是「PHONE MODE 提示出现了、工具却不存在」这个不对称现象的根因。
 * systemPrompt 由 ToolsService.inject 传递依赖，tools 就绪时它必然也已就绪。
 */
export const inject = ['tools']

const DEFAULTS = {
  enabled: true,
  edgeHost: '127.0.0.1',
  edgePort: 8787,
  publicBase: '',
  backupPublicBase: '',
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
}

const asPositiveInt = (value, fallback) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

/**
 * 「本次操作在手机上执行」模式：由 PC UI 的手机图标切换。
 *
 * 会话级状态，不是应用级：原先这里是进程单例 `phoneMode = { enabled: false }`，
 * 一个会话打开开关会让所有会话都看不到电脑工具。现在由 apply() 用
 * createPhoneModeStore 建实例并挂到 phoneModeStore，所有判定都带 sessionId。
 * 宿主侧 `Agent.id === SessionId`（dsh-agent/src/types.ts:16-19），所以按 agent
 * 判定等价于按会话判定。
 */
export const phoneMode = { enabled: false }

/** 由 apply() 赋值的会话级开关状态源；未赋值前一律视为关闭（最小权限）。 */
let phoneModeStore = null

/**
 * 挂上会话级状态源。apply() 与测试都走这里，保证「谁是唯一真源」只有一处。
 * 传 null 表示卸载（回到「全部会话关闭」）。
 */
export function attachPhoneModeStore(next) {
  phoneModeStore = next ?? null
  try { phoneToolGate?.reapply() } catch { /* a gate failure must not break the wiring */ }
  return phoneModeStore
}

/** 该会话是否处于手机模式。空 sessionId 一律 false。 */
export function isPhoneModeOn(sessionId) {
  return phoneModeStore?.isOn?.(sessionId) === true
}

/** 手机工具清单。手机模式是**追加式**的：开启时这些工具与电脑端工具同时可用；
 *  关闭时只把这些工具藏起来（电脑端工具始终可用）。原子工具是独立注册的一等工具；
 *  phone_control / run_plan 保留为兼容别名（一次审批的多步流程请用 phone_flow）。 */
export const PHONE_MODE_TOOL_NAMES = Object.freeze([
  ...ATOMIC_PHONE_TOOL_NAMES,
  'phone_flow',
  'phone_profile',
  'phone_learn',
  'app_memory',
  'skill_run',
  'vision_locate',
  'phone_control',
  'run_plan',
])

const PHONE_MODE_TOOL_SET = new Set(PHONE_MODE_TOOL_NAMES)

/** 手机模式提示段落的排序位：位于 persona(0) 之后、PLAN_POLICY(500) 与所有工具段落之前，
 *  让「手机工具已额外可用」这条说明出现在 system prompt 靠前位置。必须有限，否则 section() 抛错。 */
const PHONE_MODE_SECTION_ORDER = 100

/** 由 apply() 挂上的实时工具门；setPhoneMode() 在开关变化时立即重算。 */
let phoneToolGate = null

/**
 * 手机模式开关的唯一入口：**会话级**。先改该会话的状态，再让工具门立刻重算。
 * 客户端按钮 / HTTP /phone-control/mode 都走这里，避免只改提示词、
 * 但模型下一步仍能看到电脑工具（或关掉模式后仍看不到手机工具）。
 * @param sessionId 宿主会话 id（= agent id）。缺失即拒绝，不再退回全局。
 * @param enabled 目标状态。
 */
export function setPhoneMode(sessionId, enabled) {
  if (phoneModeStore === null) return false
  const on = phoneModeStore.set(sessionId, enabled === true)
  try { phoneToolGate?.reapply() } catch { /* a gate failure must not break the toggle */ }
  return on
}

/**
 * 手机模式开启时的审批倒计时（毫秒）。
 * C-4：5 秒实测过短（通知点开时倒计时已走完）；调到 15 秒——
 * 高危审批已按 C-1 超时自动拒绝（fail-closed），普通工具 15 秒手滑可容忍。
 */
const PHONE_MODE_APPROVAL_TIMEOUT_MS = 15_000

function normalize(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULTS }
  if (input.enabled === false) config.enabled = false
  if (typeof input.edgeHost === 'string' && input.edgeHost.trim() !== '') config.edgeHost = input.edgeHost.trim()
  config.edgePort = asPositiveInt(input.edgePort, DEFAULTS.edgePort)
  if (typeof input.publicBase === 'string') config.publicBase = input.publicBase.trim()
  if (typeof input.backupPublicBase === 'string') config.backupPublicBase = input.backupPublicBase.trim()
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
  config.dshPort = 0
  return config
}

/**
 * 读取本地隧道机密（Cloudflare 命名隧道 token 与固定域名、SakuraFrp 访问密钥）。
 *
 * 为什么放本地文件而不是配置：机密绝不能写进仓库/cordis.patch.yml 被提交。
 * 文件：<storeDir>/tunnel.json  =>  { "token": "...", "publicBase": "https://dsh.example.com", "backupPublicBase": "https://backup.example.com", "sakura": { "token": "...", "tunnelId": "...", "domain": "" } }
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
 * 把工具返回值清洗成「无损 JSON」。
 *
 * 宿主对 agent 工具的 execute 返回值做无损 JSON 校验，遇到 `undefined` 键、
 * 函数、Symbol、BigInt、循环引用会整条调用判失败，报
 * `tool "phone_control" returned invalid output: value is not lossless JSON`
 * —— 模型看到的是一次「工具坏了」，而实际上手机侧可能已经执行成功。
 *
 * 典型来源：`{ status, data: result.data, error: result.error }`，成功时
 * error 是 undefined、失败时 data 是 undefined；这两个键都会让校验失败。
 *
 * 规则：丢掉 undefined / 函数 / Symbol 的键；BigInt 转字符串；非有限数字
 * 转 null；循环引用处写 '[circular]'；Date 转 ISO；其余原样保留。
 */
function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') return Number.isFinite(value) ? value : null
  if (type === 'bigint') return value.toString()
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    const out = value.map((item) => {
      const next = toLosslessJson(item, seen)
      return next === undefined ? null : next
    })
    seen.delete(value)
    return out
  }
  if (type === 'object') {
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    const out = {}
    for (const key of Object.keys(value)) {
      const next = toLosslessJson(value[key], seen)
      if (next !== undefined) out[key] = next
    }
    seen.delete(value)
    return out
  }
  return undefined
}

/** 工具 execute 的兜底出口：清洗 + 顶层 undefined 退化成 null。 */
function lossless(value) {
  const cleaned = toLosslessJson(value)
  return cleaned === undefined ? null : cleaned
}

function shortError(error) {
  return {
    code: typeof error?.code === 'string' && error.code ? error.code : 'observation-error',
    message: String(error?.message ?? error ?? 'unknown error').slice(0, 600),
  }
}

function collectObservationPageText(value, depth = 0) {
  if (value === null || value === undefined || depth > 6) return []
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectObservationPageText(item, depth + 1))
  }
  if (typeof value !== 'object') return []
  const parts = []
  for (const key of ['text', 'title', 'label', 'description', 'contentDescription', 'content_desc', 'hint']) {
    if (typeof value[key] === 'string' && value[key].trim() !== '') parts.push(value[key])
  }
  for (const key of ['children', 'nodes', 'items', 'views', 'windows']) {
    if (value[key] !== undefined) parts.push(...collectObservationPageText(value[key], depth + 1))
  }
  return parts
}

function observationC2Check({ data, instruction }) {
  const payload = instruction?.payload ?? {}
  const packageName =
    data?.packageName ?? data?.package ??
    data?.tree?.packageName ?? data?.tree?.package ??
    payload.packageName ?? payload.package ?? ''
  const pageText = collectObservationPageText(data?.tree).join('\n')
  const check = checkPageAllowed({ packageName, pageText })
  return { ...check, packageName, pageTextLength: pageText.length }
}

// get_state 的状态字段必须透传：白名单摘要曾把它们全部丢掉，phone_get_state
// 只剩 {"attachment":false,"c2Blocked":false}，锁屏/secure 判定（shadow 交还
// 闭环的输入）在工具面上根本看不见。设备侧来源：GetStateCapability.execute
// 与 InstructionExecutor.executeGetState（两处字段一致）。
const PHONE_STATE_KEYS = [
  'accessibilityOn', 'canScreenshot', 'screenOn', 'screenState',
  'locked', 'secure', 'foregroundPackage', 'batteryPercent',
]
const TREE_TEXT_LIMIT = 16000

export function summarizeObservationData(data, action) {
  const summary = {
    status: data?.status,
    action: data?.action,
    instructionId: data?.instructionId,
    deviceId: data?.deviceId,
    imageRef: data?.imageRef ?? data?.screenshotRef,
    screenshotRef: data?.screenshotRef ?? data?.imageRef,
    imagePath: data?.imagePath,
    imageBytes: data?.imageBytes,
    mimeType: data?.mimeType,
    width: data?.width,
    height: data?.height,
    attachment: Boolean(data?.attachment),
    imageError: data?.imageError,
    c2Blocked: Boolean(data?.c2Blocked),
    c2: data?.c2 ? { allowed: data.c2.allowed, reason: data.c2.reason } : undefined,
    ocr: data?.ocr ? {
      status: data.ocr.status,
      language: data.ocr.language,
      requestedLanguage: data.ocr.requestedLanguage,
      usedFallback: data.ocr.usedFallback,
      textLength: typeof data.ocr.text === 'string' ? data.ocr.text.length : 0,
      boxCount: Array.isArray(data.ocr.boxes) ? data.ocr.boxes.length : 0,
      code: data.ocr.code,
      message: data.ocr.message,
    } : undefined,
    som: data?.som ? {
      status: data.som.status,
      imageRef: data.som.imageRef,
      imagePath: data.som.imagePath,
      markCount: Array.isArray(data.som.marks) ? data.som.marks.length : 0,
      code: data.som.code,
      message: data.som.message,
    } : undefined,
    tree: data?.tree ? { truncated: data.truncated, nodeCount: data.nodeCount } : undefined,
    truncated: data?.truncated,
    nodeCount: data?.nodeCount,
  }
  if (action === 'get_state') {
    for (const key of PHONE_STATE_KEYS) {
      if (data?.[key] !== undefined) summary[key] = data[key]
    }
  }
  if (action === 'get_ui_tree' && data?.tree) {
    let text
    try { text = JSON.stringify(data.tree) } catch { text = undefined }
    if (typeof text === 'string') {
      summary.treeText = text.slice(0, TREE_TEXT_LIMIT)
      if (text.length > TREE_TEXT_LIMIT) summary.treeTextTruncated = true
    }
  }
  return lossless(summary)
}

export function observationRender(_args, value) {
  const action = _args?.action ?? value?.data?.action
  const text = value?.status === 'c2-blocked' || value?.data?.c2Blocked
    ? `C2 已拦截：${value?.data?.c2?.reason ?? 'c2-blocked'}；截图未写入磁盘、未附加到模型上下文，也未执行 OCR/SoM。`
    : value?.status === 'ok'
      ? `手机操作完成：${JSON.stringify(summarizeObservationData(value?.data, action))}`
      : `手机操作未完成：${value?.error?.message ?? '未知原因'}（需人工确认的操作若被拒绝不会执行）`
  const blocks = [{ type: 'text', text }]
  const attachment = value?.data?.attachment
  if (attachment && typeof attachment === 'object' && !Array.isArray(attachment)) {
    blocks.push({ type: 'image', attachment })
  }
  return blocks
}

async function resolveOcrLanguage(ocrService, requestedLanguage) {
  const explicit = String(requestedLanguage ?? '').trim()
  if (explicit) return explicit
  try {
    const available = await ocrService.availableLanguages()
    const hasChineseSimplified = Array.isArray(available)
      && available.some((language) => String(language).toLowerCase() === 'chi_sim')
    return hasChineseSimplified ? 'chi_sim+eng' : 'eng'
  } catch {
    return 'eng'
  }
}

async function processScreenshotCapture({ action, instruction, data, screenshotStore, ocrService, somService }) {
  if (!data || typeof data !== 'object') return

  // C2 硬闸：先于 screenshot-store / DSH attachments / OCR / SoM / recipe 读取。
  // 命中时截图 buffer 立即丢弃，且不产生任何 imageRef/attachment。
  if (action === 'observe') {
    const c2 = observationC2Check({ data, instruction })
    if (!c2.allowed) {
      delete data.screenshot
      delete data.screenshotFollows
      data.status = 'c2-blocked'
      data.c2Blocked = true
      data.c2 = { allowed: false, reason: c2.reason ?? 'c2-blocked' }
      data.blockedReason = `c2-blocked:${c2.reason ?? 'c2-blocked'}`
      return
    }
    data.c2 = { allowed: true }
  }

  if (data.screenshot === undefined || data.screenshot === null) return

  const rawScreenshot = data.screenshot
  delete data.screenshot
  delete data.screenshotFollows

  if (!screenshotStore || typeof screenshotStore.save !== 'function') {
    data.imageError = { code: 'screenshot-store-unavailable', message: 'Screenshot store is unavailable' }
    return
  }

  let saved
  try {
    const format = data.format ?? instruction?.payload?.format ?? 'png'
    saved = await screenshotStore.save({
      instructionId: instruction?.instructionId,
      imageData: rawScreenshot,
      format,
      width: data.width,
      height: data.height,
      name: `${instruction?.instructionId ?? 'screenshot'}.${String(format).toLowerCase() === 'jpeg' || String(format).toLowerCase() === 'jpg' ? 'jpg' : 'png'}`,
    })
    Object.assign(data, saved)
  } catch (error) {
    data.imageError = shortError(error)
    return
  }

  if (action !== 'observe') return

  const payload = instruction?.payload ?? {}
  const wantsOcr = payload.withOcr === true
  const wantsSom = payload.withSom === true

  if (!wantsOcr) {
    data.ocr = { status: 'skipped', reason: 'disabled', text: '', boxes: [] }
  } else if (!ocrService || typeof ocrService.recognize !== 'function') {
    data.ocr = { status: 'error', code: 'ocr-service-unavailable', message: 'OCR service is unavailable', text: '', boxes: [] }
  } else {
    try {
      data.ocr = await ocrService.recognize({
        imagePath: saved.imagePath,
        language: await resolveOcrLanguage(ocrService, payload.ocrLanguage),
        fallbackLanguage: 'eng',
      })
    } catch (error) {
      data.ocr = { status: 'error', code: 'ocr-service-failed', ...shortError(error), text: '', boxes: [] }
    }
  }

  if (!wantsSom) {
    data.som = { status: 'skipped', reason: 'disabled', marks: [] }
  } else if (!somService || typeof somService.annotate !== 'function') {
    data.som = { status: 'error', code: 'som-service-unavailable', message: 'SoM service is unavailable', marks: [] }
  } else {
    try {
      data.som = await somService.annotate({
        screenshot: saved,
        ocr: data.ocr,
        uiTree: data.tree,
        marksLimit: payload.marksLimit,
      })
    } catch (error) {
      data.som = { status: 'error', code: 'som-service-failed', ...shortError(error), marks: [] }
    }
  }
}

/**
 * 取宿主的 tools 服务（工具注册表）。
 *
 * 为什么不能写 `ctx.tools`：cordis 的服务代理对**未 inject 的服务**直接抛
 * `Error('cannot get property "tools" without inject')`（cordis lib/index.js:1257），
 * 而本插件 `inject = []` 刻意零硬依赖。原先 6 个注册函数都写成
 * `try { tools = ctx?.tools } catch { return null }` —— optional chaining 挡不住
 * getter 抛错，异常被 catch 吞掉后直接 return null，于是 5 个手机工具全部静默
 * 不注册，外部只看到「unknown tool phone_control」，system prompt 却仍然写着
 * 「手机工具可用」。工具门没暴露这个 bug：它用的是 ctx.get('tools')。
 *
 * ctx.get(name) 是 cordis 的显式取值入口，不受 inject 限制，拿不到时返回
 * undefined 而不抛错。这里以它为唯一通道，`ctx.tools` 只作为最后兜底（真被
 * inject 过时才有值）。
 */
function resolveTools(ctx) {
  if (ctx === null || ctx === undefined) return null
  let tools
  try {
    tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
  } catch {
    tools = undefined
  }
  if (tools === undefined || tools === null) {
    try { tools = ctx.tools } catch { tools = undefined }
  }
  if (tools === undefined || tools === null) return null
  if (typeof tools.register !== 'function') return null
  return tools
}

/**
 * 把手机画像注册为只读 agent 工具（架构 spec 任务 5）。
 *
 * 注册方式（HANDOFF §9 的修复，Option A）：**不经过 defineTool**。
 * 原先这里先取 `tools.defineTool`、再退回 `nodeRequire('@deepseek-ai/dsh-tools')`，
 * 两个都拿不到就在 try/catch 之外 `return null` —— 宿主 ToolsService 根本没有
 * defineTool 成员（它是 @deepseek-ai/dsh-tools 的模块级导出，而 package.json 从未
 * 声明该依赖），于是 5 个 agent 工具全部静默不注册，外部只看到「手机工具找不到」。
 * `tools.register(definition)` 只校验 output.render 是函数 + output.schema 合法，
 * 不校验参数 DSL，所以直接把 definition 交给 register 即可。
 *
 * render 契约是 `(args, value) => ContentBlock[]`（dsh-tools/src/contracts.ts:21，
 * 宿主调用 `tool.output.render(exec.arguments, value)`），不是单参数返回字符串。
 *
 * 宿主若拿不到 tools 服务则静默降级（ctx.provide + /phone-profile.json 仍可读取），
 * 不阻塞插件加载。返回 disposer 或 null。
 */
function registerPhoneProfileTool(ctx, phoneProfile, log) {
  // Cordis 对未声明 inject 的服务访问会抛错（optional chaining 挡不住）：
  // 本插件 inject=[] 刻意零硬依赖，这里必须在 try 里取服务，拿不到就静默降级，
  // 否则顶层抛错会让整个 fiber failed，连带 webServer 路由（二维码）都不挂载。
  const tools = resolveTools(ctx)
  if (tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  try {
    const definition = {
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
        render: (_args, value) => [{ type: 'text', text: typeof value?.summary === 'string' ? value.summary : JSON.stringify(value) }],
      },
      execute: async () => {
        const view = phoneProfile.get()
        const profile = view.profile && typeof view.profile === 'object' && !Array.isArray(view.profile)
          ? view.profile
          : {}
        return { available: view.available, summary: phoneProfile.describe(), profile }
      },
    }
    const dispose = register.call(tools, definition)
    // 一行只读提示：告诉 agent 有这个工具，而不是把整份画像塞进 system prompt。
    // order 必须有限，否则 section() 抛 TypeError 被吞掉、这段规则从未进入 prompt。
    // 这里同样不能写 ctx.systemPrompt：未 inject 会抛，抛在 register 之后就会把
    // 已经注册成功的工具变成「注册了但没人 dispose」的泄漏。用 ctx.get 显式取值。
    let section
    try {
      const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
      if (typeof systemPrompt?.section === 'function') {
        section = systemPrompt.section({
          name: 'dsh-mobile-bridge-phone-profile',
          order: PHONE_MODE_SECTION_ORDER + 10,
          text: 'When controlling the paired Android phone, call the phone_profile tool first to learn its capabilities before choosing actions.',
        })
      }
    } catch { /* prompt section is optional */ }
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
 * 注册的 execute 直接委托 phoneControlTool.invoke —— 审批/自动放行门在 invoke 内部，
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
 * 语义：手机模式是**追加式**能力（用户 2026-12-01 的设计修正）。开启后手机工具
 * 与电脑端工具并存，模型按任务选路；关闭时手机工具隐藏，电脑端工具不受影响。
 * 早前版本把手机模式做成「排他式」——开启后禁止一切电脑端工具——已废弃：
 * 一旦手机工具注册失败（unknown tool），整个会话就失去全部工具能力，无自救路径。
 */
function toolNameOf(schema) {
  if (Array.isArray(schema)) return typeof schema[0] === 'string' ? schema[0] : null
  return typeof schema?.name === 'string' ? schema.name : null
}

/**
 * 实时工具门：**追加式**语义。
 *   手机模式开启 → 手机工具与电脑端工具同时可用（不 deny 任何东西）；
 *   手机模式关闭 → 只把手机工具藏起来，电脑端工具始终可用。
 * 切换后立刻重算当前所有 agent。
 *
 * 为什么不再做「开启时禁掉电脑端工具」：那是排他式设计，手机工具一旦注册失败
 * （宿主工具表里没有 phone_control 等），会话就彻底无工具可用——连改代码自救的
 * pwsh/read 都没了。追加式让手机能力是增益而非替换。
 *
 * 机制沿用 Windows MCP 插件 registerToolGate 的做法：
 *   1. 每个 agent 的 scoped tools 上挂 restrict({deny})，直接从 schema 列表里移除；
 *   2. 全局 tools.guard 同步兜底，模型即使记得工具名也执行不了。
 * 为什么不直接 register/dispose 工具：register 是全局的，且当前 step 的
 * 工具列表已经解析完；restrict 能按 agent 精确生效，guard 负责当前 step 的
 * 实时拦截，下一步自然看到新的 schema 列表。
 */
export function registerPhoneToolGate(ctx, log) {
  const applied = new Map()
  const live = new Set()
  const disposers = []
  let toolsService = null
  let applying = false
  let disposed = false

  const warn = (message) => {
    try { log?.(`[phone-tool-gate] ${message}`) } catch { /* logging is best-effort */ }
  }

  function serviceOf() {
    if (toolsService !== null) return toolsService
    try {
      return (typeof ctx?.get === 'function' ? ctx.get('tools') : undefined) ?? ctx?.tools ?? null
    } catch {
      return null
    }
  }

  /** 只从当前已注册的 schema 里算 deny，避免 restrict() 因未知名字抛错。
   *  deny 的内容取决于**这个 agent 所属会话**是否开了手机模式（会话级）。
   *  追加式：开着 → 不 deny 任何工具（手机 + 电脑并存）；关着 → 只 deny 手机工具。 */
  function denyFor(sessionId) {
    let known
    try { known = serviceOf()?.schemas?.() } catch { return null }
    if (!Array.isArray(known)) return null
    const on = isPhoneModeOn(sessionId)
    // 手机模式开启时不做任何限制：手机工具是追加能力，电脑端工具照常可用。
    if (on) return []
    const deny = []
    for (const schema of known) {
      const name = toolNameOf(schema)
      if (typeof name !== 'string' || name === '') continue
      if (PHONE_MODE_TOOL_SET.has(name)) deny.push(name)
    }
    return deny
  }

  function release(agent) {
    const previous = applied.get(agent)
    if (previous === undefined) return
    applied.delete(agent)
    try { previous.dispose?.() } catch { /* the agent scope may be gone */ }
  }

  /** restrict() 不接受宿主的保留工具 run_code；退化成不含它的 deny，至少保住其余隔离。 */
  function restrictSafely(scoped, deny) {
    try {
      return scoped.restrict({ deny })
    } catch (error) {
      const fallback = deny.filter((name) => name !== 'run_code')
      if (fallback.length !== deny.length) {
        try { return scoped.restrict({ deny: fallback }) } catch { /* fall through */ }
      }
      throw error
    }
  }

  function applyToAgent(agent) {
    if (disposed || applying) return
    if (agent === null || typeof agent !== 'object') return
    // 非对象 agent 也可能带 id（测试桩常用纯 id 字段）。
    live.add(agent)
    applying = true
    try {
      const scoped = agent?.ctx?.get?.('tools') ?? agent?.ctx?.tools
      if (typeof scoped?.restrict !== 'function') return
      // Agent.id 就是 SessionId（dsh-agent/src/types.ts:16-19），所以这里天然是会话级。
      const sessionId = agent?.id ?? agent?.session?.id ?? agent
      const deny = denyFor(typeof sessionId === 'string' ? sessionId : String(sessionId ?? ''))
      if (deny === null) return
      const key = deny.slice().sort().join(',')
      const previous = applied.get(agent)
      if (previous !== undefined && previous.key === key) return
      release(agent)
      if (deny.length === 0) return
      try {
        applied.set(agent, { key, dispose: restrictSafely(scoped, deny) })
      } catch (error) {
        warn(`could not restrict tools: ${String(error)}`)
      }
    } finally {
      applying = false
    }
  }

  function reapply(agent) {
    if (disposed) return
    if (agent !== undefined) {
      applyToAgent(agent)
      return
    }
    for (const candidate of live) applyToAgent(candidate)
    try {
      const registry = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
      const listed = typeof registry?.list === 'function' ? registry.list() : []
      if (Array.isArray(listed)) for (const candidate of listed) applyToAgent(candidate)
    } catch {
      /* registry is optional; lifecycle events still track agents */
    }
  }

  const hook = (event, handler) => {
    try {
      const dispose = ctx?.on?.(event, handler)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      warn(`could not listen ${event}: ${String(error)}`)
    }
  }

  hook('agent/created', (payload) => { applyToAgent(payload?.agent) })
  hook('agent/disposed', (payload) => {
    release(payload?.agent)
    live.delete(payload?.agent)
    // 会话关了就清掉该会话的手机模式记录，防止 sessionId 复用后误继承旧状态。
    try { phoneModeStore?.forget?.(payload?.agent?.id ?? payload?.agent?.session?.id) } catch { /* cleanup is best-effort */ }
  })
  // pre-step 是 waterfall：必须把 next() 交回去，否则会吞掉宿主的 enter 决定。
  hook('agent/pre-step', async (payload, next) => {
    try { applyToAgent(payload?.agent) } catch { /* gate failures must not break a step */ }
    return typeof next === 'function' ? next() : undefined
  })
  // 工具注册表变化时重算：首次算 deny 时可能还没注册完。
  hook('tools/change', () => { reapply() })

  try {
    ctx.inject(['tools'], (scoped) => {
      try {
        if (scoped?.tools) toolsService = scoped.tools
        if (typeof scoped?.tools?.guard !== 'function') return
        const disposeGuard = scoped.tools.guard((execution) => {
          const name = execution?.name
          if (typeof name !== 'string' || name === '') return undefined
          // 追加式：手机模式开启时不拦截任何工具（手机工具与电脑端工具并存）。
          // 只保留「关闭时手机工具不可用」这一条，避免模型在关闭态误调手机工具。
          const on = isPhoneModeOn(execution?.agent?.id ?? execution?.agent?.session?.id)
          if (!on && PHONE_MODE_TOOL_SET.has(name)) {
            return `Phone mode is off for this session, so "${name}" is not available. Switch "AI control phone" on first.`
          }
          return undefined
        })
        if (typeof disposeGuard === 'function') disposers.push(disposeGuard)
      } catch (error) {
        warn(`could not install dispatch guard: ${String(error)}`)
      }
    })
  } catch (error) {
    warn(`could not inject tools service: ${String(error)}`)
  }

  return {
    reapply,
    dispose() {
      if (disposed) return
      disposed = true
      for (const agent of [...applied.keys()]) release(agent)
      live.clear()
      for (const dispose of disposers.splice(0)) {
        try { dispose?.() } catch { /* noop */ }
      }
    },
  }
}

export function registerPhoneModePrompt(ctx) {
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
          // 必须有有限 order，否则 SystemPrompt.section() 抛
          // TypeError('prompt section "..." order must be a finite number')，
          // 被下面的 catch 吞掉后整段规则从未进入 system prompt。
          order: PHONE_MODE_SECTION_ORDER,
          // 会话级：宿主在组装时把 agent 塞进 AssembleContext
          // （dsh-agent/src/runtime-types.ts:18-25 的 declaration merge +
          //  dsh-agent/src/dispatch.ts:174-175 assembleContextFor），
          // 所以这里按 context.agent.id 出不同文案，而不是全局一个状态。
          text: (context) => (isPhoneModeOn(context?.agent?.id ?? context?.agent?.session?.id)
            ? `PHONE MODE IS ON FOR THIS SESSION (ADDITIVE, SESSION-SCOPED ONLY): the user enabled "AI control phone" for this session. These phone-control tools are now additionally available — ${PHONE_MODE_TOOL_NAMES.join(', ')} — alongside your normal computer-side tools, which remain fully usable (pwsh, file read/write/edit, glob, grep, web tools, skills, etc.). Choose per task: when the user asks about their phone (a countdown, a call, an app, phone brightness/volume, reading the phone screen), use the phone tools; when the work is on the computer (code, files, builds, research), use the computer tools. Do not refuse a computer-side tool just because phone mode is on, and do not route a phone request to a computer tool. Call phone_profile first, read the UI tree before tapping, and describe what you are about to do. For a matching verified skill use skill_run; for a known multi-step non-C3 workflow prefer phone_flow over repeated individual calls, while retaining approval and verification. Prefer UI tree alone when sufficient; request OCR or Set-of-Marks explicitly only when needed. While phone mode is ON, non-banned phone actions (reads, taps, input, swipes, navigation, screenshots, volume, etc.) execute immediately without an approval card; C3 high-risk actions (delete, payment, shutdown, screen lock, factory reset) are hard-blocked and must never be attempted. Never claim a C3 action executed.`
            : 'Phone mode is currently OFF for this session, so phone-control tools are hidden. The user can switch "AI control phone" on in the composer for this session; after that the phone tools become additionally available while computer-side tools keep working as usual. Do not claim to control the phone while phone mode is off.'),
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

/**
 * 注册 phone_control / run_plan 两个 agent 工具。
 *
 * 注册方式同 phone_profile：直接 `tools.register(definition)`，不走 defineTool。
 *
 * sessionId 不再暴露给模型。原先两个 schema 都有 `sessionId: { type:'string' }`，
 * 由模型自己填 —— 会话级手机模式下这等于「模型报哪个会话就按哪个会话放行」，
 * 一个处于关闭状态的会话可以伪称已开启的会话 id 来绕过审批与工具门。
 * 现在 execute 取宿主填好的 `exec.agent.id`（dsh-tools/src/contracts.ts:187-188），
 * 模型无从伪造。
 */
function registerPhoneControlAgentTool(ctx, phoneControlTool, log) {
  const tools = resolveTools(ctx)
  if (tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null

  const PHONE_ACTIONS = [
    'tap', 'input_text', 'swipe', 'launch_app', 'back', 'home', 'recents', 'wait_ui',
    'get_ui_tree', 'screenshot', 'observe', 'get_state', 'set_brightness', 'set_volume',
    'make_call', 'send_sms', 'collect_list', 'show_notification', 'run_plan',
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
  const render = observationRender

  try {
    const controlDefinition = {
      name: 'phone_control',
      description:
        'Control the paired Android phone: tap, type text, swipe, launch an app, system back/home/recents, read the UI tree, screenshot, observe (UI tree + screenshot + local OCR + Set-of-Marks overlay), read state, set brightness/volume, open dialer or SMS composer, show a notification on the phone (action=show_notification with payload.title and payload.message). EVERY call requires an on-phone human approval — the user must tap "allow once" before anything executes. Do not claim an action succeeded unless status is ok.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: PHONE_ACTIONS, description: 'The operation to perform.' },
          payload: {
            type: 'object',
            additionalProperties: true,
            description:
              'Operation arguments. tap/input_text use selector {by,value,matchIndex?} or x/y; swipe uses fromX/fromY/toX/toY; launch_app uses package; show_notification uses title/message (notificationId/ongoing optional); observe accepts withOcr/withSom/ocrLanguage/maxDepth/compact and defaults to PNG; run_plan uses plan {steps:[{cap,args}],on_failure?}; collect_list uses fields/guardText/swipe/maxScreens to scroll and collect a list page.',
          },
          deviceId: { type: 'string' },
          timeoutMs: { type: 'number' },
        },
        required: ['action'],
      },
      output: { schema: outputSchema, render },
      // exec.agent.id = 当前会话，服务端取，不接受模型输入。
      execute: async (args, exec) => phoneControlTool.invoke(args, { sessionId: exec?.agent?.id ?? exec?.agent?.session?.id }),
    }
    const planDefinition = {
      name: 'run_plan',
      description:
        'Run a multi-step phone-control plan. When phone mode is ON for this session, non-C3 steps execute without approval cards; C3 high-risk steps are rejected by plan validation. Steps are declarative {cap,args} using phone_control capabilities. Call phone_profile first to learn what the phone supports.',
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
        },
        required: ['plan'],
      },
      output: { schema: outputSchema, render },
      execute: async (args, exec) => phoneControlTool.invoke({
        action: 'run_plan',
        payload: { plan: args.plan },
        deviceId: args.deviceId,
      }, { sessionId: exec?.agent?.id ?? exec?.agent?.session?.id }),
    }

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
 * 注册 15 个非 C3 原子手机工具。
 *
 * 每个 schema 只暴露一个动作，避免模型在 18 个 action 的 phone_control 大枚举里
 * 反复读说明；执行仍统一委托 phoneControlTool.invoke，因此审批/C2/C3/失去连接
 * fail-closed 完全复用，不为“拆细”开旁路。
 */
function registerAtomicPhoneTools(ctx, phoneControlTool, log) {
  const tools = resolveTools(ctx)
  if (tools === null) return null
  const register = tools.register
  if (typeof register !== 'function' || typeof phoneControlTool?.invoke !== 'function') return null

  const outputSchema = {
    type: 'object',
    additionalProperties: true,
    properties: {
      status: { type: 'string' },
      data: { type: 'object', additionalProperties: true },
      error: { type: 'object', additionalProperties: true },
    },
  }
  const render = observationRender

  try {
    const disposers = ATOMIC_PHONE_TOOL_SPECS.map((spec) => {
      // 原子工具的 args 不含 action（一工具一动作），render 拿不到就无法按动作
      // 透传 get_state 状态字段 / get_ui_tree 树文本。这里把 spec.action 绑进
      // render 闭包，注入到 observationRender 的 _args.action。
      const specRender = (_a, value) => observationRender({ ...(_a ?? {}), action: spec.action }, value)
      const definition = buildAtomicDefinition(spec, {
        outputSchema,
        render: specRender,
        invoke: (args, exec) => phoneControlTool.invoke(args, {
          sessionId: exec?.agent?.id ?? exec?.agent?.session?.id,
        }),
      })
      return register.call(tools, definition)
    })
    return () => {
      for (const dispose of disposers) { try { dispose?.() } catch { /* noop */ } }
    }
  } catch (error) {
    log?.(`[phone-atomic-tools] registration skipped: ${error?.message ?? error}`)
    return null
  }
}

/**
 * 注册 phone_flow：一次审批执行多步非 C3 手机流程。
 */
function registerPhoneFlowTool(ctx, flowRunner, log) {
  const tools = resolveTools(ctx)
  if (tools === null) return null
  const register = tools.register
  if (typeof register !== 'function' || typeof flowRunner?.run !== 'function') return null

  const outputSchema = {
    type: 'object',
    additionalProperties: true,
    properties: {
      status: { type: 'string' },
      data: { type: 'object', additionalProperties: true },
      error: { type: 'object', additionalProperties: true },
      summary: { type: 'string' },
    },
  }

  try {
    const definition = {
      name: 'phone_flow',
      description:
        'Run a multi-step phone workflow with one approval and one dispatch. Use this instead of run_plan when several non-C3 steps belong to one intent. Steps are declarative {cap,args}; make_call and send_sms are hard-blocked by long-term C3 policy. In phone mode the single approval may be auto-approved by the session-scoped bridge; outside phone mode the user still gets one approval card. Returns per-step results from the device.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          plan: {
            type: 'object',
            additionalProperties: false,
            properties: {
              intent: { type: 'string' },
              steps: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    cap: { type: 'string' },
                    args: { type: 'object', additionalProperties: true },
                  },
                  required: ['cap'],
                },
              },
              on_failure: { type: 'string', enum: ['stop_and_report', 'continue'] },
              max_steps: { type: 'number' },
            },
            required: ['steps'],
          },
          deviceId: { type: 'string' },
          callId: { type: 'string' },
        },
        required: ['plan'],
      },
      output: { schema: outputSchema, render: observationRender },
      execute: async (args, exec) => flowRunner.run({
        plan: args?.plan,
        callId: typeof args?.callId === 'string' && args.callId ? args.callId : exec?.toolCallId ?? 'phone-flow',
        deviceId: args?.deviceId,
        sessionId: exec?.agent?.id ?? exec?.agent?.session?.id ?? '',
      }),
    }
    const dispose = register.call(tools, definition)
    return () => { try { dispose?.() } catch { /* noop */ } }
  } catch (error) {
    log?.(`[phone-flow] agent tool registration skipped: ${error?.message ?? error}`)
    return null
  }
}

/**
 * 把 AppMemory 配方沉淀注册为 agent 工具（架构 spec 任务 5/9）：
 * 列出/导出已验证配方、删除配方。只暴露本机 PC 的数据，不随配对下发，不含凭证。
 * 与画像同款降级。execute 只读/删除，不直接驱动手机、不绕过 C3/C2/审批。
 */
function registerAppMemoryTool(ctx, appMemory, log) {
  const tools = resolveTools(ctx)
  if (tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  try {
    const definition = {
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
        render: (_args, value) => {
          const text = Array.isArray(value?.recipes)
            ? `本机配方 ${value.recipes.length} 条（已验证 ${value.recipes.filter((r) => r?.status === 'verified').length} 条）`
            : value?.summary ?? JSON.stringify(value)
          return [{ type: 'text', text }]
        },
      },
      execute: async (args) => {
        if (args?.action === 'remove') {
          const r = await appMemory.remove(args?.id)
          return { ok: true, removed: r?.removed ?? 0, summary: `已删除 ${r?.removed ?? 0} 条配方` }
        }
        if (args?.action === 'export') {
          const doc = await appMemory.export()
          return lossless({ ok: true, recipes: doc?.recipes ?? [], summary: `导出 ${doc?.recipes?.length ?? 0} 条配方（仅本机）` })
        }
        const recipes = await appMemory.listAll()
        return lossless({ ok: true, recipes, summary: `本机配方 ${recipes.length} 条` })
      },
    }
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
  const tools = resolveTools(ctx)
  if (tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  try {
    const render = (_args, value) => [{ type: 'text', text: value?.summary ?? JSON.stringify(value) }]
    const def = {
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
          pageSignature: { type: 'object', additionalProperties: true },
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
            pageSignature: a.pageSignature,
            pageText: a.pageText,
            action: a.cap,
            args: a.args,
            uiTree: a.uiTree,
            captureAuthorized: a.captureAuthorized,
            autoAllowGlobal: a.autoAllowGlobal,
          })
          return lossless({ ok: d.execute !== false, ...d, summary: d.execute === false ? `已拦截：${d.reason}` : `决策：${d.reason}（策略 ${d.strategy ?? 'n/a'}）` })
        }
        if (a?.action === 'finalize') {
          const recipes = await appMemory.listAll()
          const recipe = recipes.find((r) => r && r.id === a.recipeId) ?? {}
          const result = finalizeLearning(a.verification ?? {}, recipe)
          if (result.promote && a.recipeId) await appMemory.setStatus(a.recipeId, 'verified')
          return lossless({ ok: true, ...result, summary: result.promote ? '配方已升级为 verified' : `未升级：${result.reason}` })
        }
        if (a?.action === 'record') {
          const built = buildFromDemonstration({
            package: a.package,
            pageText: a.pageText,
            fingerprint: a.fingerprint,
            pageSignature: a.pageSignature,
            events: a.events ?? [],
          })
          if (!built.ok) return { ok: false, error: built.error, summary: `未记录：${built.error}` }
          const recipe = { ...built.recipe, id: `recipe_${Date.now().toString(36)}`, intent: a.intent ?? '' }
          const saved = await appMemory.save(recipe)
          return lossless({ ok: Boolean(saved), recipeId: saved?.id, summary: saved ? `已记录候选配方 ${saved.id}（须 finalize 验证）` : '记录失败' })
        }
        return { ok: false, error: 'unknown-action', summary: '未知动作' }
      },
    }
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
function registerVisionLocateTool(ctx, log, screenshotStore) {
  const tools = resolveTools(ctx)
  if (tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null

  // llm / attachments / agentDefaultModel 是 DSH Service，必须经 ctx.inject 访问。
  // 宿主模型桥接见 lib/dsh-vision-bridge.js（可独立单测覆盖不支持视觉等分支）。
  const { callModel } = createDshVisionBridge(ctx)

  try {
    const vision = createVisionService({ log, callModel })
    const render = (_args, value) => [{ type: 'text', text: value?.summary ?? JSON.stringify(value) }]
    const def = {
      name: 'vision_locate',
      description:
        'Fallback visual grounding when the UI tree is insufficient (self-drawn/Canvas/no semantic nodes). Prefer screenshotRef returned by phone_screenshot / phone_observe: it reuses the process-local screenshot attachment, avoids passing base64 through the conversation, and lets this tool infer width/height/mimeType. You may still pass imageBase64 + width + height for compatibility. Give a target element description; packageName/pageText are used for C2 blocking. Image recognition uses the vision-capable model referenced by the current DSH session (no external gateway): if the selected model has no image modality it reports model-not-vision and asks to switch models. Returns screen coordinates {x,y} plus bbox. Sensitive pages (WeChat/contacts/SMS/payment/password) are refused (C2). It NEVER taps by itself — use phone_tap with the returned point. The screenshot is admitted through DSH attachments and stored as an immutable attachment.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          screenshotRef: { type: 'string', description: 'Preferred. screenshot:// ref returned by phone_screenshot or phone_observe in this process.' },
          imageBase64: { type: 'string', description: 'Compatibility fallback when no screenshotRef is available.' },
          target: { type: 'string' },
          width: { type: 'number' },
          height: { type: 'number' },
          packageName: { type: 'string' },
          pageText: { type: 'string' },
          captureContext: { type: 'object', additionalProperties: true },
          currentContext: { type: 'object', additionalProperties: true },
        },
        required: ['target'],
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
        let image = a?.imageBase64
        let mimeType
        if (typeof a?.screenshotRef === 'string' && a.screenshotRef.trim() !== '') {
          const stored = typeof screenshotStore?.load === 'function'
            ? screenshotStore.load(a.screenshotRef.trim())
            : null
          if (!stored) {
            return {
              ok: false,
              reason: 'screenshot-ref-invalid',
              summary: 'screenshotRef 无效或已过期；请重新调用 phone_screenshot / phone_observe 获取引用，或改用 imageBase64。',
            }
          }
          image = stored.bytes
          mimeType = stored.mimeType
          a.width = Number.isFinite(Number(a?.width)) && Number(a?.width) > 0 ? Number(a.width) : stored.width
          a.height = Number.isFinite(Number(a?.height)) && Number(a?.height) > 0 ? Number(a.height) : stored.height
          a.captureContext = { pixelWidth: stored.width, pixelHeight: stored.height, ...(a?.captureContext ?? {}) }
        }
        const widthValue = Number(a?.width)
        const heightValue = Number(a?.height)
        if (!image || !Number.isFinite(widthValue) || widthValue <= 0 || !Number.isFinite(heightValue) || heightValue <= 0) {
          return { ok: false, reason: 'invalid-input', summary: '需要 screenshotRef，或同时提供 imageBase64、width、height。' }
        }
        // 当前会话选中的模型（跟随用户引用模型）；signal 用于协作式取消。
        let selection = null
        try { selection = exec?.agent?.model?.current?.() ?? null } catch { /* 无 agent 上下文 */ }
        const r = await vision.locateInScreenshot({
          image,
          target: a?.target,
          width: widthValue,
          height: heightValue,
          mimeType,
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
        return lossless({
          ok: true, point: r.point, bbox: r.bbox, reason: r.reason,
          summary: `定位到 (${r.point.x},${r.point.y})，请用 phone_tap 点击`,
        })
      },
    }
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
/**
 * 给控制面挂一层「旁路采集」：只观察下发的指令与结果，绝不改变返回值/异常。
 *
 * 为什么包 execute 而不是包每个工具入口：phone_control、原子工具、run_plan、
 * phone_flow、skill 重放最终都收敛到 controlPlane.execute，一处即可全覆盖。
 *
 * @param {object} controlPlane createControlPlane 的返回值
 * @param {{record: (entry:object)=>boolean}} tracker createPhoneActivityTracker 的返回值
 */
export function withActivityTracking(controlPlane, tracker) {
  if (controlPlane === null || typeof controlPlane !== 'object') return controlPlane
  if (tracker === null || typeof tracker !== 'object' || typeof tracker.record !== 'function') return controlPlane
  const execute = controlPlane.execute
  if (typeof execute !== 'function') return controlPlane

  const observe = (instruction, result, failed) => {
    try {
      const action = typeof instruction?.action === 'string' ? instruction.action : ''
      if (action === '') return
      const payload = instruction?.payload !== null && typeof instruction?.payload === 'object' ? instruction.payload : undefined
      tracker.record({
        sessionId: typeof instruction?.sessionId === 'string' ? instruction.sessionId : '',
        tool: 'phone_control',
        action,
        status: failed ? 'error' : typeof result?.status === 'string' ? result.status : 'unknown',
        errorCode: failed ? 'execution_failed' : result?.error?.code,
        packageName: typeof payload?.package === 'string' ? payload.package : undefined,
        payload,
        plan: action === 'run_plan' ? payload?.plan : undefined,
      })
    } catch {
      /* 采集是旁路：任何异常都不能影响手机操作本身 */
    }
  }

  return {
    ...controlPlane,
    execute: (deviceId, instruction) => {
      let result
      try {
        result = execute.call(controlPlane, deviceId, instruction)
      } catch (error) {
        observe(instruction, undefined, true)
        throw error
      }
      // 同步返回值原样透传；Promise 用旁路 then 观察，不改变调用方拿到的结果与错误。
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        return result.then(
          (value) => {
            observe(instruction, value, false)
            return value
          },
          (error) => {
            observe(instruction, undefined, true)
            throw error
          },
        )
      }
      observe(instruction, result, false)
      return result
    },
  }
}

/**
 * 自动沉淀运行时：轨迹采集 → 轮次完成入队 → 后台 LLM 判定 → SQL 落库。
 *
 * 降级契约：SQL 打不开只关掉学习子系统（isDisabled()=true + 明确日志），
 * 手机控制链路照常工作；采集/入队/模型调用的任何异常都不向调用方抛出。
 *
 * @param {object} options
 * @param {object} options.ctx Cordis 上下文（llm / agentDefaultModel 经 inject 注入）
 * @param {(message:string)=>void} [options.log]
 * @param {string} [options.dbPath] 库文件路径（默认 <DSH_PROFILE_DIR|~/.dsh>/dsh-mobile-bridge/app-memory/skill-learning.sqlite）
 * @param {boolean} [options.autoStart] 打开成功后是否启动后台轮询
 * @param {object} [options.llm] 显式模型服务（测试注入；缺省走 ctx.inject）
 * @param {object} [options.agentDefaultModel] 显式模型选择服务
 * @param {() => Promise<object[]>} [options.readVerifiedSkills] 首次建库导入源
 */
export function createSkillLearningRuntime({
  ctx = {},
  log = () => {},
  dbPath,
  autoStart = true,
  llm = null,
  agentDefaultModel = null,
  pollIntervalMs,
  readVerifiedSkills = null,
} = {}) {
  /** 宿主服务懒取：ctx.inject 可能是异步就绪的，调用时才读。 */
  const host = { llm: llm ?? null, agentDefaultModel: agentDefaultModel ?? null }
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['llm', 'agentDefaultModel'], (scoped) => {
        if (scoped?.llm) host.llm = scoped.llm
        if (scoped?.agentDefaultModel) host.agentDefaultModel = scoped.agentDefaultModel
      })
    }
  } catch {
    /* 宿主未挂载：模型调用时会以 llm-unavailable 落回任务表 */
  }

  const llmFacade = {
    stream: (...args) => {
      const target = host.llm
      if (!target || typeof target.stream !== 'function') {
        throw Object.assign(new Error('ctx.llm is not available'), { code: 'llm-unavailable' })
      }
      return target.stream(...args)
    },
  }
  const modelFacade = {
    currentSelection: () => {
      const target = host.agentDefaultModel
      if (!target || typeof target.currentSelection !== 'function') return null
      try {
        return target.currentSelection()
      } catch {
        return null
      }
    },
  }

  const store = createSkillLearningStore({
    ...(dbPath === undefined ? {} : { dbPath }),
    log,
    readVerifiedSkills,
  })
  const worker = createSkillLearningWorker({
    store,
    llm: llmFacade,
    agentDefaultModel: modelFacade,
    log,
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
  })

  let disabled = false
  let disposed = false

  const tracker = createPhoneActivityTracker({
    log,
    onExtract: async ({ sessionId, turn, trace }) => {
      if (disabled || disposed) return
      try {
        // 启动瞬间就完成一轮时库可能还没打开：等打开结果，别把任务丢掉。
        const opened = await opening
        if (opened !== true || disabled || disposed) return
        const result = await store.enqueue({ sessionId, turn, trace })
        if (result?.ok === true && result.duplicate !== true) worker.notify()
      } catch (error) {
        log(`skill learning: enqueue failed: ${error?.message ?? error}`)
      }
    },
  })

  // 打开库失败只降级学习子系统；ready() 的 Promise 不会 reject。
  const opening = (async () => {
    try {
      await store.open()
    } catch (error) {
      disabled = true
      log(`skill learning: disabled (${error?.code ?? 'open-failed'}): ${error?.message ?? error}`)
      return false
    }
    if (autoStart && !disposed) worker.start()
    return true
  })()

  return {
    tracker,
    store,
    worker,

    /** 库是否可用（Promise<boolean>，永不 reject）。 */
    ready: () => opening,

    /** 学习子系统是否已降级关闭。 */
    isDisabled: () => disabled,

    /** 宿主事件观察者（session/event, global）。 */
    handle: (session, event) => tracker.handle(session, event),

    async dispose() {
      disposed = true
      try {
        tracker.dispose()
      } catch {
        /* ignore */
      }
      try {
        worker.dispose()
      } catch {
        /* ignore */
      }
      try {
        await opening
      } catch {
        /* ignore */
      }
      try {
        await store.close()
      } catch {
        /* ignore */
      }
    },
  }
}

export function createPhoneControlTool({
  bridge,
  controlPlane,
  planRunner,
  screenshotStore,
  ocrService,
  somService,
}) {
  return {
    name: PHONE_CONTROL_SCHEMA.name,
    description: PHONE_CONTROL_SCHEMA.description,
    schema: PHONE_CONTROL_SCHEMA.inputSchema,
    tools: PHONE_CONTROL_TOOLS,
    isPhoneControl,
    /**
     * @param args 模型给的参数。
     * @param meta 服务端上下文：{ sessionId }。agent tool 走 execute(args, exec) 时
     *   由宿主填 exec.agent.id 传入；模型无法自行指定会话（原先 schema 暴露了
     *   sessionId，等于让模型自报身份，会话级模式下可越权）。
     */
    invoke: async (args, meta = {}) => {
      const input = args !== null && typeof args === 'object' ? args : {}
      const serverSessionId = typeof meta?.sessionId === 'string' ? meta.sessionId : ''
      const check = validatePhoneControlAction(input)
      if (!check.ok) {
        return { status: 'error', error: { code: check.error, message: `phone_control rejected: ${check.error}` } }
      }
      // run_plan：声明式计划走分级审批编排（plan-runner 内部按 riskLevel 弹卡），
      // 不在此处再做单次审批——否则会对同一意图弹两次卡。plan-runner 仍复用
      // bridge.requestDeviceApproval，审批门不被绕过。
      if (check.action === 'run_plan') {
        if (!planRunner || typeof planRunner.run !== 'function') {
          return { status: 'error', error: { code: 'plan-runner-unavailable', message: 'run_plan requires the validated plan runner' } }
        }
        return lossless(await planRunner.run({
          plan: input.payload?.plan,
          callId: input.callId,
          deviceId: input.deviceId,
          sessionId: serverSessionId,
        }))
      }
      // 审批下沉到工具内部：HTTP 端点 / ctx.provide 拿到该对象的任何调用方都必须过这一关。
      // requestDeviceApproval 复用 approval/request handler 的 pending / decide / 超时 /
      // 离线 grace / 掉线 fail-closed / always 红线；next 恒为 unavailable，绝不静默放行。
      const outcome = await bridge.requestDeviceApproval({
        toolName: PHONE_CONTROL_SCHEMA.name,
        callId: input.callId,
        args: input,
        sessionId: serverSessionId,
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
        sessionId: serverSessionId,
        deviceId: typeof input.deviceId === 'string' ? input.deviceId : undefined,
        action: check.action,
        payload: input.payload !== null && typeof input.payload === 'object' ? input.payload : {},
        timeoutMs: typeof input.timeoutMs === 'number' && input.timeoutMs > 0 ? input.timeoutMs : 15_000,
        issuedAt: Date.now(),
      }
      if (check.action === 'observe') {
        const requestedFormat = String(instruction.payload.format ?? '').toLowerCase()
        instruction.payload.format = requestedFormat === 'jpeg' || requestedFormat === 'jpg' ? 'jpeg' : 'png'
      }
      try {
        const result = await controlPlane.execute(instruction.deviceId, instruction)
        if (result?.data && typeof result.data === 'object') {
          await processScreenshotCapture({
            action: check.action,
            instruction,
            data: result.data,
            screenshotStore,
            ocrService,
            somService,
          })
        }
        // data/error 至少有一个是 undefined，原样返回会被宿主的无损 JSON 校验拒绝。
        return lossless({
          status: result?.data?.c2Blocked ? 'c2-blocked' : result.status,
          data: result.data,
          error: result.error,
        })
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
  // DSH 启动时由 app-boot 把 ~/.dsh/.env 载入进程环境；插件热重载（宿主未重启）时
  // 再补载一次，使新增的 DSH_PERSONAL_AGENT_* 配置立即生效。已有变量不会被覆盖。
  try {
    if (typeof process.loadEnvFile === 'function') process.loadEnvFile(path.join(os.homedir(), '.dsh', '.env'))
  } catch {
    // 没有 .env 文件或运行时没有该接口时保持环境原样。
  }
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
  if (
    (typeof merged.backupPublicBase !== 'string' || merged.backupPublicBase.trim() === '') &&
    typeof localTunnel.backupPublicBase === 'string' &&
    localTunnel.backupPublicBase.trim() !== ''
  ) {
    merged.backupPublicBase = localTunnel.backupPublicBase.trim()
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

  const storeDir = config.storeDir === '' ? path.join(os.homedir(), '.dsh', 'dsh-mobile-bridge') : config.storeDir

  // C-6：网关日志落盘。所有 log() 输出追加写 <storeDir>/logs/bridge.log
  // （2MB 轮转、保留 3 份、异步队列防阻塞），供 GET /logs/tail.json 诊断。
  const gatewayLog = createGatewayLog({ dir: storeDir })

  const log = (...parts) => {
    try {
      // eslint-disable-next-line no-console
      console.log('[DSH Mobile Agent]', ...parts)
    } catch {
      /* ignore */
    }
    try {
      gatewayLog.append(parts)
    } catch {
      /* 落盘失败绝不影响运行 */
    }
  }

  // DSH attachments service is optional. Never import DSH internals at runtime:
  // inject is guarded so plugin load succeeds on minimal/test hosts.
  let attachments = null
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['attachments'], (scoped) => {
        attachments = scoped?.attachments ?? null
      })
    } else if (ctx.attachments && typeof ctx.attachments.saveImages === 'function') {
      attachments = ctx.attachments
    }
  } catch {
    attachments = null
  }
  const screenshotStore = createScreenshotStore({ storeDir, attachments, log })
  const ocrService = createOcrService({ log })
  const somService = createSomService({ storeDir, log })

  const store = createStore(storeDir)
  // Agent 路由表（六协作者分工 + 可扩展接入）：落盘 <storeDir>/agent-router.json，
  // agent 经 agent_route 工具查询，PC 设置页可视化编辑。
  const agentRouter = createAgentRouter({ dir: storeDir, log })
  if (typeof ctx.provide === 'function') ctx.provide('dshMobileBridgeAgentRouter', agentRouter)
  // 会话级手机模式状态源：必须在 registerPhoneModePrompt / registerPhoneToolGate /
  // createApprovalBridge 之前就位，否则它们拿到的判定全是「关闭」。
  const personalAgentAutomationGrantsRef = { current: null }
  attachPhoneModeStore(createPhoneModeStore({ store, log }))
  // 欢迎卡（要 Star）的展示节奏：首次弹一次 → 第 3 天补一次 → 永久停。
  // 落盘到 <storeDir>/onboarding.json，避免宿主端口变化清空 localStorage 后重复弹卡。
  const starCadence = createStarCadence({ store, log })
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

  // 审批桥接：Host 侧唯一需要真正参与宿主逻辑的模块。
  let mobilePersonalAgentBridge
  const broadcastMobileState = () => {
    try {
      mobilePersonalAgentBridge?.broadcastState()
    } catch (error) {
      log('mobile personal agent state broadcast failed:', error?.message ?? error)
    }
  }
  const bridge = createApprovalBridge({
    config, hub, always, args, origins, log, getTitle: sessionTitleOf,
    // 自动化「始终允许」规则：事件库稍后创建，用惰性引用接入。
    automationGrants: {
      add: (target) => personalAgentAutomationGrantsRef.current?.add?.(target),
      find: (target) => personalAgentAutomationGrantsRef.current?.find?.(target) ?? null,
      list: (options) => personalAgentAutomationGrantsRef.current?.list?.(options) ?? [],
      revoke: (id) => personalAgentAutomationGrantsRef.current?.revoke?.(id) === true,
      revokeForRule: (ruleId) => personalAgentAutomationGrantsRef.current?.revokeForRule?.(ruleId) ?? 0,
    },
    // 审批卡出现时同时推给已配对 App（点通知直接处理），由后面的 phoneNotifier 提供。
    notifyPhone: (payload) => phoneNotifier.notifyApproval(payload),
    // PC 侧静默撤回审批（探针 purge）时撤下手机上的同槽审批卡片，保持两端状态一致。
    cancelPhoneNotification: (payload) => controlPlane?.cancelPhoneNotification?.(payload),
    // C5：审批超时结算（放行/拒绝都算）经控制平面可靠通知通道（notifyPhoneReliable
    // 模式，同 tunnel-watchdog）推 kind:'system' 事件；正文含工具名与结局双语，
    // 通知槽 2101（不占用审批槽 2500..2504 / 交还槽 2050）。
    notifyTimeoutSettled: ({ toolName, sessionId, outcome, notificationId }) => {
      try {
        const rejected = outcome === 'rejected'
        controlPlane?.notifyPhoneReliable?.({
          kind: 'system',
          title: rejected ? '审批已超时自动拒绝' : '审批已超时自动放行',
          body: rejected
            ? `「${toolName}」的审批超时未处理，已自动拒绝。/ The approval for "${toolName}" timed out and was auto-rejected.`
            : `「${toolName}」的审批超时未处理，已按仅本次自动放行。/ The approval for "${toolName}" timed out and was auto-allowed once.`,
          sessionId: sessionId === '' ? undefined : sessionId,
          notificationId,
        })
        broadcastMobileState()
      } catch (error) {
        log('approval timeout settle notify failed:', error?.message ?? error)
      }
    },
    // 手机模式开启时把审批倒计时缩短到 15 秒（仅作用于已推送审批卡的 timer 路径）；
    // 关闭时回落到配置值。会话级：只有开着手机模式的那个会话走短倒计时。
    timeoutMsOf: ({ baseTimeoutMs, sessionId }) => (isPhoneModeOn(sessionId) ? PHONE_MODE_APPROVAL_TIMEOUT_MS : baseTimeoutMs),
    // 手机模式开启时，读/点/输入等非 C3 动作直接放行；C3 仍由 phone-control 校验层硬拒绝。
    // 会话级：按发起审批的会话判定。
    isPhoneModeEnabled: (sessionId) => isPhoneModeOn(sessionId),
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

  /**
   * Personal Agent（MVP）：默认空规则 + shadow 模式。规则只存本机 PC。
   * 事件入口挂在 controlPlane 的 type:'event' 分支；执行复用 planRunner 的审批门。
   */
  const episodeRetentionDays = Number(process.env.DSH_PERSONAL_AGENT_EPISODE_RETENTION_DAYS)
  const eventRetentionDays = Number(process.env.DSH_PERSONAL_AGENT_RETENTION_DAYS)
  const maxEvents = Number(process.env.DSH_PERSONAL_AGENT_MAX_EVENTS)
  const maxInboxItems = Number(process.env.DSH_PERSONAL_AGENT_MAX_INBOX_ITEMS)
  const personalAgentEventStore = createEventStore({
    filePath: path.join(storeDir, 'personal-agent.sqlite'),
    log,
    ...(Number.isFinite(episodeRetentionDays) && episodeRetentionDays >= 0
      ? { episodeRetentionMs: Math.floor(episodeRetentionDays * 24 * 60 * 60 * 1000) }
      : {}),
    ...(Number.isFinite(eventRetentionDays) && eventRetentionDays >= 1
      ? { retentionMs: Math.floor(eventRetentionDays * 24 * 60 * 60 * 1000) }
      : {}),
    ...(Number.isFinite(maxEvents) && maxEvents >= 100 ? { maxEvents: Math.floor(maxEvents) } : {}),
    ...(Number.isFinite(maxInboxItems) && maxInboxItems >= 10 ? { maxInboxItems: Math.floor(maxInboxItems) } : {}),
  })
  // 重启后：只读调用可以安全重放，写操作保留占位，宁可失败也不重复副作用。
  personalAgentEventStore.recoverInterrupted('interrupted-by-restart', {
    isReplayable: (action) => classifyActionRisk(action) === 'read',
  })
  ctx.effect(() => () => personalAgentEventStore.close(), 'DSH Mobile Agent: personal agent event store')
  const personalAgentAutomationGrants = createAutomationGrants({ eventStore: personalAgentEventStore, log })
  personalAgentAutomationGrantsRef.current = personalAgentAutomationGrants

  /**
   * 模型服务懒解析：ctx.inject 可能异步就绪，调用时才读；
   * 宿主没有挂载 llm 时，任务会以 llm-unavailable 失败并进入重试，而不是让插件启动失败。
   */
  const personalAgentHost = { llm: null, agentDefaultModel: null }
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['llm', 'agentDefaultModel'], (scoped) => {
        if (scoped?.llm) personalAgentHost.llm = scoped.llm
        if (scoped?.agentDefaultModel) personalAgentHost.agentDefaultModel = scoped.agentDefaultModel
      })
    }
  } catch {
    /* 宿主未挂载：保留空实现，任务失败后重试。 */
  }

  const personalAgentLlm = createLlmClient({
    llm: {
      stream: (...args) => {
        const target = personalAgentHost.llm
        if (!target || typeof target.stream !== 'function') {
          throw Object.assign(new Error('ctx.llm is not available'), { code: 'llm-unavailable' })
        }
        return target.stream(...args)
      },
    },
    agentDefaultModel: {
      currentSelection: () => personalAgentHost.agentDefaultModel?.currentSelection?.() ?? null,
    },
    log,
  })
  // 连接器能力登记表（PRD M6-F6）：只读优先，写能力默认标记 write 供策略与审计使用。
  const personalAgentConnectors = createConnectorRegistry()
  // MCP 连接器：默认不配置；只有显式给出服务清单才拉起外部进程，单个服务失败不影响其余。
  let personalAgentMcpHub = null
  try {
    const mcpServers = parseMcpServerConfig(process.env.DSH_PERSONAL_AGENT_MCP_SERVERS ?? null)
    if (mcpServers.length > 0) {
      personalAgentMcpHub = createMcpHub({ servers: mcpServers, log })
      void personalAgentMcpHub.startAll().catch((error) => {
        log(`personal-agent: MCP 启动失败：${error?.message ?? error}`)
      })
      personalAgentConnectors.setStatus('mcp', 'scheduled')
      ctx.effect(
        () => () => {
          void personalAgentMcpHub?.closeAll()
        },
        'DSH Mobile Agent: personal agent mcp hub',
      )
    }
  } catch (error) {
    log(`personal-agent: MCP 配置无效，已忽略：${error?.message ?? error}`)
  }
  const personalAgentRuntime = createAgentRuntime({
    llmClient: personalAgentLlm,
    eventStore: personalAgentEventStore,
    mcpHub: personalAgentMcpHub,
    // MCP 工具审批门：MCP 语义未知一律按写入处理，逐次弹卡（超时 fail-closed），
    // 复用与 phone_control 相同的 requestDeviceApproval 管道与 always 红线。
    requestMcpApproval: async ({ action, args, runId, stepId, grant, signal }) => {
      const grantParts = []
      if (grant?.expiresAt) {
        const at = new Date(grant.expiresAt)
        if (!Number.isNaN(at.getTime())) grantParts.push(`有效期至 ${at.toISOString()}`)
      }
      if (Array.isArray(grant?.allowedActions) && grant.allowedActions.length > 0) {
        grantParts.push(`工具 ${grant.allowedActions.slice(0, 5).join(', ')}${grant.allowedActions.length > 5 ? ' 等' : ''}`)
      }
      return bridge.requestDeviceApproval({
        toolName: action,
        callId: `personal-agent-mcp-${runId}-${stepId}`,
        args: { tool: action, args },
        sessionId: '',
        automation: true,
        grantScope: grantParts.length > 0 ? grantParts.join('；') : null,
        signal,
      })
    },
    // 成本估算牌价（美元/百万 token）：JSON 数组或对象，例如
    // [{"provider":"openai","model":"gpt-...","inputPerMillion":1,"outputPerMillion":2}]
    modelPricing: (() => {
      const raw = process.env.DSH_PERSONAL_AGENT_MODEL_PRICING
      if (!raw) return null
      try {
        return JSON.parse(raw)
      } catch (error) {
        log(`personal-agent: invalid DSH_PERSONAL_AGENT_MODEL_PRICING, ignored: ${error?.message ?? error}`)
        return null
      }
    })(),
    // 停用的技能对模型工具同样不可见，与规则动作保持一致。
    resolveSkill: (id) => {
      const skill = personalAgentEventStore.getSkill(id)
      return skill === null || skill.enabled === false ? null : skill
    },
    log,
  })
  // 审批等待期间释放 worker 的并发名额：执行器只在运行进入/退出审批时回调，
  // 这里把 runId 映射回任务 id。门面（及 worker）稍后创建，用可变引用兜住。
  const personalAgentWorkerRef = { current: null }
  // 自动化动作不经会话级 phone mode：sessionId 传空、automation 标记强制审批超时 fail-closed。
  const personalAgentExecutor = createActionExecutor({
    eventStore: personalAgentEventStore,
    automationGrants: personalAgentAutomationGrants,
    executeAction: async ({ action, args, runId, stepId, grant, fingerprint, ruleId, trigger, autoApproved, signal }) => {
      // 授权范围摘要：自动化审批卡上直接展示边界（有效期 / 工具清单），用户不用翻规则。
      const grantParts = []
      if (grant?.expiresAt) {
        const at = new Date(grant.expiresAt)
        if (!Number.isNaN(at.getTime())) grantParts.push(`有效期至 ${at.toISOString()}`)
      }
      if (Array.isArray(grant?.allowedActions) && grant.allowedActions.length > 0) {
        grantParts.push(`工具 ${grant.allowedActions.slice(0, 5).join(', ')}${grant.allowedActions.length > 5 ? ' 等' : ''}`)
      }
      return planRunner.run({
        plan: { steps: [{ cap: action, args }] },
        callId: `personal-agent-${runId}-${stepId}`,
        deviceId: null,
        sessionId: '',
        automation: true,
        fingerprint,
        ruleId,
        trigger,
        grantScope: grantParts.length > 0 ? grantParts.join('；') : null,
        autoApproved: autoApproved === true,
        signal,
      })
    },
    log,
    onRunStateChange: (runId, status) => {
      const jobId = personalAgentEventStore.getRun?.(runId)?.jobId
      if (jobId === undefined || jobId === null) return
      const worker = personalAgentWorkerRef.current
      if (status === 'waiting_approval') worker?.markWaiting?.(jobId)
      else worker?.markRunning?.(jobId)
    },
  })

  // 日历轮询器在门面之后创建；健康摘要通过闭包读取它，未配置时保持为空。
  let personalAgentCalendar = null
  // 调度器同样在门面之后创建；健康摘要通过闭包读取，未就绪时返回空。
  let personalAgentSchedulerRef = null
  // 密钥引用：配置里只写 secret:NAME / env:NAME，值来自密钥文件、加密凭据库或环境变量。
  // 加密库（PRD M7-F9）：DSH_PERSONAL_AGENT_SECRETS_VAULT 指向 AES-256-GCM 文件，
  // 口令取 DSH_PERSONAL_AGENT_SECRETS_PASSPHRASE，不落盘；解锁失败整体跳过（fail-closed）。
  const personalAgentSecretsLoaded = loadSecrets({
    file: process.env.DSH_PERSONAL_AGENT_SECRETS_FILE ?? null,
    vault: process.env.DSH_PERSONAL_AGENT_SECRETS_VAULT ?? null,
    passphrase: process.env.DSH_PERSONAL_AGENT_SECRETS_PASSPHRASE ?? null,
  })
  if (personalAgentSecretsLoaded.vault.ok === false) {
    log(`personal-agent: secrets vault unavailable (${personalAgentSecretsLoaded.vault.reason}), vault keys skipped`)
  }
  const personalAgentSecretResolver = createSecretResolver({
    env: process.env,
    secrets: personalAgentSecretsLoaded.secrets,
  })
  const personalAgent = createPersonalAgent({
    log,
    eventStore: personalAgentEventStore,
    agentRuntime: personalAgentRuntime,
    actionExecutor: personalAgentExecutor,
    automationGrants: personalAgentAutomationGrants,
    connectorRegistry: personalAgentConnectors,
    webhookSecret:
      personalAgentSecretResolver.resolve(process.env.DSH_PERSONAL_AGENT_WEBHOOK_SECRET ?? null) ?? null,
    // 入站 webhook 限流参数（PRD M1-F5）：JSON 形如 {"rateCapacity":30,"rateRefillPerMs":2000}，
    // 未配置时用 event-sources 的内置默认值。
    webhookRateLimit: (() => {
      const raw = process.env.DSH_PERSONAL_AGENT_WEBHOOK_RATE_LIMIT
      if (typeof raw !== 'string' || raw.trim() === '') return null
      try {
        const parsed = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    })(),
    // 每分钟最多触发的规则动作数；设为 0 关闭限流。
    rateLimitPerMinute: Number.isFinite(Number(process.env.DSH_PERSONAL_AGENT_RATE_LIMIT_PER_MINUTE))
      ? Number(process.env.DSH_PERSONAL_AGENT_RATE_LIMIT_PER_MINUTE)
      : 60,
    // 长结果落盘目录；未配置时只回投截断后的摘要。
    artifactsDir: path.join(storeDir, 'artifacts'),
    // 免打扰时间窗（如 "23:00-07:00"）：只静音手机结果推送，Inbox 与死信告警不受影响。
    quietHours: process.env.DSH_PERSONAL_AGENT_QUIET_HOURS ?? null,
    // 同 correlationId / 同来源连发事件的去抖窗口（毫秒，0 关闭）。
    debounceWindowMs: Number.isFinite(Number(process.env.DSH_PERSONAL_AGENT_DEBOUNCE_WINDOW_MS))
      ? Math.max(0, Number(process.env.DSH_PERSONAL_AGENT_DEBOUNCE_WINDOW_MS))
      : 0,
    // 指标超阈值告警（PRD M8-F4）：JSON，如 {"maxFailureRate":0.5,"maxQueueDepth":20}。
    alertThresholds: (() => {
      const raw = process.env.DSH_PERSONAL_AGENT_ALERT_THRESHOLDS
      if (!raw) return null
      try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    })(),
    skillSigningKey: process.env.DSH_PERSONAL_AGENT_SKILL_SIGNING_KEY ?? null,
    // 出站 webhook 的 DNS 解析：拒绝解析到内网/环回地址的主机，防 DNS 重绑定。
    resolveHost: (host) => lookup(host, { all: true }),
    mcpHub: personalAgentMcpHub,
    extraHealth: () => ({
      websocketOnline: (controlPlane?.onlineDeviceIds?.() ?? []).length > 0,
      ...(personalAgentCalendar === null ? {} : { calendar: personalAgentCalendar.lastResult() }),
      ...(personalAgentSchedulerRef === null ? {} : { scheduler: personalAgentSchedulerRef.list() }),
    }),
    // controlPlane 在本函数稍后才创建；回调只在任务执行时调用，此时已初始化。
    // 结果回投用可靠通道：手机离线时暂存，重连后冲刷，不静默丢失。
    notifyPhone: (payload) => controlPlane?.notifyPhoneReliable?.(payload) ?? controlPlane?.notifyPhone?.(payload),
    notify: (payload) => {
      hub.broadcast(payload)
      // 规则 notify 动作的决策此前只广播到 SSE，手机上收不到真正的系统通知。
      // 把带 title/body 的 notified 决策经可靠通道推到已配对设备（离线暂存、重连补发）。
      if (payload?.type === 'personal-agent' && payload?.outcome === 'notified'
        && typeof payload.title === 'string' && typeof payload.body === 'string') {
        try {
          controlPlane?.notifyPhoneReliable?.({ title: payload.title, body: payload.body })
        } catch (error) {
          log(`personal-agent: rule notify phone push failed: ${error?.message ?? error}`)
        }
      }
    },
    executePlan: async (plan) => {
      // 手机模式是会话级的；Personal Agent 必须借用当前已开启手机模式的会话 id，
      // 否则 planRunner 的审批卡会走手机端人工确认，而不是本会话的自动放行。
      const sessionId = process.env.DSH_SESSION_ID || phoneModeStore.enabledSessions().find((id) => id !== '') || ''
      return planRunner.run({
        plan: { steps: plan.instructions },
        callId: `personal-agent-${plan.ruleId ?? 'rule'}`,
        deviceId: null,
        sessionId,
        automation: plan.automation === true,
        ruleId: plan.ruleId ?? null,
        trigger: summarizeTrigger(plan.event),
      })
    },
  })

  personalAgentWorkerRef.current = personalAgent.worker ?? null
  personalAgent.worker?.start()
  // 重启后只重排没有副作用的中断运行；有写操作或审批痕迹的运行留给人工决定（retryRun 需 force）。
  try {
    const resumed = personalAgent.resumeInterruptedJobs?.()
    if (resumed !== undefined && (resumed.resumed.length > 0 || resumed.skipped.length > 0)) {
      log?.info?.(`[personal-agent] restart recovery: resumed=${resumed.resumed.length} skipped=${resumed.skipped.length}`)
    }
  } catch (error) {
    log?.warn?.(`[personal-agent] restart recovery failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  ctx.effect(
    () => () => {
      personalAgent.worker?.stop()
    },
    'DSH Mobile Agent: personal agent job worker',
  )

  const personalAgentScheduler = createScheduler({
    rulesStore: personalAgent.rulesStore,
    handleEnvelope: (env) => personalAgent.handleScheduledEnvelope(env),
    eventStore: personalAgentEventStore,
    log,
  })
  personalAgentSchedulerRef = personalAgentScheduler
  personalAgentScheduler.start()
  ctx.effect(() => () => personalAgentScheduler.stop(), 'DSH Mobile Agent: personal agent scheduler')

  // 日历连接器（可选）：配置 ICS 地址后定时拉取，把窗口内的会议投递成 webhook 事件（payload.kind = 'calendar'）。
  const calendarUrl = personalAgentSecretResolver.resolve(process.env.DSH_PERSONAL_AGENT_CALENDAR_URL ?? null)
  if (typeof calendarUrl === 'string' && calendarUrl !== '') {
    const calendarMinutes = Number(process.env.DSH_PERSONAL_AGENT_CALENDAR_INTERVAL_MINUTES)
    const calendarPoller = createCalendarPoller({
      url: calendarUrl,
      ...(Number.isFinite(calendarMinutes) && calendarMinutes >= 1
        ? { intervalMs: Math.min(1440, Math.floor(calendarMinutes)) * 60_000 }
        : {}),
      eventStore: personalAgentEventStore,
      ingest: (item) =>
        personalAgent.ingestExternal({
          sourceId: 'calendar',
          eventId: `${item.uid}@${item.start}`,
          kind: 'calendar',
          occurredAt: item.start,
          payload: { uid: item.uid, start: item.start, end: item.end, allDay: item.allDay, summary: item.summary, location: item.location },
        }),
      log,
    })
    personalAgentCalendar = calendarPoller
    personalAgentConnectors.setStatus('calendar-ics', 'scheduled')
    calendarPoller.start()
    ctx.effect(() => () => calendarPoller.stop(), 'DSH Mobile Agent: personal agent calendar poller')
  }

  // 只读 HTTP 连接器（可选）：定时 GET 公网 https JSON/文本，归一化为外部事件。
  const httpConnectorUrls = (() => {
    const raw = process.env.DSH_PERSONAL_AGENT_HTTP_CONNECTOR_URLS
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed.filter((url) => typeof url === 'string' && url.startsWith('https://')).slice(0, 10) : []
    } catch {
      return []
    }
  })()
  if (httpConnectorUrls.length > 0) {
    const httpConnector = createHttpConnector({ resolveHost: (host) => lookup(host, { all: true }) })
    const httpMinutes = Number(process.env.DSH_PERSONAL_AGENT_HTTP_CONNECTOR_INTERVAL_MINUTES)
    const httpIntervalMs = Math.min(1440, Number.isFinite(httpMinutes) && httpMinutes >= 1 ? Math.floor(httpMinutes) : 15) * 60_000
    let polling = false
    const pollOnce = async () => {
      if (polling) return
      polling = true
      try {
        for (const url of httpConnectorUrls) {
          try {
            await httpConnector.poll({ url, agent: personalAgent })
            personalAgentConnectors.setStatus('http-read', 'ok')
          } catch (error) {
            personalAgentConnectors.setStatus('http-read', error?.code ?? 'poll-failed')
            log(`personal-agent: HTTP 连接器拉取失败：${error?.message ?? error}`)
          }
        }
      } finally {
        polling = false
      }
    }
    const httpTimer = setInterval(() => void pollOnce(), httpIntervalMs)
    httpTimer.unref?.()
    ctx.effect(() => () => clearInterval(httpTimer), 'DSH Mobile Agent: personal agent http connector')
    personalAgentConnectors.setStatus('http-read', 'scheduled')
    void pollOnce()
  }

  // 只读邮件连接器（可选）：IMAP 轮询未读邮件头部，投成外部事件（payload.kind 见 email-unread 规则）。
  const emailHost = process.env.DSH_PERSONAL_AGENT_EMAIL_HOST ?? ''
  if (emailHost !== '') {
    const emailPassword = personalAgentSecretResolver.resolve(
      process.env.DSH_PERSONAL_AGENT_EMAIL_PASSWORD ?? null,
    )
    const emailUser = process.env.DSH_PERSONAL_AGENT_EMAIL_USER ?? ''
    if (typeof emailPassword !== 'string' || emailPassword === '' || emailUser === '') {
      personalAgentConnectors.setStatus('email-imap', 'missing-credentials')
      log('personal-agent: 邮件连接器缺少 DSH_PERSONAL_AGENT_EMAIL_USER 或可用的 DSH_PERSONAL_AGENT_EMAIL_PASSWORD（支持 env:/secret: 引用），已跳过')
    } else {
      try {
        const emailClient = createImapClient({
          host: emailHost,
          port: Number(process.env.DSH_PERSONAL_AGENT_EMAIL_PORT) || (process.env.DSH_PERSONAL_AGENT_EMAIL_TLS === '0' ? 143 : 993),
          tls: process.env.DSH_PERSONAL_AGENT_EMAIL_TLS !== '0',
          user: emailUser,
          password: emailPassword,
          mailbox: process.env.DSH_PERSONAL_AGENT_EMAIL_MAILBOX ?? 'INBOX',
          log,
        })
        const emailConnector = createEmailConnector({ client: emailClient, agent: personalAgent, log })
        const emailMinutes = Number(process.env.DSH_PERSONAL_AGENT_EMAIL_INTERVAL_MINUTES)
        const emailIntervalMs = Math.min(1440, Number.isFinite(emailMinutes) && emailMinutes >= 1 ? Math.floor(emailMinutes) : 10) * 60_000
        let emailPolling = false
        const emailPollOnce = async () => {
          if (emailPolling) return
          emailPolling = true
          try {
            const result = await emailConnector.poll()
            personalAgentConnectors.setStatus('email-imap', result.ok === true ? 'ok' : `poll-failed:${result.error}`)
            if (result.ok !== true) log(`personal-agent: 邮件轮询失败：${result.error}`)
          } catch (error) {
            personalAgentConnectors.setStatus('email-imap', error?.code ?? 'poll-failed')
            log(`personal-agent: 邮件轮询异常：${error?.message ?? error}`)
          } finally {
            emailPolling = false
          }
        }
        const emailTimer = setInterval(() => void emailPollOnce(), emailIntervalMs)
        emailTimer.unref?.()
        ctx.effect(() => () => clearInterval(emailTimer), 'DSH Mobile Agent: personal agent email connector')
        personalAgentConnectors.setStatus('email-imap', 'scheduled')
        void emailPollOnce()
      } catch (error) {
        personalAgentConnectors.setStatus('email-imap', error?.code ?? 'invalid-config')
        log(`personal-agent: 邮件连接器配置无效：${error?.message ?? error}`)
      }
    }
  } else {
    personalAgentConnectors.setStatus('email-imap', 'disabled')
  }

  // IM Bot 连接器（可选）：Telegram 长轮询只读入站；出站回复需单独显式开关，开启后按写能力重新登记。
  const telegramToken = personalAgentSecretResolver.resolve(
    process.env.DSH_PERSONAL_AGENT_TELEGRAM_TOKEN ?? null,
  )
  if (typeof telegramToken === 'string' && telegramToken !== '') {
    const telegramChats = (process.env.DSH_PERSONAL_AGENT_TELEGRAM_CHATS ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => /^-?\d{1,20}$/.test(item))
    const telegramOutbound = process.env.DSH_PERSONAL_AGENT_TELEGRAM_OUTBOUND === '1'
    if (telegramChats.length === 0) {
      personalAgentConnectors.setStatus('telegram-bot', 'missing-allowlist')
      log('personal-agent: IM 连接器缺少 DSH_PERSONAL_AGENT_TELEGRAM_CHATS（逗号分隔的会话 id 白名单），已跳过')
    } else {
      try {
        if (telegramOutbound) {
          // 出站回复是写行为：重新登记为 write 能力，注册表自检会强制风险为 write。
          personalAgentConnectors.register({
            id: 'telegram-bot',
            kind: 'im',
            capabilities: ['read', 'write'],
            scopes: ['im:read', 'im:send'],
            credentials: { required: true, envVar: 'DSH_PERSONAL_AGENT_TELEGRAM_TOKEN' },
            risk: 'write',
            rateLimitPerMinute: 60,
          })
        }
        const telegramConnector = createTelegramConnector({
          token: telegramToken,
          chatAllowlist: telegramChats,
          agent: personalAgent,
          outbound: telegramOutbound,
          log,
        })
        personalAgentConnectors.setStatus('telegram-bot', telegramOutbound ? 'running-outbound' : 'running')
        telegramConnector.start()
        ctx.effect(() => telegramConnector.stop(), 'DSH Mobile Agent: personal agent telegram connector')
      } catch (error) {
        personalAgentConnectors.setStatus('telegram-bot', error?.code ?? 'invalid-config')
        log(`personal-agent: IM 连接器配置无效：${error?.message ?? error}`)
      }
    }
  } else {
    personalAgentConnectors.setStatus('telegram-bot', 'disabled')
  }

  if (typeof ctx.provide === 'function') ctx.provide('dshMobileBridgePersonalAgent', personalAgent)

  const controlPlane = createControlPlane({
    config,
    log,
    pairing,
    hub,
    onProfile: (profile) => {
      phoneProfile.ingest(profile)
    },
    personalAgent,
  })

  const skillStore = createSkillStore({ log })

  /**
   * 自动沉淀：每轮手机操作完成 → 轨迹入队 → 后台 LLM 判定重复/更新/新建 → 落 SQL。
   *
   * 采集挂在 controlPlane.execute 上（phone_control、原子工具、run_plan、phone_flow、
   * skill 重放全部收敛于此），入队挂在 turn/end 事件上（只有正常完成、根会话、
   * 且本轮确有成功的非只读动作才入队）。任何环节失败都不影响手机操作本身。
   */
  const skillLearning = createSkillLearningRuntime({
    ctx,
    log,
    // 库与 JSON Skill 目录同处 app-memory，避免两套数据分散在两个目录。
    dbPath: path.join(storeDir, 'app-memory', 'skill-learning.sqlite'),
    // 首次建库把已有 verified Skill 导入为去重基线，避免老数据被重复新建。
    readVerifiedSkills: () => skillStore.listRunnable(),
  })
  // 所有下发入口都复用这一层包装，采集才覆盖得到全部手机操作。
  const trackedControlPlane = withActivityTracking(controlPlane, skillLearning.tracker)
  const disposeSkillLearningEvent = ctx.on('session/event', skillLearning.handle, { global: true })
  if (typeof disposeSkillLearningEvent === 'function') ctx.effect(() => () => disposeSkillLearningEvent())
  ctx.effect(() => () => skillLearning.dispose(), 'DSH Mobile Agent: skill learning runtime')

  const planRunner = createPlanRunner({ bridge, controlPlane: trackedControlPlane, riskByCap: PHONE_RISK_BY_CAP, log })
  const phoneControlTool = createPhoneControlTool({
    bridge,
    controlPlane: trackedControlPlane,
    planRunner,
    riskByCap: PHONE_RISK_BY_CAP,
    screenshotStore,
    ocrService,
    somService,
  })
  const flowRunner = createFlowRunner({
    bridge,
    controlPlane: trackedControlPlane,
    riskByCap: PHONE_RISK_BY_CAP,
    log,
  })
  const skillRunner = createSkillRunner({ skillStore, flowRunner, log })
  if (typeof ctx.provide === 'function') {
    ctx.provide('dshMobileBridgePhoneControl', phoneControlTool)
    ctx.provide('dshMobileBridgeSkillStore', skillStore)
    ctx.provide('dshMobileBridgeSkillRunner', skillRunner)
  }

  /**
   * 手机通知直连（会话完成 / 需要澄清 / 工具审批）→ 控制通道 `notify` 帧 → App 系统通知。
   */
  const phoneNotifier = createPhoneNotifier({
    log,
    getTitle: sessionTitleOf,
    send: (payload) => controlPlane.notifyPhone(payload),
  })
  const disposePhoneNotify = ctx.on('session/event', phoneNotifier.handle, { global: true })
  if (typeof disposePhoneNotify === 'function') ctx.effect(() => () => disposePhoneNotify())

  // 手机端个人智能体页：经已认证控制通道读写脱敏摘要与受控动作，管理面仍为 loopback-only。
  mobilePersonalAgentBridge = createMobilePersonalAgentBridge({
    personalAgent,
    approvals: bridge,
    send: (deviceId, frame) => controlPlane.sendFrame(deviceId, frame),
    onlineDeviceIds: () => controlPlane.onlineDeviceIds(),
    log,
  })
  controlPlane.setMobilePersonalAgent(mobilePersonalAgentBridge)

  // 把画像注册为 agent 可读的只读工具（如宿主提供公开注册 API）。
  // 取 weakest mechanism：注册表缺失时静默降级为 ctx.provide + HTTP 入口，
  // 不阻塞插件加载；executor 未挂载时该工具调用失败也不影响其它能力。
  const disposeProfileTool = registerPhoneProfileTool(ctx, phoneProfile, log)
  if (disposeProfileTool) ctx.effect(() => () => disposeProfileTool())

  // 把手机控制/计划注册为真实 agent 工具，使对话可直接驱动手机操作。
  // 与画像同款降级：拿不到注册表时静默跳过；execute 委托 invoke 内的审批/自动放行门。
  const disposePhoneControlTool = registerPhoneControlAgentTool(ctx, phoneControlTool, log)
  if (disposePhoneControlTool) ctx.effect(() => () => disposePhoneControlTool())

  // 原子工具：单一职责 schema，内部仍走 phoneControlTool 的审批/安全门。
  const disposeAtomicPhoneTools = registerAtomicPhoneTools(ctx, phoneControlTool, log)
  if (disposeAtomicPhoneTools) ctx.effect(() => () => disposeAtomicPhoneTools())

  // 一次审批的多步流程入口（非 C3；make_call/send_sms 硬拒绝）。
  const disposePhoneFlowTool = registerPhoneFlowTool(ctx, flowRunner, log)
  if (disposePhoneFlowTool) ctx.effect(() => () => disposePhoneFlowTool())

  // AppMemory 配方沉淀注册为 agent 只读/管理工具（本机 PC，不含凭证，不绕过审批）。
  const disposeAppMemoryTool = registerAppMemoryTool(ctx, appMemory, log)
  if (disposeAppMemoryTool) ctx.effect(() => () => disposeAppMemoryTool())

  // Agent 路由查询工具：委派前按任务文本选人（只读决策，不代执行）。
  const disposeAgentRouteTool = registerAgentRouteTool(ctx, agentRouter, log)
  if (disposeAgentRouteTool) ctx.effect(() => () => disposeAgentRouteTool())

  // Skill 确定性重放入口：list 供模型按 Description 判断，run 不经模型直接下发 plan。
  const disposeSkillTool = registerSkillTool(ctx, { skillStore, skillRunner, appMemory, log })
  if (disposeSkillTool) ctx.effect(() => () => disposeSkillTool())

  // 陌生 App 自主学习决策入口（plan/record/finalize，C2/C3 硬拦截，不直接驱动手机）。
  const disposeLearnTool = registerLearnTool(ctx, appMemory, phoneProfile, log)
  if (disposeLearnTool) ctx.effect(() => () => disposeLearnTool())

  // 视觉兜底定位（D6）：UI 树不足时经当前 DSH 会话引用的视觉模型识图→屏幕坐标，
  // C2 敏感页禁止上传，不直接驱动手机。
  const disposeVisionTool = registerVisionLocateTool(ctx, log, screenshotStore)
  if (disposeVisionTool) ctx.effect(() => () => disposeVisionTool())

  // 实时工具门：开关手机模式时，立刻把电脑工具从 agent 的 schema 列表里移除，
  // 并把手机工具加回来（反向同理）。注册顺序必须在所有手机工具之后，
  // 否则首次 deny 计算时还看不到 phone_control。
  const gate = registerPhoneToolGate(ctx, log)
  phoneToolGate = gate
  ctx.effect(() => () => {
    gate.dispose()
    if (phoneToolGate === gate) phoneToolGate = null
  })

  // 心跳：保持 SSE 连接与中间代理不空闲超时。
  const heartbeat = setInterval(() => hub.heartbeat(), 20_000)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  let publicBaseCache
  let tunnelImpl
  // PC 侧 LAN 地址签名：变化时主动推 channels_changed，手机不用等旧连接死掉才发现。
  const LAN_WATCH_INTERVAL_MS = 30_000
  let lastLanSignature
  let lanWatcher = undefined
  let tunnelWatchdog = undefined
  const broadcastChannelsChanged = () => {
    try {
      controlPlane?.channelsChanged?.()
    } catch (error) {
      log('channels_changed broadcast failed:', error?.message ?? error)
    }
  }
  const startLanWatcher = () => {
    if (lanWatcher !== undefined) return
    lanWatcher = setInterval(() => {
      try {
        const signature = lanAddresses()
          .map((entry) => entry.address)
          .sort()
          .join(',')
        if (lastLanSignature !== undefined && signature !== lastLanSignature) {
          log(`lan bindings changed: ${lastLanSignature || '(none)'} -> ${signature || '(none)'}`)
          publicBaseCache = undefined
          broadcastChannelsChanged()
        }
        lastLanSignature = signature
      } catch {
        /* ignore */
      }
    }, LAN_WATCH_INTERVAL_MS)
    if (typeof lanWatcher.unref === 'function') lanWatcher.unref()
  }
  const getPublicBase = async () => {
    if (typeof publicBaseCache === 'string') return publicBaseCache
    publicBaseCache = await resolvePublicBase(config, config.edgePort, edge?.bindings?.() ?? [], log, tunnelImpl?.url?.())
    log(`publicBase = ${publicBaseCache}`)
    return publicBaseCache
  }

  // 隧道工厂：按 tunnelMode 产出同构的 {start,stop,status,url}。
  // cloudflared（quick/token）与 SakuraFrp（frpc）共用同一份健康看护约定。
  // C-3/C-7：隧道事件（地址变更/重启/降级/恢复）经 phone-notify 可靠通道推手机，
  // 槽 2103；构造与去重在各自模块内完成（60s 去重防风暴轰炸）。
  const tunnelNotify = (event) => {
    try {
      controlPlane?.notifyPhoneReliable?.({ ...event, notificationId: 2103 })
    } catch (error) {
      log('tunnel notify failed:', error?.message ?? error)
    }
  }
  const buildTunnel = () => {
    if (config.tunnelMode === 'sakura') {
      return createSakuraFrp({
        config,
        targetPort: config.edgePort,
        log,
        notify: tunnelNotify,
        healthUrl: () => config.publicBase || tunnelImpl?.url?.(),
        onUrl: (url) => {
          publicBaseCache = undefined
          log(`publicBase switched to tunnel: ${url}`)
          void getPublicBase()
          broadcastChannelsChanged()
        },
      })
    }
    return createCloudflared({
      config,
      targetPort: config.edgePort,
      log,
      notify: tunnelNotify,
      // 健康看护：token 模式探测固定域名；quick 模式探测解析出的临时地址。
      healthUrl: () => config.publicBase || tunnelImpl?.url?.(),
      onUrl: (url) => {
        publicBaseCache = undefined
        log(`publicBase switched to tunnel: ${url}`)
        void getPublicBase()
        broadcastChannelsChanged()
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
  // C-9：失败不再静默——结构化结果进设置状态（与 edge startError 汇合）+ system 通知（槽 2102）。
  let tunnelRebuildResult = null
  const rebuildTunnel = async () => {
    const result = { ok: true, mode: config.tunnelMode, error: undefined, at: Date.now() }
    try {
      await tunnelImpl.stop()
    } catch (error) {
      result.error = error?.message ?? String(error)
    }
    for (let index = 0; index < 20; index += 1) {
      if (tunnelImpl.status().running !== true) break
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    publicBaseCache = undefined
    tunnelImpl = buildTunnel()
    try {
      await tunnelImpl.start()
    } catch (error) {
      // sakura 缺 token 等场景 start() 会 throw——落到结构化结果而不是静默吞掉。
      result.ok = false
      result.error = error?.message ?? String(error)
    }
    publicBaseCache = undefined
    broadcastChannelsChanged()
    // 「没抛但没跑起来」（二进制缺失、token 模式缺配置等被 start 内部消化）也算失败。
    const state = tunnelImpl.status()
    if (result.ok === true && state?.running !== true) {
      result.ok = false
      result.error = state?.lastError ?? 'tunnel did not start'
    }
    tunnelRebuildResult = result
    if (result.ok === true) {
      log(`tunnel rebuilt ok (mode ${config.tunnelMode})`)
    } else {
      log(`tunnel rebuild failed: ${result.error}`)
      try {
        controlPlane?.notifyPhoneReliable?.({
          kind: 'system',
          title: '隧道重建失败',
          body: `隧道重建失败（${result.error}）。请检查隧道配置后重试。/ Tunnel rebuild failed (${result.error}). Check the tunnel settings and retry.`,
          notificationId: 2102,
        })
      } catch (error) {
        log('tunnel rebuild notify failed:', error?.message ?? error)
      }
    }
    return result
  }

  let edge
  // C-2：edge 启动失败的结构化状态（最近一次 start 结果），供设置页 /status 展示。
  let edgeStartError = null
  let routes

  ctx.inject(['webServer', 'connection'], (scoped) => {
    try {
      const port = scoped.webServer.port
      config.dshPort = port
      const getLaunchUrl = () => {
        return resolveLaunchUrl({
          ctx: scoped,
          webServer: scoped.webServer,
          connection: scoped.connection,
          port,
          log,
        })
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
        setPhoneMode,
        isPhoneModeOn,
        agentRouter,
        starCadence,
        phoneProfile,
        phoneControlTool,
        appMemory,
        personalAgent,
        personalAgentArtifactsDir: path.join(storeDir, 'artifacts'),
        skillStore,
        skillRunner,
        // Tailscale 一键接入：把固定地址立即应用到运行中的 config，并清缓存让二维码即时更新。
        setPublicBase: (url) => {
          config.publicBase = typeof url === 'string' ? url : ''
          publicBaseCache = undefined
          broadcastChannelsChanged()
        },
        rebuildTunnel,
        // C-6：/logs/tail.json 的数据源（loopback only）。
        tailGatewayLog: (maxLines) => gatewayLog.tail(maxLines),
        getEdgeStatus: () => ({
          listening: edge?.isListening?.() === true,
          host: config.edgeHost,
          port: config.edgePort,
          bindings: edge?.bindings?.() ?? [],
          // C-2：启动失败的结构化信息（成功启动后为 null），设置页据此显示可行动文案。
          startError: edgeStartError,
          // C-9：最近一次隧道重建的结构化结果（与 C-2 的 startError 在同一状态源汇合）。
          tunnelRebuild: tunnelRebuildResult,
        }),
        // 看门狗在 edge 启动后才创建，这里惰性读取供设置页展示。
        getWatchdogStatus: () =>
          tunnelWatchdog?.state
            ? {
                lastTickAt: tunnelWatchdog.state.lastTickAt,
                lastServiceState: tunnelWatchdog.state.lastServiceState,
                lastProbeOk: tunnelWatchdog.state.lastProbeOk,
                streak: tunnelWatchdog.state.streak,
                lastAction: tunnelWatchdog.state.lastAction,
                lastFix: tunnelWatchdog.state.lastFix,
              }
            : null,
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
      })

      edge = createEdge({ config, log, pairing, hub, origins, hostLogin, controlPlane })
      controlPlane.start()
      edge.start().then((result) => {
        publicBaseCache = undefined
        if (result?.ok !== true) {
          // C-2：端口占用等失败必须可感知 —— 结构化写入设置状态 + 可行动日志文案。
          // 不自动换端口（配置漂移风险），只给建议值。
          const error = result?.errors?.[0]?.error ?? 'unknown'
          const busy = error === 'EADDRINUSE'
          edgeStartError = {
            error,
            port: config.edgePort,
            // zh 为主、en 为辅：设置页按浏览器语言二选一展示。
            hint: busy
              ? {
                  zh: `edge 端口 ${config.edgePort} 被占用，请在配置中改 edgePort（例如 18787）或释放端口后重启`,
                  en: `edge port ${config.edgePort} is already in use; change edgePort in settings (e.g. 18787) or free the port and restart`,
                }
              : {
                  zh: `edge 启动失败（${error}），请检查端口/防火墙后重启`,
                  en: `edge failed to start (${error}); check the port/firewall and restart`,
                },
            bindings: result?.bindings ?? [],
          }
          log(edgeStartError.hint.zh)
          log('edge did not start: the plugin still serves pairing routes on the host, but no phone can reach it')
          return
        }
        // C-33：ok=true 只表示至少有一个地址绑定成功。其余地址的绑定错误（如某个 LAN 地址
        // 被占用/权限不足）以前被成功分支直接清成 null，设置页永远看不到部分失败。
        // 这里把 errors 保留为 partial 状态；全部地址都成功才清空。
        const partialErrors = Array.isArray(result?.errors)
          ? result.errors.filter((entry) => entry && entry.error)
          : []
        if (partialErrors.length > 0) {
          const detail = partialErrors
            .map((entry) => `${entry.address ?? '?'}: ${entry.error}`)
            .join('; ')
          const bound = result.bindings.join(', ')
          edgeStartError = {
            partial: true,
            error: partialErrors[0].error ?? 'bind failed',
            port: config.edgePort,
            hint: {
              zh: `部分地址绑定失败（${detail}）。仅 ${bound} 可用，请检查端口/防火墙或配置`,
              en: `some addresses failed to bind (${detail}); only ${bound} is reachable — check the port/firewall or settings`,
            },
            bindings: result.bindings,
          }
          log(edgeStartError.hint.zh)
        } else {
          edgeStartError = null
        }
        log(`edge bindings: ${result.bindings.join(', ')}`)
        void getPublicBase()
        startLanWatcher()
        if (config.tunnelEnabled) {
          // P0-7：隧道启动失败绝不宕进程 —— 记日志，保留 edge 继续运行（局域网直连仍可用）。
          Promise.resolve(tunnel.start()).catch((error) => log('tunnel start failed:', error?.message ?? String(error)))
        }
        // 隧道看门狗：serviceManaged=true 时每分钟核对服务与公网入口，异常自动拉起并推手机通知。
        try {
          tunnelWatchdog = startTunnelWatchdog({
            storeDir,
            config,
            deps: {
              log,
              notify: (payload) => {
                try {
                  // 隧道故障时手机 WS 往往也断，notifyPhone 必 0 送达；用可靠版暂存，重连冲刷。
                  controlPlane?.notifyPhoneReliable?.(payload) ?? controlPlane?.notifyPhone?.(payload)
                } catch (error) {
                  log('watchdog notify failed:', error?.message ?? error)
                }
              },
            },
          })
        } catch (error) {
          log(`tunnel watchdog failed to start: ${String(error?.message ?? error)}`)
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
            if (lanWatcher !== undefined) clearInterval(lanWatcher)
          } catch {
            /* ignore */
          }
          lanWatcher = undefined
          try {
            tunnelWatchdog?.stop?.()
          } catch {
            /* ignore */
          }
          tunnelWatchdog = undefined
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
        disposeApproval?.()
      } catch {
        /* ignore */
      }
      try {
        phoneNotifier.dispose()
      } catch {
        /* ignore */
      }
      try {
        args?.dispose?.()
      } catch {
        /* ignore */
      }
      // C-35：卸载/退出前把网关日志队列排空，避免最近几条诊断日志留在内存里丢失。
      try {
        void gatewayLog.flush()
      } catch {
        /* ignore */
      }
    },
    'DSH Mobile Agent: approval bridge + phone notifier + timers',
  )

  return undefined
}
