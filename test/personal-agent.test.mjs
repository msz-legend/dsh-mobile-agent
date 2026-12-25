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

test('notification state is normalized and never carries content on removed/active', () => {
  const posted = normalizeDeviceEvent(
    {
      event: 'notification_posted',
      payload: { packageName: 'com.coloros.alarmclock', state: 'posted', title: '闹钟', text: '起床' },
    },
    { now: 1000 },
  )
  assert.equal(posted?.payload.state, 'posted')
  assert.equal(posted?.payload.title, '闹钟')

  const removed = normalizeDeviceEvent(
    {
      event: 'notification_posted',
      payload: { packageName: 'com.coloros.alarmclock', state: 'removed', title: '闹钟', text: '起床' },
    },
    { now: 1000 },
  )
  assert.equal(removed?.payload.state, 'removed')
  assert.equal(removed?.payload.title, undefined)
  assert.equal(removed?.payload.text, undefined)
  assert.notEqual(removed?.dedupeKey, posted?.dedupeKey)

  const bogus = normalizeDeviceEvent(
    { event: 'notification_posted', payload: { packageName: 'com.example.app', state: 'dropped' } },
    { now: 1000 },
  )
  assert.equal(bogus?.payload.state, undefined)

  // 老版本手机不带 state：保持原行为，信封里也不凭空补字段。
  const legacy = normalizeDeviceEvent(
    { event: 'notification_posted', payload: { packageName: 'com.example.app' } },
    { now: 1000 },
  )
  assert.equal(legacy?.payload.state, undefined)
})

test('rules may target notification state and legacy rules ignore removed/active', async () => {
  const { validateRule } = await import('../lib/personal-agent/rules-store.js')
  const base = { id: 'state-rule', trigger: { event: 'notification_posted', state: 'removed' }, action: { type: 'notify', title: 'gone' } }
  assert.equal(validateRule(base).ok, true)
  assert.equal(validateRule({ ...base, trigger: { event: 'screen_state', state: 'removed' } }).error, 'trigger-state-requires-notification')
  assert.equal(validateRule({ ...base, trigger: { event: 'notification_posted', state: 'bogus' } }).error, 'invalid-trigger-state')

  const fired = []
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'legacy-posted-only',
        mode: 'execute',
        trigger: { event: 'notification_posted', packageName: 'com.example.app' },
        conditions: {},
        action: { type: 'notify', title: 'new' },
        cooldownMs: 0,
      },
      {
        id: 'removed-only',
        mode: 'execute',
        trigger: { event: 'notification_posted', packageName: 'com.example.app', state: 'removed' },
        conditions: {},
        action: { type: 'notify', title: 'gone' },
        cooldownMs: 0,
      },
    ]),
    now: () => 1000,
    notify: async (payload) => fired.push(payload.title),
  })
  await engine.handle({ event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'posted' } })
  await engine.handle({ event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'removed' } })
  assert.deepEqual(fired, ['new', 'gone'])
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

test('plan 动作返回 {status:error} 时记 execute-failed，不再误报 executed', async () => {
  const calls = []
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'failing-plan',
        mode: 'execute',
        trigger: { event: 'notification_posted' },
        conditions: {},
        action: { type: 'plan', steps: [{ cap: 'tap', args: { selector: { text: 'OK' } } }] },
        cooldownMs: 0,
      },
    ]),
    now: () => 1000,
    executePlan: async () => {
      calls.push(1)
      return { status: 'error', error: { code: 'approval-rejected', message: 'plan group 0 not approved' } }
    },
  })
  const result = await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.example.app' },
  })
  assert.equal(calls.length, 1)
  assert.equal(result.decisions[0]?.outcome, 'execute-failed')
  assert.equal(result.decisions[0]?.error, 'approval-rejected')
})

test('熄屏延迟队列释放时 plan 返回 error 记 release-failed 而非 released', async () => {
  let clock = 1000
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'deferred-fail',
        mode: 'execute',
        trigger: { event: 'notification_posted' },
        conditions: {},
        action: { type: 'plan', steps: [{ cap: 'swipe', args: {} }] },
        cooldownMs: 0,
      },
    ]),
    now: () => clock,
    executePlan: async () => ({ status: 'error', error: { code: 'no-device', message: 'no device connected' } }),
  })
  await engine.handle({ event: 'screen_state', payload: { state: 'off' } })
  await engine.handle({
    event: 'notification_posted',
    payload: { packageName: 'com.example.app' },
  })
  clock = 1100
  const result = await engine.handle({ event: 'screen_state', payload: { state: 'on' } })
  const released = result.decisions.find((d) => d.outcome === 'release-failed' || d.outcome === 'released')
  assert.equal(released?.outcome, 'release-failed')
  assert.equal(released?.error, 'no-device')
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

test('kill switch 暂停时规则只记 blocked 决策，不执行动作', async () => {
  let paused = true
  const fired = []
  const engine = createRuleEngine({
    rulesStore: store([
      {
        id: 'notify-rule',
        mode: 'execute',
        trigger: { event: 'notification_posted', packageName: 'com.example.app' },
        conditions: {},
        action: { type: 'notify', title: 'hi' },
        cooldownMs: 0,
      },
    ]),
    now: () => 1000,
    notify: async (payload) => fired.push(payload.title),
    isPaused: () => paused,
  })
  const blocked = await engine.handle({ event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'posted' } })
  assert.equal(fired.length, 0)
  assert.equal(blocked.decisions[0].outcome, 'blocked')
  assert.equal(blocked.decisions[0].reason, 'kill-switch')

  paused = false
  await engine.handle({ event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'posted' } })
  assert.deepEqual(fired, ['hi'])
})

