import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeDeviceEvent } from '../lib/personal-agent/event-envelope.js'
import { createRuleEngine, stepRequiresDisplay } from '../lib/personal-agent/rule-engine.js'

const store = (rules) => ({
  listEnabled: async () => rules,
  list: async () => rules,
  upsert: async () => ({}),
  remove: async () => 0,
  filePath: 'memory',
})

test('event envelope keeps metadata only and drops agent-origin loops', () => {
  const event = normalizeDeviceEvent(
    {
      event: 'notification_posted',
      payload: { packageName: 'com.example.app', title: 'SECRET', body: 'SECRET', origin: 'user' },
    },
    { now: 1000 },
  )
  assert.ok(event)
  assert.equal(event.payload.packageName, 'com.example.app')
  assert.equal(event.payload.title, undefined)
  assert.ok(event.dedupeKey)

  const allowed = normalizeDeviceEvent(
    {
      event: 'notification_posted',
      payload: { packageName: 'com.coloros.alarmclock', title: '闹钟', text: '起床' },
    },
    { now: 1000 },
  )
  assert.equal(allowed?.payload.title, '闹钟')
  assert.equal(allowed?.payload.text, '起床')

  assert.equal(
    normalizeDeviceEvent({ event: 'notification_posted', payload: { origin: 'agent' } }),
    null,
  )
})

test('rule validation requires hasContent when a rule renders notification text', async () => {
  const { validateRule } = await import('../lib/personal-agent/rules-store.js')
  const base = {
    id: 'content-rule',
    trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' },
    action: { type: 'plan', steps: [{ cap: 'input_text', args: { text: '$event.title - $event.text' } }] },
  }
  const missing = validateRule(base)
  assert.equal(missing.ok, false)
  assert.equal(missing.error, 'content-placeholders-require-has-content')
  const allowed = validateRule({ ...base, conditions: { hasContent: true } })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.rule.conditions.hasContent, true)
})

test('hasContent rules only match events that actually carry whitelisted content', async () => {
  const executed = []
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'content-gated',
        mode: 'execute',
        trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' },
        conditions: { hasContent: true },
        action: { type: 'plan', steps: [{ cap: 'input_text', args: { text: '$event.title' } }] },
        cooldownMs: 0,
      },
    ]),
    now: () => 1000,
    executePlan: async (plan) => executed.push(plan),
  })
  await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.coloros.alarmclock', titleHash: 'abc123' },
  })
  assert.equal(executed.length, 0)
  const result = await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.coloros.alarmclock', title: '闹钟', text: '起床' },
  })
  assert.equal(executed.length, 1)
  assert.equal(executed[0].instructions[0].args.text, '闹钟')
  assert.equal(result.decisions[0]?.outcome, 'executed')
})

test('titleContains restricts app-notification rules to a specific notification', async () => {
  const executed = []
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'app-notify-gated',
        mode: 'execute',
        trigger: { event: 'notification_posted', packageName: 'com.dsh.mobilebridge' },
        conditions: { hasContent: true, titleContains: 'PA app notify test' },
        action: { type: 'plan', steps: [{ cap: 'input_text', args: { text: '$event.title - $event.text' } }] },
        cooldownMs: 0,
      },
    ]),
    now: () => 1000,
    executePlan: async (plan) => executed.push(plan),
  })
  await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.dsh.mobilebridge', title: 'DSH foreground', text: '会话运行中' },
  })
  assert.equal(executed.length, 0)
  await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.dsh.mobilebridge', title: 'PA app notify test', text: '正文内容' },
  })
  assert.equal(executed.length, 1)
  assert.equal(executed[0].instructions[0].args.text, 'PA app notify test - 正文内容')
})

test('rule engine blocks C3 capabilities in rule definition', async () => {
  const engine = createRuleEngine({
    rulesStore: store([]),
    now: () => 0,
  })
  const { validateRule } = await import('../lib/personal-agent/rules-store.js')
  const checked = validateRule({
    id: 'bad',
    trigger: { event: 'screen_state' },
    action: { type: 'plan', steps: [{ cap: 'make_call', args: {} }] },
  })
  assert.equal(checked.ok, false)
  assert.match(checked.error, /blocked-cap/)
  assert.equal(engine.getScreenState(), 'unknown')
})

