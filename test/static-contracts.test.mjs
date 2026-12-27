// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 静态契约 C1 / C2 / C5：改名、新组件挂载、locale 键集、旧确认卡片彻底移除。
 *
 * 这些是文本级断言：client.js 由宿主浏览器按源文件加载（无构建步骤），
 * locale JSON 由 Cordis 在未激活插件时读取显示元数据，因此文本本身就是契约。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { PHONE_RISK_BY_CAP } from '../lib/phone-plan-schema.js'
import { PHONE_CONTROL_SCHEMA, HIGH_RISK_ACTIONS } from '../lib/phone-control.js'

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8')

let passed = 0
const pass = (name) => {
  passed += 1
  console.log('PASS', name)
}

const client = read('../client.js')

// C1：插件在 DSH 插件列表/设置里显示 Mobile Agent；配置分组可折叠；说明走问号 tooltip；绑定密码卡片已挂载；旧配对确认 UI 消失。
{
  assert.match(client, /settingsTitle: 'Mobile Agent'/)
  assert.doesNotMatch(client, /手机分身|Phone Mirror/)
  assert.match(client, /bindTitle: ZH \? '绑定密码'/)
  assert.match(client, /h\(BindingCard, null\)/)
  assert.match(client, /className: 'dmb-group', open:/)
  assert.match(client, /function HelpTip\(props\)/)
  assert.match(client, /function ConfigTitle\(props\)/)
  assert.doesNotMatch(client, /pair-request-resolved/)
  assert.doesNotMatch(client, /PairCard/)
  assert.doesNotMatch(client, /pairCode/)
  assert.doesNotMatch(client, /pairHint/)
  assert.doesNotMatch(client, /手机桥接|Mobile Bridge|配对码|扫码配对/)
  pass('C1 rename to Mobile Agent, collapsible groups + HelpTip, BindingCard mounted, old pairing UI removed')
}