test('cooldown 跨引擎实例持久化：重启后同一事件仍被节流', async () => {
  const persisted = new Map()
  const cooldownStore = { get: (key) => persisted.get(key) ?? 0, set: (key, at) => persisted.set(key, at) }
  const rules = store([
    {
      id: 'persist-cooldown',
      mode: 'execute',
      trigger: { event: 'notification_posted', packageName: 'com.example.app' },
      conditions: {},
      action: { type: 'notify', title: 'hi' },
      cooldownMs: 60_000,
    },
  ])
  let fired = 0
  const makeEngine = () => createRuleEngine({ rulesStore: rules, now: () => 1_000_000, notify: async () => { fired += 1 }, cooldownStore })
  const event = { event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'posted' } }

  await makeEngine().handle(event)
  await makeEngine().handle(event)
  assert.equal(fired, 1)
  assert.equal(persisted.size, 1)
})

test('kill switch 阻断动作且只留决策', async () => {
  let fired = 0
  const engine = createRuleEngine({
    rulesStore: store([
      { id: 'paused', mode: 'execute', trigger: { event: 'notification_posted', packageName: 'com.example.app' }, conditions: {}, action: { type: 'notify', title: 'hi' }, cooldownMs: 0 },
    ]),
    now: () => 1_000_000,
    isPaused: () => true,
    notify: async () => { fired += 1 },
  })
  const { decisions } = await engine.handle({ event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'posted' } })
  assert.equal(fired, 0)
  assert.equal(decisions[0].outcome, 'blocked')
  assert.equal(decisions[0].reason, 'kill-switch')
})

test('屏幕状态不匹配时跳过并留决策', async () => {
  let fired = 0
  const engine = createRuleEngine({
    rulesStore: store([
      { id: 'screen-gated', mode: 'execute', trigger: { event: 'notification_posted', packageName: 'com.example.app' }, conditions: { screenState: 'on' }, action: { type: 'notify', title: 'hi' }, cooldownMs: 0 },
    ]),
    now: () => 1_000_000,
    notify: async () => { fired += 1 },
  })
  await engine.handle({ event: 'screen_state', payload: { state: 'off' } })
  const { decisions } = await engine.handle({ event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'posted' } })
  assert.equal(fired, 0)
  assert.equal(decisions[0].outcome, 'skipped-screen-state')
  assert.equal(decisions[0].screenState, 'off')
})

test('入队抛错时记为 enqueue-failed 决策', async () => {
  const engine = createRuleEngine({
    rulesStore: store([
      { id: 'agent-rule', mode: 'execute', trigger: { event: 'notification_posted', packageName: 'com.example.app' }, conditions: {}, action: { type: 'agent', prompt: 'summarize' }, cooldownMs: 0 },
    ]),
    now: () => 1_000_000,
    enqueueAgent: async () => { throw new Error('queue down') },
  })
  const { decisions } = await engine.handle({ event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'posted' } })
  assert.equal(decisions[0].outcome, 'enqueue-failed')
  assert.equal(decisions[0].error, 'queue down')
})

test('规则试算只判定不执行', async () => {
  let fired = 0
  const rule = { id: 'p1', mode: 'execute', trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' }, conditions: { hasContent: true }, action: { type: 'notify', title: 'hi' }, cooldownMs: 60_000 }
  const engine = createRuleEngine({
    rulesStore: store([rule]),
    now: () => 1_000_000,
    notify: async () => { fired += 1 },
  })
  const event = { event: 'notification_posted', payload: { packageName: 'com.coloros.alarmclock', id: 'n1', state: 'posted' } }

  assert.equal((await engine.preview(rule, event)).reason, 'no-match')

  const withContent = { ...event, payload: { ...event.payload, title: '闹钟响了' } }
  const preview = await engine.preview(rule, withContent)
  assert.equal(preview.matched, true)
  assert.equal(preview.allowed, true)
  assert.equal(preview.mode, 'execute')
  assert.equal(fired, 0, '试算不触发动作')

  await engine.handle(withContent)
  assert.equal((await engine.preview(rule, withContent)).reason, 'throttled')
})

test('令牌桶限流后留下 rate-limited 决策', async () => {
  let allowed = true
  const emitted = []
  const engine = createRuleEngine({
    rulesStore: store([
      { id: 'limited', mode: 'execute', trigger: { event: 'notification_posted', packageName: 'com.example.app' }, conditions: {}, action: { type: 'notify', title: 'hi' }, cooldownMs: 0 },
    ]),
    now: () => 1_000_000,
    rateLimiter: { take: () => allowed },
    notify: async (payload) => { emitted.push(payload) },
  })
  const event = { event: 'notification_posted', payload: { packageName: 'com.example.app', id: 'n1', state: 'posted' } }

  const first = await engine.handle(event)
  assert.equal(first.decisions[0].outcome, 'notified')

  allowed = false
  const second = await engine.handle({ ...event, payload: { ...event.payload, id: 'n2' } })
  assert.equal(second.decisions[0].outcome, 'rate-limited')
  assert.equal(emitted[1].outcome, 'rate-limited')
})
