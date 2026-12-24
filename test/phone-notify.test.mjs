// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 手机通知桥测试：会话完成 / 需要澄清 / 工具审批 三类事件都应推给已配对 App；
 * 并且去重、裁剪、失败不抛异常（观察者异常不能打断宿主事件流）。
 */
import assert from 'node:assert/strict'
import { createPhoneNotifier } from '../lib/phone-notify.js'

const pass = (name) => console.log(`ok  ${name}`)

const session = (id, origin) => ({ id, header: origin === undefined ? {} : { origin } })

const collect = () => {
  const sent = []
  return {
    sent,
    send: (payload) => {
      sent.push(payload)
      return 1
    },
  }
}

// S1：会话完成 —— turn/end completed 推一条，同一轮重复事件不再推
{
  const { sent, send } = collect()
  const notifier = createPhoneNotifier({ send, getTitle: () => '手机清理' })
  const s = session('session-abcdef123456')
  notifier.handle(s, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  notifier.handle(s, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'session')
  assert.match(sent[0].title, /任务完成「手机清理」/)
  assert.match(sent[0].body, /第 3 轮已完成/)
  assert.equal(sent[0].ongoing, false)
  assert.ok(Number.isInteger(sent[0].notificationId) && sent[0].notificationId > 0)
  pass('S1 session turn/end completed notifies once')
}

// S2：失败/中止的终态也发通知（文案不同），且不是“完成”
{
  const { sent, send } = collect()
  const notifier = createPhoneNotifier({ send })
  const s = session('session-xyz')
  notifier.handle(s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'boom' } } } })
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /任务结束/)
  assert.match(sent[0].body, /出错/)
  pass('S2 failed turns notify with a distinct title')
}

// S3：子 agent 会话不打扰
{
  const { sent, send } = collect()
  const notifier = createPhoneNotifier({ send })
  notifier.handle(session('session-sub', 'subagent'), {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  assert.equal(sent.length, 0)
  pass('S3 subagent sessions are skipped')
}

// S4：需要澄清 —— ask_user_question 推 ongoing 通知，带首问与选项；callId 去重
{
  const { sent, send } = collect()
  const notifier = createPhoneNotifier({ send, getTitle: () => '清理空间' })
  const args = JSON.stringify({
    questions: [
      { header: '范围', question: '要清理哪些文件？', options: [{ label: '仅缓存' }, { label: '缓存+离线视频' }] },
    ],
  })
  const s = session('session-q')
  notifier.handle(s, { type: 'tool/call', data: { name: 'ask_user_question', callId: 'call-1', arguments: args, turn: 2 } })
  notifier.handle(s, { type: 'tool/call', data: { name: 'ask_user_question', callId: 'call-1', arguments: args, turn: 2 } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'clarify')
  assert.equal(sent[0].ongoing, true)
  assert.match(sent[0].title, /需要你的澄清「清理空间」/)
  assert.match(sent[0].body, /要清理哪些文件/)
  assert.match(sent[0].body, /仅缓存 \/ 缓存\+离线视频/)
  // 同会话的通知落在同一个通知槽，避免通知栏堆一串孤立提醒
  notifier.handle(s, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(sent[1].notificationId, sent[0].notificationId)
  pass('S4 ask_user_question notifies once per call on the same notification slot')
}

// S5：工具审批 —— 独立 ongoing 通知，按 id 去重
{
  const { sent, send } = collect()
  const notifier = createPhoneNotifier({ send })
  notifier.notifyApproval({ id: 'ap-1', toolName: 'phone_control', sessionId: 'session-a', sessionTitle: '控制手机', timeoutMs: 5000 })
  notifier.notifyApproval({ id: 'ap-1', toolName: 'phone_control', sessionId: 'session-a', sessionTitle: '控制手机', timeoutMs: 5000 })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'approval')
  assert.equal(sent[0].ongoing, true)
  assert.equal(sent[0].timeoutMs, 5000)
  assert.match(sent[0].title, /审批：控制手机 请求使用 phone_control/)
  pass('S5 tool approval notifies once per approval id')
}

// S5b：自动化审批卡带触发来源、风险与原因
{
  const { sent, send } = collect()
  const notifier = createPhoneNotifier({ send })
  notifier.notifyApproval({
    id: 'ap-auto-1',
    toolName: 'phone_control',
    timeoutMs: 30_000,
    timeoutOutcome: 'reject',
    ruleId: 'rule-alarm',
    automation: true,
    risk: 'write',
    reason: '规则命中：闹钟通知',
    trigger: 'notification_posted · com.coloros.alarmclock · posted',
    grantScope: '有效期至 2026-12-24T00:00:00.000Z；工具 phone_get_state',
  })
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /自动运行审批：规则 rule-alarm 请求使用 phone_control/)
  assert.match(sent[0].body, /风险：写入操作/)
  assert.match(sent[0].body, /原因：规则命中：闹钟通知/)
  assert.match(sent[0].body, /触发：notification_posted · com\.coloros\.alarmclock · posted/)
  assert.match(sent[0].body, /授权范围：有效期至 2026-12-24T00:00:00\.000Z；工具 phone_get_state/)
  assert.doesNotMatch(sent[0].body, /起床|闹钟响了/)
  assert.match(sent[0].body, /超时未处理将自动拒绝/)
  pass('S5b automation approval shows trigger source, risk and reason')
}

// S6：失败不抛异常（观察者绝不能打断宿主事件流）
{
  const notifier = createPhoneNotifier({ send: () => { throw new Error('device gone') } })
  assert.doesNotThrow(() => notifier.handle(session('session-x'), { type: 'turn/end', data: { turn: 1 } }))
  assert.doesNotThrow(() => notifier.notifyApproval({ id: 'ap-2', toolName: 'x' }))
  pass('S6 send failures never throw')
}

// S7：超长正文被裁剪，不会把整段内容塞进通知
{
  const { sent, send } = collect()
  const notifier = createPhoneNotifier({ send })
  notifier.handle(session('session-long'), { type: 'tool/call', data: { name: 'ask_user_question', callId: 'c-long', arguments: { questions: [{ question: '问'.repeat(2000) }] } } })
  assert.ok(sent[0].body.length <= 601)
  pass('S7 long bodies are truncated')
}

// S8：没有 send（App 未配对/控制通道未就绪）时静默跳过
{
  const notifier = createPhoneNotifier({})
  assert.doesNotThrow(() => notifier.handle(session('s'), { type: 'turn/end', data: { turn: 1 } }))
  pass('S8 missing send is a no-op')
}

console.log('\nphone-notify tests passed')