// C2：SakuraFrp 卡片与 Tailscale 国外用户备注并存。
{
  assert.match(client, /function SakuraCard\(\)/)
  assert.match(client, /h\(SakuraCard, null\)/)
  assert.match(client, /sfTitle: ZH \? 'SakuraFrp 免费穿透/)
  assert.match(client, /tsNote: ZH/)
  assert.match(client, /仅适合国外用户/)
  assert.match(client, /h\(TailscaleCard, null\)/)
  assert.match(client, /T\.tsNote/)
  assert.match(client, /h\(CloudflareCard, null\)/)
  assert.match(client, /h\(ChannelSwitchCard, null\)/)
  pass('C2 SakuraCard + overseas-only Tailscale note, all legacy cards still mounted')
}

// C5：locale 显示元数据与 pair 键集。
{
  const zh = JSON.parse(read('../locale/zh.json'))
  const en = JSON.parse(read('../locale/en.json'))
  assert.equal(zh.meta.title, 'Mobile Agent')
  assert.equal(en.meta.title, 'Mobile Agent')
  assert.doesNotMatch(read('../locale/zh.json'), /手机分身/)
  assert.doesNotMatch(read('../locale/en.json'), /Phone Mirror/)
  for (const locale of [zh, en]) {
    assert.equal('wait' in locale.pair, false)
    assert.equal('code' in locale.pair, false)
    assert.equal('noCode' in locale.pair, false)
    assert.equal('mismatch' in locale.pair, false)
    assert.equal('expires' in locale.pair, false)
    for (const key of ['title', 'h1', 'hint', 'password', 'name', 'url', 'qrAlt', 'wrongPassword', 'tooMany', 'busy', 'limit', 'submit']) {
      assert.equal(typeof locale.pair[key], 'string', `locale pair.${key} must be a string`)
    }
  }
  pass('C5 locale metadata + pair key set (no wait/code/noCode/mismatch/expires)')
}

// 附加：PWA 安装名与图标无障碍标签同步改名（手机「添加到主屏幕」看到的名字）。
{
  const pwa = read('../lib/pwa.js')
  const icon = read('../icon.svg')
  assert.ok(Buffer.byteLength(icon, 'utf8') <= 256 * 1024, 'icon.svg must fit the DSH 256 KiB inline icon limit')
  assert.doesNotMatch(icon, /c2pa|jumbf/i, 'icon.svg must not carry C2PA provenance payloads')
  assert.match(pwa, /name: 'Mobile Agent'/)
  assert.doesNotMatch(pwa, /手机分身|Phone Mirror|Mobile Bridge/)
  assert.match(icon, /aria-label="Mobile Agent"/)
  assert.doesNotMatch(icon, /手机分身|Phone Mirror/)
  pass('C6 PWA manifest + icon renamed to Mobile Agent')
}

// 附加：旧确认轮询/自动同意逻辑在生产代码里没有半删残留（历史文档与测试断言除外）。
{
  const production = ['../index.js', '../client.js', '../lib/routes.js', '../lib/edge.js', '../lib/pairing.js', '../lib/host-login.js']
    .map(read).join('\n')
  for (const stale of ['/pair/state', 'isStatePoll', 'confirmWaitPage', 'autoApprovePairing', 'pairConfirmTtlMs', 'pairingMaxAttempts', '重新扫码', '审批/配对产生时']) {
    assert.equal(production.includes(stale), false, `stale token remains: ${stale}`)
  }
  assert.doesNotMatch(read('../client.js'), /\(或扫描\)|\(or scan\)/)
  pass('C7 no half-removed scan/confirm-poll leftovers in production code')
}

// 附加：cordis.patch.yml 不再带旧确认/自动同意开关，新增 SakuraFrp 配置键。
{
  const patch = read('../cordis.patch.yml')
  assert.doesNotMatch(patch, /autoApprovePairing/)
  assert.doesNotMatch(patch, /pairConfirmTtlMs/)
  assert.match(patch, /sakuraToken/)
  assert.match(patch, /sakuraTunnelId/)
  assert.match(patch, /sakuraBin/)
  assert.match(patch, /sakuraDomain/)
  assert.match(patch, /tunnelMode: 'quick'/)
  pass('patch config: old auto-approve removed, SakuraFrp keys added, quick still default')
}

// 附加：窄屏提问卡片改为全屏页 + 中间滚动 + 返回按钮（复用宿主关闭动作）。
{
  const client = read('../client.js')
  assert.match(client, /function installQuestionFullscreen/)
  assert.match(client, /qcardBack:/)
  assert.match(client, /\[data-question-key\] > section > \[data-question-scroll\]/)
  assert.match(client, /\.dmb-question-back\{/)
  assert.match(client, /data-dmb-question/)
  assert.match(client, /data-dmb-question-minimized/)
  assert.match(client, /cardMinimized/)
  assert.match(client, /installQuestionFullscreen\(\)/)
  pass('C9 narrow question card full-screen, scrollable body, back button')
}

// 附加：有可见文字的按钮不能被当成纯图标压成正方形（设置行选择器文字竖排回归）。
{
  const client = read('../client.js')
  assert.match(client, /const hasVisibleText = \(button\) =>/)
  assert.match(client, /button\.innerText/)
  assert.match(client, /rect\.width > 48 \|\| isSplitSegment\(button\) \|\| hasVisibleText\(button\)/)
  assert.match(client, /isSplitSegment\(button\) \|\| hasVisibleText\(button\)\) continue/)
  pass('C10 visible-text buttons excluded from square icon marking')
}

// 附加：phone_control 审批卡不展示「始终允许」（点了必然 409 且会挂起），
// 后端标记 noAlways，前端据此隐藏按钮/记住文案，并把强构造的 always 降级为 once。
{
  assert.match(read('../lib/approval-bridge.js'), /noAlways: phoneControl === true/)
  const client = read('../client.js')
  assert.match(client, /request\.noAlways\s*\?\s*null/)
  assert.match(client, /request\.pattern && !request\.noAlways/)
  assert.match(client, /if \(decision === 'always' && request\.noAlways\)/)
  pass('C11 phone_control approval hides 始终允许 and degrades forced always to once')
}

// 附加 C12：phone_control / run_plan 注册为真实 agent 工具，execute 委托 invoke 内的强制审批门，
// 并配 systemPrompt 引导；降级模式保持（拿不到注册表时不阻塞 fiber）。
{
  const index = read('../index.js')
  assert.match(index, /function registerPhoneControlAgentTool/)
  assert.match(index, /register\.call\(tools, controlDefinition\)/)
  assert.match(index, /register\.call\(tools, planDefinition\)/)
  assert.match(index, /name: 'phone_control'/)
  assert.match(index, /name: 'run_plan'/)
  // 会话级：sessionId 只能由宿主 exec.agent 提供，模型不能自填。
  assert.match(index, /execute: async \(args, exec\) => phoneControlTool\.invoke\(args, \{ sessionId: exec\?\.agent\?\.id/)
  assert.match(index, /name: 'dsh-mobile-bridge-phone-control'/)
  assert.match(index, /registerPhoneControlAgentTool\(ctx, phoneControlTool, log\)/)
  // 不得引入绕过审批的路径：所有执行都经过 invoke，不允许直接 controlPlane.execute。
  assert.match(index, /action: 'run_plan',\s*\n\s*payload: \{ plan: args\.plan \}/)
  // 模型可见的参数表里不能再出现 sessionId（否则会变成跨会话越权入口）。
  assert.doesNotMatch(index, /sessionId: \{ type: 'string' \}/)
  pass('C12 phone_control + run_plan registered as agent tools with approval-bound execute')
}

// 附加 C13：手机模式图标注册到 conversation.input.left slot（与 Windows-MCP 同栏），
// 点击切换「本次操作在手机上执行」并弹 toast；不再往 composer 硬塞 DOM / 插入引导提示词。
{
  const client = read('../client.js')
  assert.match(client, /function PhoneModeToggle/)
  assert.match(client, /\['conversation\.input\.left',\s*\{[^\]]*id: 'dsh-mobile-bridge-phone-mode'/)
  assert.match(client, /\}, PhoneModeToggle\]/)
  assert.match(client, /className: 'dmb-phone-mode'/)
  assert.match(client, /fetch\(BASE \+ '\/phone-control\/mode\?sessionId='/)
  assert.match(client, /body: JSON\.stringify\(\{ sessionId, enabled: next \}\)/)
  assert.match(client, /className = 'dmb-phone-toast'/)
  assert.match(client, /\.dmb-phone-mode\{/)
  assert.match(client, /phoneModeBtn: ZH \? 'AI控制手机'/)
  assert.match(client, /phoneModeOnToast/)
  // C13 强化：Windows-MCP 同款黑白简洁风格（无边框 pill + 左侧红/绿状态圆点 + 16×16 线性 SVG），
  // 不再是 emoji + 蓝紫填充方块。
  assert.match(client, /function phoneIcon\(\)/)
  assert.match(client, /className: 'dmb-phone-icon'/)
  assert.match(client, /className: 'dmb-phone-dot'/)
  assert.match(client, /dmb-phone-mode\[data-on="1"\] \.dmb-phone-dot/)
  assert.match(client, /state-error-primary,#e5484d/)  // 红=未启用
  assert.match(client, /state-success-primary,#30a46c/) // 绿=手机模式
  assert.doesNotMatch(client, /\\u\{1F4F1\}/)          // 已移除 emoji 手机
  assert.doesNotMatch(client, /border:1px solid #cfd6e6/) // 已移除蓝紫旧边框
  // 不得回退到 DOM MutationObserver 硬塞按钮或插入提示词的旧实现。
  assert.doesNotMatch(client, /installPhoneModeToggle/)
  assert.doesNotMatch(client, /execCommand\('insertText', false, T\.phoneHintText\)/)
  assert.doesNotMatch(client, /phoneHintBtn/)
  pass('C13 phone-mode icon registered to conversation.input.left slot, toggles mode with toast, no DOM injection / prompt insertion')
}

// 附加 C14：审批卡倒计时超时默认按「仅本次」自动放行（可配置开关退回 fail-closed）。
{
  const approval = read('../lib/approval-bridge.js')
  assert.match(approval, /config\.approvalTimeoutAutoAllow !== false/)
  assert.match(approval, /settle\(entry, 'allowed-once'\)/)
  assert.match(approval, /auto-allow on card timeout/)
  const index = read('../index.js')
  assert.match(index, /approvalTimeoutAutoAllow: true/)
  pass('C14 approval card timeout auto-allows once, with opt-out flag')
}

// 附加 C20：审批卡对每个工具给出双语（T 表 zh/en）说明/风险/选项，并在倒计时「前面」
// 标明超时后自动放行或自动拒绝（C1 timeoutOutcome）。
{
  const client = read('../client.js')
  assert.match(client, /const TOOL_INFO = \{/)
  assert.match(client, /toolPwshDesc: ZH \? '在电脑上执行 PowerShell 命令'/)
  assert.match(client, /toolPhoneControlDesc: ZH \? '在手机上执行操作/)
  assert.match(client, /function toolInfo\(name\)/)
  assert.match(client, /function toolOptions\(noAlways\)/)
  assert.match(client, /className: 'dmb-toolinfo'/)
  assert.match(client, /'用途：'/)
  assert.match(client, /'风险：'/)
  assert.match(client, /'选项：'/)
  assert.match(client, /\.dmb-toolinfo\{/)
  // 超时文案必须在秒数「前面」，且明确说明「自动通过（仅本次）」。
  assert.match(client, /timeoutAutoAllow: ZH \? '倒计时结束将自动通过（仅本次）：'/)
  // A-8：秒数拆成独立 TimerText 渲染单元，只更新文本节点；prefix 即超时文案。
  // 收紧断言：必须按 timeoutOutcome==='reject' 选择 timeoutAutoReject，否则高危/拒绝类
  // 倒计时会把「将自动放行」错说成「将自动拒绝」的反面（文案与后端判定必须同源）。
  assert.match(client, /prefix \+ seconds \+ T\.seconds/)
  assert.match(
    client,
    /prefix:\s*request\.timeoutOutcome === 'reject' \? T\.timeoutAutoReject : T\.timeoutAutoAllow/,
  )
  pass('C20 approval card shows per-tool description/risk/options + pre-countdown auto-allow notice')
}

// 附加 C15：Android APP 只保留扫码一种配对方式 —— 无手动配对页/按钮/输入，
// 深链解析出的 base/code 存内存，performPairing 只走一次性 code。
{
  const kt = read('../android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt')
  const xml = read('../android/app/src/main/res/layout/activity_main.xml')
  const strings = read('../android/app/src/main/res/values/strings.xml')
  assert.doesNotMatch(kt, /showSetupGuide|onPairingClicked|performPairing\(useLinkCode|pairingUrlInput|pairingLinkCodeInput|pairingPasswordInput|pairingNameInput|setupOverlay/)
  assert.match(kt, /scannedBase/)
  assert.match(kt, /scannedCode/)
  assert.match(kt, /performPairing\(\)/)
  assert.doesNotMatch(xml, /pairingEntryButton|emptyManualButton|setupOverlay|pairingConnectButton|setupCompleteButton|pairingUrlInput/)
  assert.doesNotMatch(strings, /name="pairing_modal_manual"|name="empty_state_manual"/)
  pass('C15 Android pairing is scan-only: no manual UI, scanned base/code held in memory')
}

// 附加 C16：AppMemory 自主学习三工具注册为 agent 工具（app_memory/phone_learn），
// C2/C3 硬拦截内置于编排器，工具不直接驱动手机（不调 controlPlane.execute），配方只存本机。
{
  const index = read('../index.js')
  assert.match(index, /function registerAppMemoryTool/)
  assert.match(index, /function registerLearnTool/)
  assert.match(index, /name: 'app_memory'/)
  assert.match(index, /name: 'phone_learn'/)
  assert.match(index, /registerAppMemoryTool\(ctx, appMemory, log\)/)
  assert.match(index, /registerLearnTool\(ctx, appMemory, phoneProfile, log\)/)
  const orch = read('../lib/learning-orchestrator.js')
  assert.match(orch, /c3-forbidden/)
  assert.match(orch, /c2-page-blocked/)
  assert.match(orch, /phase: 'learning'/)
  assert.match(orch, /phase: 'executing'/)
  pass('C16 AppMemory learning tools registered; orchestrator enforces C2/C3 + graded approval, no direct phone execution')
}

// 附加 C17：视觉兜底 vision_locate 注册为 agent 工具 —— C2 敏感页禁止上传，
// 只经 vision-service 识图换算坐标，绝不直接驱动手机（不调 invoke/execute）。
{
  const index = read('../index.js')
  assert.match(index, /function registerVisionLocateTool/)
  assert.match(index, /name: 'vision_locate'/)
  assert.match(index, /registerVisionLocateTool\(ctx, log, screenshotStore\)/)
  assert.match(index, /screenshotRef/)
  assert.match(index, /screenshotStore\.load\(a\.screenshotRef\.trim\(\)\)/)
  assert.match(index, /checkPageAllowed\(\{ packageName: a\?\.packageName, pageText: a\?\.pageText \}\)/)
  assert.match(index, /c2-page-blocked/)
  assert.match(index, /vision\.locateInScreenshot/)
  assert.doesNotMatch(index, /name: 'vision_locate'[\s\S]{0,900}controlPlane\.execute/)
  const svc = read('../lib/vision-service.js')
  assert.match(svc, /createVisionService/)
  assert.match(svc, /parseVisionBBox/)
  assert.match(svc, /locateInScreenshot/)
  pass('C17 vision_locate registered as agent tool; C2 upload guard + screenshotRef reuse + vision-service grounding, no direct phone execution')
}

// C17b：工具表面迭代 —— 原子工具 + phone_flow + app_memory 门控。
{
  const index = read('../index.js')
  const atomic = read('../lib/atomic-phone-tools.js')
  const flow = read('../lib/flow-runner.js')
  assert.match(index, /ATOMIC_PHONE_TOOL_NAMES/)
  assert.match(index, /registerAtomicPhoneTools\(ctx, phoneControlTool, log\)/)
  assert.match(index, /registerPhoneFlowTool\(ctx, flowRunner, log\)/)
  assert.match(index, /'app_memory'/)
  assert.match(index, /PHONE_MODE_TOOL_SET/)
  assert.match(atomic, /export const ATOMIC_PHONE_TOOL_SPECS/)
  assert.doesNotMatch(atomic, /name: 'phone_make_call'|name: 'phone_send_sms'/)
  assert.match(flow, /FLOW_BLOCKED_CAPS/)
  assert.match(flow, /requestDeviceApproval/)
  assert.match(flow, /controlPlane\.execute/)
  pass('C17b atomic phone tools + phone_flow registered; app_memory gated; C3 caps hard-blocked before approval')
}

// C37：Skill 确定性重放 —— Description 供模型判断，plan 直接下发 APP Agent，不经模型。
{
  const index = read('../index.js')
  const routes = read('../lib/routes.js')
  const store = read('../lib/skill-store.js')
  const runner = read('../lib/skill-runner.js')
  const migration = read('../lib/skill-migration.js')
  const tool = read('../lib/register-skill-tool.js')
  assert.match(index, /createSkillStore/)
  assert.match(index, /createSkillRunner/)
  assert.match(index, /registerSkillTool\(ctx/)
  assert.match(index, /'skill_run'/)
  assert.match(routes, /route === '\/skills\/run'/)
  assert.match(routes, /const runner = deps\.skillRunner/)
  assert.match(routes, /runner\.run\(/)
  assert.match(store, /status === 'verified'/)
  assert.match(store, /skillMatchesContext/)
  assert.match(store, /SKILL_BLOCKED_CAPS/)
  assert.match(runner, /modelRouted: false/)
  assert.doesNotMatch(runner, /callModel|ctx\.llm|agent\.run|@deepseek/)
  assert.match(migration, /TEXT_KEYS/)
  assert.match(migration, /const name = `\$\{prefix\}_\$\{startIndex \+ variables\.length \+ 1\}`/)
  assert.match(tool, /action === 'list'/)
  assert.match(tool, /action === 'run'/)
  pass('C37 skill store + deterministic replay wired; Description is discovery-only, plan bypasses model')
}

// 附加 C18：录制式示范（D4）——手机端采集无障碍事件转 step，record_start/record_stop 指令，
// C2 敏感页/包名不采集；只记录用户真实操作，不执行动作。
{
  const kt = read('../android/app/src/main/java/com/dsh/mobilebridge/DemonstrationRecorder.kt')
  const svc = read('../android/app/src/main/java/com/dsh/mobilebridge/AccessibilityServiceImpl.kt')
  const exec = read('../android/app/src/main/java/com/dsh/mobilebridge/InstructionExecutor.kt')
  const pc = read('../lib/phone-control.js')
  assert.match(kt, /object DemonstrationRecorder/)
  assert.match(kt, /BLOCKED_PACKAGE_PARTS/)
  assert.match(kt, /BLOCKED_TEXT_KEYWORDS/)
  assert.match(kt, /TYPE_VIEW_CLICKED -> clickStep/)
  assert.match(kt, /TYPE_TEXT_CHANGED -> textStep/)
  assert.match(svc, /override fun onAccessibilityEvent/)
  assert.match(svc, /DemonstrationRecorder\.onEvent/)
  assert.match(exec, /"record_start" ->/)
  assert.match(exec, /"record_stop" ->/)
  assert.match(pc, /'record_start'/)
  assert.match(pc, /'record_stop'/)
  pass('C18 demonstration recorder: accessibility events → steps, C2 guard, record_start/stop wired')
}

// 附加 C19（issue session-284a16b2）：手机模式提示段落必须与 agent 工具注册解耦，
// 且开启时用明确约束文字（不是软措辞 "Prefer"），确保提示一定进入 system prompt。
//
// 语义已按用户 2026-12-01 的设计修正改为**追加式**：开启后手机工具与电脑端工具
// 并存，不再宣称「只留手机工具」。排他式断言必须消失，否则测试会把已废弃的设计
// 钉回去。
{
  const index = read('../index.js')
  assert.match(index, /function registerPhoneModePrompt\(ctx\)/)
  assert.match(index, /const disposePhoneModePrompt = registerPhoneModePrompt\(ctx\)/)
  assert.match(index, /name: 'dsh-mobile-bridge-phone-control'/)
  // 回归：SystemPrompt.section() 要求有限 order，漏写会被 catch 吞掉导致整段消失。
  assert.match(index, /order: PHONE_MODE_SECTION_ORDER/)
  assert.match(index, /const PHONE_MODE_SECTION_ORDER = 100/)
  // 追加式：明确声明手机工具是「额外可用」，电脑端工具「照常可用」。
  assert.match(index, /ADDITIVE, SESSION-SCOPED ONLY/)
  assert.match(index, /additionally available/)
  assert.match(index, /remain fully usable/)
  // 用户拍板「不继承」：不能再宣称覆盖子代理/派生会话。
  assert.doesNotMatch(index, /CARRIED THROUGH THE WHOLE CHAIN/)
  assert.match(index, /SESSION-SCOPED ONLY/)
  // 排他式措辞必须彻底消失（开启后禁用电脑端工具是已废弃设计）。
  assert.doesNotMatch(index, /HARD RULE FOR THIS SESSION/)
  assert.doesNotMatch(index, /do NOT use any computer-side tool/)
  assert.doesNotMatch(index, /ONLY these phone-control tools exist right now/)
  // 旧的软措辞必须消失，避免模型把它当成"可选建议"。
  assert.doesNotMatch(index, /Prefer phone_control \/ run_plan for the user/)
  // section 注册不得留在工具注册函数内部（用函数体区间断言）。
  const toolFnStart = index.indexOf('function registerPhoneControlAgentTool')
  const toolFnEnd = index.indexOf('function registerAppMemoryTool')
  const toolFn = index.slice(toolFnStart, toolFnEnd)
  assert.doesNotMatch(toolFn, /systemPrompt\.section/)
  pass('C19 phone-mode prompt decoupled from tool registration + additive wording')
}

// 附加 C20：手机模式必须真正切换工具列表，不能只改提示词。
// 仿 Windows MCP 的 per-agent restrict + 全局 dispatch guard：
// 开=不限制任何工具（手机+电脑并存），关=只藏手机工具。
{
  const index = read('../index.js')
  const routes = read('../lib/routes.js')
  assert.match(index, /export function registerPhoneToolGate\(ctx, log\)/)
  assert.match(index, /export const PHONE_MODE_TOOL_NAMES/)
  assert.match(index, /scoped\.restrict\(\{ deny \}\)|scoped\.restrict\(\{ deny: fallback \}\)/)
  assert.match(index, /scoped\.tools\.guard\(/)
  assert.match(index, /case 'agent\/pre-step'|agent\/pre-step/)
  assert.match(index, /phoneToolGate = gate/)
  assert.match(index, /export function setPhoneMode\(sessionId, enabled\)/)
  assert.match(index, /export function isPhoneModeOn\(sessionId\)/)
  assert.match(routes, /deps\.setPhoneMode\(sessionId, body\?\.enabled === true\)/)
  pass('C20 phone mode switches per-agent tool visibility and dispatch guard')
}

// 附加 C21：学习入口方案 A —— PC 设置面板「应用自动学习」卡片，走只读 loopback 路由。
{
  const client = read('../client.js')
  assert.match(client, /function AppLearningCard\(\)/)
  assert.match(client, /T\.groupLearn/)
  assert.match(client, /h\(AppLearningCard, null\)/)
  assert.match(client, /\/app-memory\.json/)
  assert.match(client, /\/app-memory\/export/)
  assert.match(client, /\/app-memory\/remove/)
  assert.match(client, /learnRecipes:/)
  assert.match(client, /learnSafety:/)
  pass('C21 app-learning entry card in settings panel via read-only loopback routes')
}

// 附加 C22：双通道 —— PC /channels.json + /channel/switch（白名单），手机切换帧 + 容灾。
{
  const routes = read('../lib/routes.js')
  const cp = read('../lib/control-plane.js')
  const kt = read('../android/app/src/main/java/com/dsh/mobilebridge/control/FrameCodec.kt')
  const wm = read('../android/app/src/main/java/com/dsh/mobilebridge/control/WebSocketManager.kt')
  const ma = read('../android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt')
  const controller = read('../android/app/src/main/java/com/dsh/mobilebridge/ConnectionController.kt')
  assert.match(routes, /route === '\/channels\.json'/)
  assert.match(routes, /route === '\/channel\/switch'/)
  assert.match(routes, /isAllowedChannel\(/)
  assert.match(cp, /const switchChannel = \(base, label/)
  assert.match(cp, /type: 'switch_channel'/)
  assert.match(kt, /"switch_channel" -> \{\s*ParsedFrame\.SwitchChannel/)
  assert.match(wm, /FAILOVER_AFTER_FAILURES/)
  assert.match(wm, /onFailover/)
  assert.match(ma, /switchToChannel\(/)
  assert.match(ma, /failoverToNextChannel\(/)
  assert.match(controller, /fun refreshChannelsNow\(\)/)
  pass('C22 dual-channel: PC whitelist routes + phone switch frame + auto-failover')
}

// 附加 C23：连接手机卡片只显示一个二维码；密码折叠兜底；面板按用户任务顺序分组。
{
  const client = read('../client.js')
  assert.match(client, /pairCardTitle: ZH \? '配对二维码'/)
  assert.match(client, /pairRefreshQr: ZH \? '刷新二维码'/)
  assert.match(client, /pairFallback: ZH \? '扫码失败？用绑定密码（备用方式）'/)
  assert.match(client, /valid for 5 minutes/)
  assert.doesNotMatch(client, /60 秒内有效|valid 60s/)
  assert.match(client, /h\(\s*'details',\s*\{ className: 'dmb-pair-fallback' \}/)
  assert.match(client, /\.dmb-qr\{[^}]*max-width:180px/)
  // 自定义密码输入框已删除。
  assert.doesNotMatch(client, /placeholder: T\.bindCustomPh/)
  assert.doesNotMatch(client, /onClick: \(\) => regenerate\(custom\)/)
  assert.doesNotMatch(client, /setCustom\(/)
  // 只保留一个二维码 img（quick-link），pairing.json 的地址二维码不再渲染。
  assert.doesNotMatch(client, /src: st\?\.qrDataUrl/)
  // 分组顺序：连接状态 → 连接手机 → 手机与权限 → 网络接入 → 应用自动学习。
  const markers = [
    'group(T.groupConnect',
    'group(T.groupAccess',
    'group(T.groupNetwork',
    'group(T.groupLearn',
  ].map((token) => client.indexOf(token))
  assert.ok(markers.every((index) => index > 0), 'all settings groups must be mounted')
  assert.deepEqual(markers, [...markers].sort((a, b) => a - b), 'settings groups must follow task order')
  assert.match(client, /group\(T\.groupConnect, true/)
  assert.match(client, /group\(T\.groupAccess, false/)
  assert.match(client, /group\(T\.groupNetwork, false/)
  pass('C23 single QR + collapsed password fallback + task-ordered settings groups')
}

// C24 + C-4：手机模式开启时审批倒计时 15 秒（C-4 从 5 秒上调；高危已按 C-1 超时自动拒绝）。
{
  const index = read('../index.js')
  const bridge = read('../lib/approval-bridge.js')
  assert.match(index, /PHONE_MODE_APPROVAL_TIMEOUT_MS\s*=\s*15_000/)
  assert.match(index, /timeoutMsOf: \(\{ baseTimeoutMs, sessionId \}\) => \(isPhoneModeOn\(sessionId\) \? PHONE_MODE_APPROVAL_TIMEOUT_MS : baseTimeoutMs\)/)
  assert.match(index, /timeoutMsOf:/)
  assert.match(bridge, /timeoutMsOf/)
  assert.match(bridge, /Number\.isFinite\(dynamic\) && dynamic > 0/)
  pass('C24 phone-mode 15s approval countdown via dynamic timeout override (C-4)')
}

// C25：视觉链路去 magpie 依赖——callModel 走 ctx.llm + ctx.attachments + 当前会话视觉模型，
// 不支持视觉明确报错 model-not-vision，不硬编码任何外部网关地址。
{
  const index = read('../index.js')
  const svc = read('../lib/vision-service.js')
  const bridge = read('../lib/dsh-vision-bridge.js')
  // 宿主模型桥接（独立模块）：注入 DSH 服务 + 视觉能力检测 + 明确报错
  assert.match(index, /createDshVisionBridge\(ctx\)/)
  assert.match(index, /createVisionService\(\{ log, callModel \}\)/)
  assert.match(bridge, /ctx\.inject/)
  assert.match(bridge, /inputModalities/)
  assert.match(bridge, /model-not-vision/)
  assert.match(bridge, /admitPromptContent\(content\)/)
  assert.match(bridge, /llm\.stream/)
  assert.match(bridge, /agentDefaultModel/)
  // vision-service 纯回调化：无 fetch / baseUrl / chat/completions / 外部模型名
  assert.match(svc, /opts\.callModel/)
  assert.doesNotMatch(svc, /chat\/completions/)
  assert.doesNotMatch(svc, /127\.0\.0\.1:3425/)
  assert.doesNotMatch(svc, /uuapi\/gpt/)
  assert.doesNotMatch(svc, /fetchImpl/)
  // client 文案不留 magpie / 识图服务说法
  const client = read('../client.js')
  assert.doesNotMatch(client, /magpie/)
  assert.doesNotMatch(client, /发送给识图服务/)
  pass('C25 vision chain uses DSH referenced model via ctx.llm+attachments; no magpie/external gateway')
}

// C26：show_notification 手机端提醒——PC schema/工具 + Android 通知通道 + 权限 + 静态测试全链路守卫。
{
  const pc = read('../lib/phone-control.js')
  const index = read('../index.js')
  const executor = read('../android/app/src/main/java/com/dsh/mobilebridge/InstructionExecutor.kt')
  const helper = read('../android/app/src/main/java/com/dsh/mobilebridge/NotificationHelper.kt')
  const manifest = read('../android/app/src/main/AndroidManifest.xml')
  assert.match(pc, /'show_notification'/)
  assert.match(pc, /notificationId/)
  assert.match(index, /show_notification/)
  assert.match(index, /payload\.title/)
  assert.match(executor, /"show_notification" -> executeShowNotification/)
  assert.match(helper, /CHANNEL_ID = "dmb_alert"/)
  assert.match(helper, /IMPORTANCE_HIGH/)
  assert.match(helper, /fun parse\(/)
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/)
  pass('C26 show_notification wired from PC schema through approval gate to Android notification channel')
}

// C27：PC 宿主事件直推手机通知（会话完成 / 需要澄清 / 工具审批）——
// 事件桥 + 控制通道 notify 帧 + App 端解码/去重/通知槽 + MainActivity 接线，全链路静态守卫。
{
  const index = read('../index.js')
  const notifier = read('../lib/phone-notify.js')
  const cp = read('../lib/control-plane.js')
  const bridge = read('../lib/approval-bridge.js')
  const kt = read('../android/app/src/main/java/com/dsh/mobilebridge/control/FrameCodec.kt')
  const wm = read('../android/app/src/main/java/com/dsh/mobilebridge/control/WebSocketManager.kt')
  const notify = read('../android/app/src/main/java/com/dsh/mobilebridge/PhoneNotify.kt')
  const helper = read('../android/app/src/main/java/com/dsh/mobilebridge/NotificationHelper.kt')
  const executor = read('../android/app/src/main/java/com/dsh/mobilebridge/InstructionExecutor.kt')
  const ma = read('../android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt')
  const controller = read('../android/app/src/main/java/com/dsh/mobilebridge/ConnectionController.kt')
  const routes = read('../lib/routes.js')
  const edgeSrc = read('../lib/edge.js')
  // PC：事件订阅 + 控制通道下发
  assert.match(index, /createPhoneNotifier\(/)
  assert.match(index, /ctx\.on\('session\/event', phoneNotifier\.handle/)
  assert.match(index, /send: \(payload\) => controlPlane\.notifyPhone\(payload\)/)
  assert.match(notifier, /'ask_user_question'/)
  assert.match(notifier, /'turn\/end'/)
  assert.match(notifier, /notifyApproval/)
  assert.match(cp, /const notifyPhone = \(payload/)
  assert.match(cp, /type: 'notify'/)
  // seq 必须以时间戳种子：固定 1 会让热重载后的新进程 seq 被手机端 seenNotifySeq 去重吞光
  assert.match(cp, /let notifySeq = Math\.max\(1, Date\.now\(\)\)/)
  assert.doesNotMatch(cp, /let notifySeq = 1\b/)
  // 撤卡链：PC 静默撤回审批 → cancel 帧 → 手机同槽取消
  assert.match(cp, /const cancelPhoneNotification = \(payload/)
  assert.match(cp, /cancel: true/)
  assert.match(cp, /cancelPhoneNotification,/)
  assert.match(bridge, /cancelPhoneNotification\(\{/)
  assert.match(bridge, /kind: 'approval',/)
  // 撤卡帧的 notificationId 必须与 notifyApproval 的 show 帧同源（手机端 notificationId
  // 优先于 2500 分槽，两端推导不一致撤卡永远落空——真机验收 P1 缺口）
  assert.match(notifier, /export const sessionNotificationId/)
  assert.match(bridge, /import \{ sessionNotificationId \} from '\.\/phone-notify\.js'/)
  assert.match(bridge, /notificationId: sessionNotificationId\(sid \?\? id\)/)
  assert.match(kt, /json\.optBoolean\("cancel", false\)/)
  assert.match(wm, /val cancel: Boolean = false/)
  assert.match(notify, /fun cancel\(\s*context: Context/)
  assert.match(controller, /if \(frame\.cancel\)/)
  assert.match(edgeSrc, /PROBE_PATH/)
  // 审批卡出现即推手机
  assert.match(index, /notifyPhone: \(payload\) => phoneNotifier\.notifyApproval\(payload\)/)
  assert.match(bridge, /notifyPhone\(\{\s*id,\s*toolName: name/)
  // 自动化审批卡必须把触发来源、风险与原因带给手机通知。
  assert.match(bridge, /ruleId: typeof ruleId === 'string'/)
  assert.match(bridge, /risk,/)
  // App：notify 帧解码 + 去重 + 发通知（会话完成/澄清/审批）
  assert.match(kt, /"notify" -> \{\s*ParsedFrame\.Notify/)
  assert.match(wm, /is FrameCodec\.ParsedFrame\.Notify -> \{\s*dispatchNotify\(parsed\)/)
  assert.match(wm, /seenNotifySeq/)
  assert.match(controller, /onNotify = \{ frame ->/)
  assert.match(controller, /PhoneNotify\.show\(/)
  assert.match(notify, /CHANNEL_ID = "dmb_alert"/)
  assert.match(notify, /KIND_APPROVAL/)
  assert.match(notify, /KIND_CLARIFY/)
  // 点通知跳会话：两条通知路径都要把 sessionId 写进 PendingIntent，MainActivity 读取后复用 jumpToSession()。
  assert.match(notify, /EXTRA_SESSION_ID =/)
  assert.match(notify, /PendingIntent\.getActivity\(/)
  assert.match(notify, /putExtra\(EXTRA_SESSION_ID, it\)/)
  assert.match(notify, /NotificationHelper\.show\(context, parsed\.spec, open, tagOf\(kind, sessionId\)\)/)
  // P1：system 段通知（含 2101 超时结算）按 sessionId 加 tag —— (tag,id) 共同决定系统去重槽位，
  // 双会话同时结算不再互相覆盖；session/clarify/approval 段维持既有槽位语义（tag=null）。
  assert.match(notify, /fun tagOf\(kind: String, sessionId: String\?\): String\? =\s*if \(kind == KIND_SYSTEM\) normalizeSessionId\(sessionId\) else null/)
  assert.match(helper, /contentIntent: PendingIntent\? = null, tag: String\? = null/)
  assert.match(helper, /manager\.notify\(tag, spec\.id, notification\)/)
  // P1：超时结算通知必须带会话维度（双会话并发结算靠 sessionId→tag 区分），
  // 且 PC 端注入 notifyTimeoutSettled 时透传 sessionId。
  assert.match(bridge, /notifyTimeoutSettled\(\{[\s\S]*?sessionId: entry\.sessionId,[\s\S]*?notificationId: 2101,/)
  assert.match(index, /notifyTimeoutSettled: \(\{ toolName, sessionId, outcome, notificationId \}/)
  // 结算账本：settle 记账 → decide 在 TTL 内返回 already-settled，过期回落 unknown-request
  assert.match(bridge, /export const SETTLED_LEDGER_TTL_MS = 5 \* 60 \* 1000/)
  assert.match(bridge, /export const SETTLED_LEDGER_MAX = 256/)
  assert.match(bridge, /settledLedger\.set\(entry\.id, \{ outcome, at: now\(\) \}\)/)
  assert.match(bridge, /return \{ ok: false, error: 'already-settled', friendly: DECIDE_ERRORS\['already-settled'\] \}/)
  // 验收探针：桥级 startDeviceFlow 单一实现 + probeRequest/probePurge/decideProbe（只碰探针自建审批）
  assert.match(bridge, /const startDeviceFlow = \(flowContext, resolve\) => \{/)
  assert.match(bridge, /const probeRequest = \(input = \{\}\) => \{/)
  assert.match(bridge, /const probePurge = \(requestId\) => \{/)
  assert.match(bridge, /const decideProbe = \(input = \{\}\) => \{/)
  assert.match(bridge, /probeIds\.set\(entry\.id, now\(\)\)/)
  assert.match(bridge, /requestDeviceApproval,\s*probeRequest,\s*probePurge,\s*decideProbe,\s*isProbe: \(/)
  assert.match(routes, /route === '\/approval-probe' && method === 'POST'/)
  // edge 侧：探针路径在 socket peer 为 loopback 时豁免配对 cookie（其余路径不豁免）
  assert.match(edgeSrc, /const PROBE_PATH = '\/plugins\/dsh-mobile-bridge\/approval-probe'/)
  assert.match(edgeSrc, /pathname === PROBE_PATH && LOOPBACK_SOCKET\.test\(/)
  // 探针路由：本机判定放宽一档（允许经 edge 的本机来源）但排除公共通道痕迹头，
  // 且 settle 走 decideProbe、purge 前置 isProbe——绝不触碰真实待审批。
  assert.match(routes, /const requireLocalProbe = \(req\) => \{/)
  assert.match(routes, /req\.headers\['cf-connecting-ip'\] !== undefined/)
  assert.match(routes, /req\.headers\['x-real-ip'\] !== undefined/)
  assert.match(routes, /if \(!requireLocalProbe\(req\)\) \{\s*json\(res, 403, \{ ok: false, error: 'local-only' \}\)/)
  assert.match(routes, /mode === 'settle'[\s\S]{0,200}?bridge\.decideProbe\(\{ requestId: body\?\.requestId/)
  assert.match(routes, /mode === 'purge'[\s\S]{0,200}?if \(!bridge\.isProbe\(body\?\.requestId\)\) \{/)
  assert.match(helper, /setContentIntent\(contentIntent\)/)
  assert.match(executor, /executeShowNotification\(frame\.payload, frame\.sessionId\)/)
  assert.match(executor, /PhoneNotify\.contentIntent\(ctx, spec\.id, sessionId\)/)
  assert.match(ma, /getStringExtra\(PhoneNotify\.EXTRA_SESSION_ID\)/)
  assert.match(ma, /jumpToSession\(jumpSessionId\)/)
  pass('C27 host events (turn end / clarify / approval) push phone notifications end-to-end, and taps jump to the matching session')
}

// C28：手机首屏欢迎卡 —— 文案换成 DSH Mobile Agent 自己的说法，并压掉桌面插件的
// 「欢迎使用 DSH 桌面控制插件」弹窗（它的 WindowsMcpSetupPrompt 挂载即 force:true，
// 只写 localStorage 键压不住，必须拦 CustomEvent）。
{
  const client = read('../client.js')
  // 文案：讲手机面，不再讲电脑操作
  assert.match(client, /welcomeEyebrow: 'DSH-MOBILE-AGENT'/)
  assert.match(client, /welcomeTitle: ZH \? '欢迎使用 DSH Mobile Agent'/)
  assert.match(client, /welcomeLead: ZH/)
  assert.match(client, /AI 控制手机/)
  assert.match(client, /welcomeStar: ZH \? '点个 Star'/)
  assert.match(client, /welcomeClose: ZH \? '知道了'/)
  // 入口名必须是宿主实际的设置分区名，不能写成 README 里的旧说法
  assert.match(client, /设置 → Mobile Agent →「连接手机」/)
  assert.match(client, /设置 → Mobile Agent →「网络接入」/)
  assert.doesNotMatch(client, /welcome[A-Za-z]*: ZH \? '[^']*手机分身/)
  // PC 端也弹（同一份 DSH），手机端按手机视角；两边都只弹一次
  assert.match(client, /function isPhoneSurface\(\)/)
  assert.match(client, /const WELCOME_SEEN_KEY = 'dsh-mobile-bridge:welcome'/)
  assert.match(client, /function WelcomeOverlay\(\)/)
  // 展示节奏改由服务端 lib/star-cadence.js 决定：首次 → 第 3 天补一次 → 永久停。
  assert.match(client, /fetch\(BASE \+ '\/star-card'/)
  assert.match(client, /body: JSON\.stringify\(\{ event: 'shown' \}\)/)
  assert.match(client, /body: JSON\.stringify\(\{ event \}\)/)
  assert.match(client, /report\('starred'\)/)
  assert.match(client, /report\('dismissed'\)/)
  assert.match(client, /if \(live && welcomeSeen\(\) === false\) setOpen\(true\)/)
  assert.match(client, /phone: isPhoneSurface\(\)/)
  // 压制桌面插件那张卡：清标记 + 捕获阶段拦事件；PC 与手机都压，避免两个欢迎弹窗
  assert.match(client, /const WINDOWS_MCP_WELCOME_EVENT = 'dsh-windows-mcp:welcome'/)
  assert.match(client, /function suppressDesktopWelcome\(\)/)
  assert.match(client, /function installWelcomeSuppressor\(\)/)
  assert.match(client, /stopImmediatePropagation\(\)/)
  assert.doesNotMatch(client, /if \(isPhoneSurface\(\)\) \{\s*\n\s*suppressDesktopWelcome\(\)/)
  assert.match(client, /^\s*suppressDesktopWelcome\(\)$/m)
  // 挂载到 shell.overlay，order 排在审批卡之后
  assert.match(client, /id: 'dsh-mobile-bridge-welcome', order: 950/)
  assert.match(client, /\}, WelcomeOverlay\]/)
  // 样式：磨砂遮罩 + 玻璃卡，z-index 高于审批卡的 2147483000
  assert.match(client, /\.dmb-welcome-scrim\{position:fixed;inset:0;z-index:2147483003/)
  assert.match(client, /\.dmb-welcome-list li\{/)
  assert.match(client, /min-height:44px/)
  // Star 按钮：真跳转 + 兜底指引，绝不静默失败
  assert.match(client, /function openExternal\(url\)/)
  assert.match(client, /bridge\.openExternal\(url\)/)
  assert.match(client, /welcomeStarHint: ZH/)
  assert.match(client, /className: 'dmb-welcome-starhint', role: 'status'/)
  assert.match(client, /h\('code', \{ title: REPO_URL \}, REPO_URL\)/)
  assert.match(client, /welcomeStarCopy: ZH/)
  assert.match(client, /welcomeStarTips: ZH/)
  assert.match(client, /const result = openExternal\(REPO_URL\)/)
  assert.match(client, /\.dmb-welcome-starhint\{margin:12px 0 0/)
  // 点击后必须有可见反馈：成功/失败两种 note 都要真的渲染出来，不能只 setState 不画
  assert.match(client, /welcomeStarAction: ZH/)
  assert.match(client, /welcomeStarBlocked: ZH/)
  assert.match(client, /setStarNote\(result\.started \? T\.welcomeStarAction : T\.welcomeStarBlocked\)/)
  assert.match(client, /starNote === '' \? null : h\('p', \{ className: 'dmb-welcome-starhint-note' \}, starNote\)/)
  assert.match(client, /const openRepoAgain = \(\) =>/)
  assert.match(client, /onClick: openRepoAgain/)
  pass('C28 welcome card: PC + phone, Mobile Agent wording, desktop plugin popup suppressed')
}

// C29：Star 按钮在 APP 里必须真的能跳出去 —— JS 走 DmbNative.openExternal，
// 原生侧用 Intent 拉起浏览器；没有多窗口支持时 window.open 等于没反应。
{
  const client = read('../client.js')
  const activity = read('../android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt')
  const manifest = read('../android/app/src/main/AndroidManifest.xml')
  assert.match(client, /function openExternal\(url\)/)
  assert.match(client, /window\.DmbNative/)
  assert.match(client, /target: '_blank'/)
  assert.match(activity, /fun openExternal\(url: String\?\): Boolean = openExternalUrl\(url\)/)
  assert.match(activity, /private fun openExternalUrl\(url: String\?\): Boolean/)
  assert.match(activity, /Intent\.ACTION_VIEW/)
  assert.match(activity, /packageManager\.resolveActivity/)
  assert.match(manifest, /<queries>/)
  assert.match(manifest, /android:scheme="https"/)
  pass('C29 Star opens the system browser through the DmbNative bridge (queries declared)')
}

// C30：设置页概览六项指标改为明确语义，移除有歧义的「手机端已加载」。
{
  const routes = read('../lib/routes.js')
  assert.doesNotMatch(client, /手机端已加载|Client half loaded|T\.clientLoaded/)
  assert.match(client, /online: ZH \? '在线设备数'/)
  assert.match(client, /pending: ZH \? '待审批请求数'/)
  assert.match(client, /rules: ZH \? 'always 规则数'/)
  assert.match(client, /appOnline: ZH \? 'APP 连接设备数'/)
  assert.match(client, /webOnline: ZH \? 'Web 浏览器连接设备数'/)
  assert.match(client, /h\(Cell, \{ label: T\.appOnline, value: countText\(channelCounts\.app\) \}\)/)
  assert.match(client, /h\(Cell, \{ label: T\.webOnline, value: countText\(channelCounts\.web\) \}\)/)
  assert.match(client, /const deviceStats = useDevices\(data\?\.loopback === true\)/)
  assert.match(client, /const countText = \(value\) => \(value === undefined \? '—' : String\(value\)\)/)
  assert.match(routes, /const appOnline = activeOnline\.filter\(\(entry\) => entry\.kind === 'app'\)\.length/)
  assert.match(routes, /devices: \{ total: active\.length, online: activeOnline\.length, app: appOnline, web: webOnline \}/)
  pass('C30 overview shows six unambiguous device/request metrics')
}

// C31：低风险 observe 组合动作 + 截图 imageRef/DSH 附件链路。
// 截图原始 Buffer 必须在工具出口前删除，只保留可序列化的 imageRef 字段与 DSH image block。
{
  const index = read('../index.js')
  const schema = PHONE_CONTROL_SCHEMA.inputSchema
  assert.equal(Object.keys(PHONE_RISK_BY_CAP).length, 17)
  assert.equal(PHONE_RISK_BY_CAP.observe, 'LOW')
  assert.ok(schema.properties.action.enum.includes('observe'))
  const payload = schema.properties.payload.properties
  assert.ok(payload.withOcr && payload.withSom && payload.ocrLanguage)
  assert.match(read('../lib/phone-plan-schema.js'), /17 个 id/)
  assert.match(index, /createScreenshotStore/)
  assert.match(index, /createOcrService/)
  assert.match(index, /createSomService/)
  assert.match(index, /ctx\.inject\(\['attachments'\]/)
  assert.match(index, /saveImages/)
  assert.match(index, /delete data\.screenshot/)
  assert.match(read('../lib/screenshot-store.js'), /const imageRef = `screenshot:\/\/\$\{/)
  assert.match(index, /\{ type: 'image', attachment \}/)
  assert.match(index, /'screenshot', 'observe'/)
  assert.match(index, /pageSignature: a\.pageSignature/)
  pass('C31 observe + imageRef/attachment screenshot path is wired end-to-end')
}

// C32：observe 必须先过现有 C2 checkPageAllowed，命中时截图 buffer/附件/OCR/SoM 一律不发生。
{
  const index = read('../index.js')
  const c2CommentAt = index.indexOf('C2 硬闸：先于 screenshot-store')
  const screenshotSaveAt = index.indexOf('await screenshotStore.save(')
  assert.match(index, /function observationC2Check/)
  assert.match(index, /checkPageAllowed\(\{ packageName, pageText \}\)/)
  assert.match(index, /collectObservationPageText\(data\?\.tree\)/)
  assert.ok(c2CommentAt >= 0)
  assert.ok(screenshotSaveAt > c2CommentAt)
  assert.match(index, /data\.status = 'c2-blocked'/)
  assert.match(index, /status: result\?\.data\?\.c2Blocked \? 'c2-blocked' : result\.status/)
  assert.match(index, /C2 已拦截/)
  assert.equal(HIGH_RISK_ACTIONS.has('observe'), false)
  assert.match(read('../test/phone-observation.test.mjs'), /observe blocks C2 package or visible page text before any image persistence/)
  pass('C32 observe enforces C2 before screenshot persistence, attachments, OCR and SoM; C3 unchanged')
}

// C33：两个实测降级补齐：画像未上报时 phone_profile 输出必须是对象；compact UI 树也要给 C2 顶层包名。
{
  const index = read('../index.js')
  const service = read('../android/app/src/main/java/com/dsh/mobilebridge/AccessibilityServiceImpl.kt')
  assert.match(index, /const profile = view\.profile && typeof view\.profile === 'object' && !Array\.isArray\(view\.profile\)/)
  assert.match(index, /: \{\}/)
  assert.match(index, /return \{ available: view\.available, summary: phoneProfile\.describe\(\), profile \}/)
  assert.match(service, /val packageName = roots\.firstOrNull\(\)\?\.packageName\?\.toString\(\)\.orEmpty\(\)/)
  assert.match(service, /"packageName" to packageName/)
  pass('C33 phone_profile object fallback + compact UI tree exposes packageName for C2')
}

// C34：顶栏 ⋮ 扩展菜单 + 隧道断开 banner 彻底移除（用户要求不再展示、不再弹出）；
// 仅保留对 /api/ 的有限重试，失败静默。
{
  const kt = read('../android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt')
  const xml = read('../android/app/src/main/res/layout/activity_main.xml')
  const strings = read('../android/app/src/main/res/values/strings.xml')
  assert.doesNotMatch(kt, /topBarMoreButton|showTopBarMenu|openAppLearningSection|ISSUES_URL/)
  assert.doesNotMatch(xml, /topBarMoreButton/)
  assert.doesNotMatch(strings, /name="topbar_more"|name="topbar_menu_profile"|name="topbar_menu_app_learning"|name="topbar_menu_issue"/)
  assert.doesNotMatch(client, /dmb-banner|dmb-transport-banner|showBanner|T\.linkLost|linkLost: ZH/)
  assert.match(client, /重试耗尽后保持静默：按用户要求移除隧道断开提示条，不再弹任何 banner/)
  assert.match(client, /if \(attempt >= MAX_RETRY\) return response/)
  assert.match(client, /if \(attempt >= MAX_RETRY\) throw error/)
  pass('C34 top-bar ⋮ menu and tunnel-disconnect banner removed; fetch retry stays silent')
}

// C35：顶栏「当前通道」胶囊 + 软恢复刷新（连接所有权已移交 ConnectionController：后台不断连）。
{
  const kt = read('../android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt')
  const controller = read('../android/app/src/main/java/com/dsh/mobilebridge/ConnectionController.kt')
  const xml = read('../android/app/src/main/res/layout/activity_main.xml')
  const strings = read('../android/app/src/main/res/values/strings.xml')
  const channelLabel = read('../android/app/src/main/java/com/dsh/mobilebridge/control/ChannelLabel.kt')
  assert.match(xml, /@\+id\/channelChip/)
  assert.match(xml, /@\+id\/topBarRefresh/)
  assert.match(strings, /name="topbar_refresh_desc"/)
  assert.match(strings, /name="topbar_refresh_done"/)
  assert.match(channelLabel, /"primary" -> "公网"/)
  assert.match(channelLabel, /"tailscale" -> "Tailscale"/)
  assert.match(channelLabel, /"lan" -> "局域网"/)
  assert.match(kt, /private fun renderChannelChip\(\)/)
  assert.match(kt, /private fun runTopBarRefresh\(\)/)
  assert.match(kt, /ConnectionController\.refreshChannelsNow\(\)/)
  assert.match(kt, /ConnectionController\.forceReconnect\("user-refresh"\)/)
  assert.match(kt, /loadWebUi\(force = true\)/)
  assert.match(kt, /refreshNativeSessions\(force = true\)/)
  // 连接归 ConnectionController 所有：Activity 不再直接持有 WS/NetworkMonitor。
  assert.doesNotMatch(kt, /private var wsManager|private var networkMonitor/)
  assert.match(controller, /object ConnectionController/)
  assert.match(controller, /fun forceReconnect\(reason: String\)/)
  assert.match(controller, /fun refreshChannelsNow\(\)/)
  assert.doesNotMatch(kt, /killProcess|Runtime\.getRuntime\(\)\.exit|recreate\(\)/)
  pass('C35 top-bar channel chip + soft-refresh recovery wired without process kill or re-pair')
}

// C36：连接失败兜底页（原型落地）：人话四场景 + 诊断可复制 + 缓存会话 + 软恢复四步。
{
  const kt = read('../android/app/src/main/java/com/dsh/mobilebridge/MainActivity.kt')
  const xml = read('../android/app/src/main/res/layout/activity_main.xml')
  const strings = read('../android/app/src/main/res/values/strings.xml')
  const state = read('../android/app/src/main/java/com/dsh/mobilebridge/control/FallbackState.kt')
  const sheet = read('../android/app/src/main/res/layout/view_fallback_channel_sheet.xml')
  assert.match(xml, /@\+id\/fallbackPage/)
  assert.match(xml, /@\+id\/fallbackCard/)
  assert.match(xml, /@\+id\/fallbackCacheList/)
  assert.match(sheet, /@\+id\/fallbackChannelList/)
  assert.match(strings, /name="fallback_title_tunnel"/)
  assert.match(strings, /name="fallback_title_cached"/)
  assert.match(strings, /name="fallback_title_blank"/)
  assert.match(strings, /name="fallback_title_recovered"/)
  assert.match(strings, /name="fallback_copy_diag"/)
  assert.match(state, /enum class Scenario \{ CACHED, BLANK, TUNNEL, SESSION, RECOVERED \}/)
  assert.match(state, /fun classify\(detail: String\?, hasCache: Boolean\): Scenario/)
  assert.match(state, /TUNNEL_MARKERS/)
  // 兜底优化：正文探针命中 edge.js 纯文本错误 → 会话失效场景，原始文案不再裸露。
  assert.match(state, /fun isBridgeErrorText\(/)
  assert.match(strings, /name="fallback_title_session"/)
  assert.match(kt, /bridgeErrorProbeJs/)
  assert.match(kt, /FallbackState\.isBridgeErrorText\(body\)/)
  assert.match(state, /fun diagnosticText\(/)
  assert.match(kt, /private fun showWebError\(detail: String\?\)/)
  assert.match(kt, /private fun renderFallback\(\)/)
  assert.match(kt, /private fun runFallbackRecovery\(\)/)
  assert.match(kt, /private fun showFallbackChannelSheet\(\)/)
  assert.match(kt, /private fun copyFallbackDiagnostics\(\)/)
  assert.match(kt, /SessionCache\.recent\(SessionCache\.load\(prefs\)/)
  assert.match(kt, /ConnectionController\.forceReconnect\("user-refresh"\)/)
  assert.match(kt, /refreshNativeSessions\(force = true\)/)
  assert.doesNotMatch(kt, /webLoadRetry/)
  assert.doesNotMatch(xml, /webLoadRetry/)
  assert.doesNotMatch(kt, /killProcess|Runtime\.getRuntime\(\)\.exit|recreate\(\)/)
  pass('C36 fallback page: four human scenarios + diagnostics + cached sessions + soft recovery')
}

// C38：第二公网通道（backupPublicBase）端到端接线：PC 发布/通道列表 + Android 容灾排序与健康回切门控。
{
  const channelsJs = read('../lib/channels.js')
  const routesJs = read('../lib/routes.js')
  const indexJs = read('../index.js')
  const storeKt = read('../android/app/src/main/java/com/dsh/mobilebridge/control/ChannelStore.kt')
  const controllerKt = read('../android/app/src/main/java/com/dsh/mobilebridge/ConnectionController.kt')
  const routeSelectorKt = read('../android/app/src/main/java/com/dsh/mobilebridge/control/RouteSelector.kt')
  assert.match(channelsJs, /push\('public-backup', '备用公网通道', 'public-backup', backupPublicBase\)/)
  assert.match(routesJs, /route === '\/backup-public\.json'/)
  assert.match(routesJs, /route === '\/backup-public\/pin'/)
  assert.match(routesJs, /\^https\?:\\\/\\\/\//)
  assert.match(indexJs, /backupPublicBase: ''/)
  assert.match(storeKt, /"public-backup" -> 2/)
  assert.match(controllerKt, /PRIMARY_FAILURE_COOLDOWN_MS = 120_000L/)
  assert.match(controllerKt, /primaryUnhealthyUntilMs/)
  assert.match(routeSelectorKt, /primaryHealthy/)
  pass('C38 public-backup channel wired through PC routes and Android failover gate')
}

// C39：第二公网通道在 Android 顶栏/通道列表必须有可靠短文案，不能显示“未知通道”。
{
  const labelKt = read('../android/app/src/main/java/com/dsh/mobilebridge/control/ChannelLabel.kt')
  const labelTestKt = read('../android/app/src/test/java/com/dsh/mobilebridge/control/ChannelLabelTest.kt')
  assert.match(labelKt, /"public-backup" -> "备用公网"/)
  assert.match(labelTestKt, /channel label covers public backup/)
  assert.match(labelTestKt, /current channel label finds public backup/)
  pass('C39 public-backup channel has a reliable Android short label')
}

// C40（Slice C）：/sw.js 最小 service worker 契约 + /logs/tail.json 路由存在。
{
  const routesJs = read('../lib/routes.js')
  const pwaJs = read('../lib/pwa.js')
  const indexJs = read('../index.js')
  // /sw.js 路由 + 正确 Content-Type + PWA 静态豁免名单收录 sw.js
  assert.match(routesJs, /route === '\/sw\.js' && method === 'GET'/)
  assert.match(routesJs, /'application\/javascript; charset=utf-8'/)
  assert.match(routesJs, /sw\\\.js/)
  // C-34：root scope 需要服务端放行头 + 客户端显式申请，缺一个根页面都不受 SW 控制。
  assert.match(routesJs, /['"]service-worker-allowed['"]\s*:\s*['"]\/['"]/i)
  assert.match(read('../client.js'), /serviceWorker\.register\(BASE \+ '\/sw\.js', \{ scope: '\/' \}\)/)
  // SW 源码契约：安装壳缓存 + fetch 兜底离线页（双语） + skipWaiting/clientsClaim
  assert.match(pwaJs, /export function serviceWorkerJs\(routeBase\)/)
  assert.match(pwaJs, /self\.skipWaiting/)
  assert.match(pwaJs, /self\.clients\.claim/)
  assert.match(pwaJs, /离线，请恢复网络/)
  assert.match(pwaJs, /You are offline/)
  assert.match(pwaJs, /caches\.match\(event\.request\)/)
  // C-6：日志落盘与 /logs/tail.json（loopback only，最近 200 行）
  assert.match(routesJs, /route === '\/logs\/tail\.json' && method === 'GET'/)
  assert.match(indexJs, /createGatewayLog\(\{ dir: storeDir \}\)/)
  assert.match(indexJs, /tailGatewayLog/)
  pass('C40 sw.js service worker contract + /logs/tail.json loopback route')
}

// C41：规则 notify 动作的决策要经可靠通道推到手机通知栏（此前只广播 SSE，手机看不到）。
{
  const index = read('../index.js')
  const start = index.indexOf('notify: (payload) => {')
  assert.ok(start >= 0, 'index.js personal-agent notify wiring not found')
  const block = index.slice(start, start + 900)
  assert.match(block, /hub\.broadcast\(payload\)/)
  assert.match(block, /payload\?\.outcome === 'notified'/)
  assert.match(block, /controlPlane\?\.notifyPhoneReliable\?\.\(\{ title: payload\.title, body: payload\.body \}\)/)
  pass('C41 rule notify decision is pushed to the phone through notifyPhoneReliable')
}

console.log(`\n${passed} checks passed`)