test('capability classification separates coordinate gestures from semantic actions', () => {
  assert.equal(stepRequiresDisplay({ cap: 'tap', args: { x: 1, y: 2 } }), true)
  assert.equal(stepRequiresDisplay({ cap: 'tap', args: { selector: { text: 'OK' } } }), false)
  assert.equal(stepRequiresDisplay({ cap: 'swipe', args: {} }), true)
  assert.equal(stepRequiresDisplay({ cap: 'input_text', args: { text: 'hi' } }), false)
  assert.equal(stepRequiresDisplay({ cap: 'launch_app', args: { packageName: 'com.example.app' } }), false)
  assert.equal(stepRequiresDisplay({ cap: 'get_ui_tree', args: {} }), true)
})

test('rule engine defers screen-dependent steps and auto-releases on screen-on', async () => {
  const executed = []
  const notifications = []
  const rulesStore = store([
    {
      id: 'on-notification',
      mode: 'execute',
      trigger: { event: 'notification_posted' },
      conditions: {},
      action: { type: 'plan', steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] },
      cooldownMs: 0,
    },
  ])
  const engine = createRuleEngine({
    rulesStore,
    now: () => 1000,
    notify: async (payload) => notifications.push(payload),
    executePlan: async (plan) => executed.push(plan),
  })
  await engine.handle({ event: 'screen_state', payload: { state: 'off' } })
  const deferredResult = await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.example.app' },
  })
  assert.equal(executed.length, 0)
  assert.equal(engine.deferredCount(), 1)
  assert.equal(deferredResult.decisions[0]?.outcome, 'deferred-screen-off')
  assert.ok(notifications.some((n) => n.outcome === 'deferred-screen-off'))

  const onResult = await engine.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.equal(executed.length, 1)
  assert.equal(engine.deferredCount(), 0)
  assert.equal(executed[0].source, 'personal-agent')
  assert.equal(executed[0].deferredReason, 'screen-off')
  assert.equal(executed[0].waitedMs, 0)
  assert.ok(onResult.decisions.some((d) => d.outcome === 'released'))
})

test('semantic actions are not deferred while screen is off', async () => {
  const executed = []
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'semantic',
        mode: 'execute',
        trigger: { event: 'notification_posted' },
        conditions: {},
        action: {
          type: 'plan',
          steps: [
            { cap: 'tap', args: { selector: { text: 'OK' } } },
            { cap: 'input_text', args: { text: 'hi' } },
          ],
        },
        cooldownMs: 0,
      },
    ]),
    now: () => 1000,
    executePlan: async (plan) => executed.push(plan),
  })
  await engine.handle({ event: 'screen_state', payload: { state: 'off' } })
  const result = await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.example.app' },
  })
  assert.equal(engine.deferredCount(), 0)
  assert.equal(executed.length, 1)
  assert.equal(result.decisions[0]?.outcome, 'executed')
})

test('notify decisions render notification text templates', async () => {
  const decisions = []
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'notify-content',
        trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' },
        conditions: { hasContent: true },
        action: { type: 'notify', title: '备忘：$event.title', body: '$event.text' },
        cooldownMs: 0,
      },
    ]),
    now: () => 1000,
    notify: async (payload) => decisions.push(payload),
  })
  const result = await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.coloros.alarmclock', title: '闹钟', text: '起床' },
  })
  assert.equal(result.decisions[0].outcome, 'notified')
  assert.equal(decisions[0].title, '备忘：闹钟')
  assert.equal(decisions[0].body, '起床')
})

test('deferred queue expires stale work instead of replaying it after unlock', async () => {
  const executed = []
  let clock = 1000
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'stale',
        mode: 'execute',
        trigger: { event: 'notification_posted' },
        conditions: {},
        action: { type: 'plan', steps: [{ cap: 'swipe', args: {} }] },
        cooldownMs: 0,
      },
    ]),
    now: () => clock,
    maxDeferredAgeMs: 1000,
    executePlan: async (plan) => executed.push(plan),
  })
  await engine.handle({ event: 'screen_state', payload: { state: 'off' } })
  await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.example.app' },
  })
  clock = 3000
  const result = await engine.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.equal(executed.length, 0)
  assert.equal(engine.deferredCount(), 0)
  assert.ok(result.decisions.some((d) => d.outcome === 'deferred-expired'))
})
