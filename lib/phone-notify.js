// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 手机通知桥：把「会话完成 / 需要你的澄清 / 工具审批」推给已配对的 DSH Mobile Bridge App。
 *
 * 背景：审批/会话事件原本只有浏览器 SSE 能感知，配对 App 收不到宿主事件，
 * 没配通道就等于没有人收到——手机 App 侧虽然有 dmb_alert 通知通道，却只能靠 PC 主动下发
 * show_notification 指令才会响。这里补上宿主事件 → 控制通道 → App 系统通知的直连。
 *
 * 契约：
 *  - 所有 dispatch 都是 fire-and-forget，绝不 throw、绝不阻塞事件流；
 *  - 按「维度 + 会话 + 序号/轮次」去重，重连重放也不会刷屏（App 侧还有 seq 去重）；
 *  - 同一会话同一时刻只保留一条 ongoing 的「等你操作」通知（notify_replace），
 *    后续完成通知进同一个通知槽，避免通知栏堆一串孤立的提醒。
 */

const MAX_TITLE = 120
const MAX_BODY = 600
const MAX_TRACKED = 1024

const truncate = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 标题/正文允许换行（提问选项列表逐行更易读），只压掉行尾空白与连续空行。 */
const normalizeBody = (value, max) => {
  const text = String(value ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

const shortId = (id) => (typeof id === 'string' && id !== '' ? id.replace(/^session[-_]/i, '').slice(0, 8) : '?')

/** 稳定通知 id：同一会话固定落到同一个通知槽（1..2147483646）。
 *  模块级导出：撤卡链（cancel 帧）必须用同一推导算出与 show 帧一致的
 *  notificationId——手机端 notificationId 优先于 kind+sessionId 槽位，两端不一致
 *  会取消落空（真机验收 P1 缺口：审批卡 ONGOING 撤不掉）。 */
export const sessionNotificationId = (sessionId) => {
  const text = typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'unknown'
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0
  }
  return 1 + (hash % 2_000_000_000)
}

const pruneSet = (set) => {
  while (set.size > MAX_TRACKED) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

const pruneMap = (map) => {
  while (map.size > MAX_TRACKED) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * @param {object} deps
 * @param {() => number} [deps.send] 把 {kind,title,body,sessionId,notificationId,ongoing,timeoutMs} 推给手机；返回下发设备数
 * @param {(message: string) => void} [deps.log]
 * @param {(session: unknown) => (string|undefined)} [deps.getTitle] 会话名读取（宿主 sessionTitle 服务）
 */
export function createPhoneNotifier({ send, log = () => {}, getTitle } = {}) {
  /** 已完成通知去重：`${sessionId}\u0000${turn}` */
  const finished = new Set()
  /** 提问提醒去重：ask_user_question 的 callId */
  const asked = new Set()
  /** 审批去重：approval id */
  const approved = new Set()
  /** 会话标题缓存：session/title 事件，拿不到时退 getTitle */
  const titles = new Map()

  const deliver = (payload) => {
    if (typeof send !== 'function') return 0
    try {
      const count = send({
        kind: payload.kind,
        title: truncate(payload.title, MAX_TITLE),
        body: normalizeBody(payload.body, MAX_BODY),
        sessionId: payload.sessionId,
        notificationId: payload.notificationId,
        ongoing: payload.ongoing === true,
        timeoutMs: payload.timeoutMs,
        approvalId: payload.approvalId,
      })
      if (typeof count === 'number' && count > 0) {
        log(`phone notify: ${payload.kind} ${payload.sessionId ?? '-'} -> ${count} device(s)`)
      }
      return count
    } catch (error) {
      log('phone notify send threw:', error?.message ?? error)
      return 0
    }
  }

  const resolveTitle = (session) => {
    const sessionId = session?.id
    if (typeof sessionId === 'string' && titles.has(sessionId)) return titles.get(sessionId)
    if (typeof getTitle !== 'function') return undefined
    try {
      const value = getTitle(session)
      if (typeof value === 'string' && value !== '') {
        if (typeof sessionId === 'string') {
          titles.set(sessionId, value)
          pruneMap(titles)
        }
        return value
      }
    } catch {
      /* 读不到名称就退回短 id */
    }
    return undefined
  }

  const where = (session) => {
    const title = resolveTitle(session)
    return typeof title === 'string' && title !== '' ? `「${title}」` : ` ${shortId(session?.id)}`
  }

  const isRootSession = (session) =>
    typeof session?.id === 'string' && session.id !== '' && session?.header?.origin !== 'subagent'

  /** 工具审批挂起：App 上点通知会直接弹审批卡。 */
  const notifyApproval = ({ id, toolName, sessionId, sessionTitle, timeoutMs, timeoutOutcome, ruleId, automation, risk, reason, trigger, grantScope }) => {
    if (typeof id === 'string' && id !== '') {
      if (approved.has(id)) return 0
      approved.add(id)
      pruneSet(approved)
    }
    const name = typeof toolName === 'string' && toolName !== '' ? toolName : '工具调用'
    // 自动化运行的审批卡要能看出「谁触发的」，否则用户无法判断该不该放行。
    const automated = automation === true
    const source = automated && typeof ruleId === 'string' && ruleId !== '' ? `规则 ${truncate(ruleId, 60)} ` : ''
    const title = automated
      ? `自动运行审批：${source}请求使用 ${truncate(name, 40)}`
      : typeof sessionTitle === 'string' && sessionTitle !== ''
        ? `审批：${truncate(sessionTitle, 40)} 请求使用 ${truncate(name, 40)}`
        : `审批：请求使用 ${truncate(name, 40)}`
    // C-1c：预告文案按 C1 timeoutOutcome 区分两种倒计时结局；
    // 审批卡内文案由 Web 端按请求对象里的 timeoutOutcome 处理，这里只管系统通知。
    const base = timeoutOutcome === 'reject'
      ? '有工具调用正在等待你审批，点开手机上的 DSH 连接即可处理（超时未处理将自动拒绝）。'
      : '有工具调用正在等待你审批，点开手机上的 DSH 连接即可处理（超时未处理将按仅本次自动放行）。'
    const riskText = risk === 'write'
      ? '风险：写入操作。'
      : risk === 'c3'
        ? '风险：高危操作。'
        : ''
    const reasonText = typeof reason === 'string' && reason !== '' ? `原因：${truncate(reason, 80)}。` : ''
    // 触发来源摘要只用事件类型、包名、状态等元数据，绝不带通知正文。
    const triggerText = typeof trigger === 'string' && trigger !== '' ? `触发：${truncate(trigger, 80)}。` : ''
    // 自动化审批卡展示授权范围（有效期 / 工具清单摘要），用户不用翻规则就能判断边界。
    const grantText = typeof grantScope === 'string' && grantScope !== '' ? `授权范围：${truncate(grantScope, 100)}。` : ''
    const body = `${riskText}${reasonText}${triggerText}${grantText}${base}`
    return deliver({
      kind: 'approval',
      title,
      body,
      sessionId,
      approvalId: id,
      notificationId: sessionNotificationId(sessionId ?? id),
      ongoing: true,
      timeoutMs,
    })
  }

  /** 宿主事件观察者（session/event, global）。 */
  const handle = (session, event) => {
    if (typeof send !== 'function') return
    if (!isRootSession(session)) return
    const sessionId = session.id
    if (event?.type === 'session/title') {
      const title = event.data?.title
      if (typeof title === 'string' && title !== '') {
        titles.set(sessionId, title)
        pruneMap(titles)
      }
      return
    }
    if (event?.type === 'tool/call') {
      if (event.data?.name !== 'ask_user_question') return
      const callId = typeof event.data?.callId === 'string' && event.data.callId !== '' ? event.data.callId : undefined
      if (callId !== undefined) {
        if (asked.has(callId)) return
        asked.add(callId)
        pruneSet(asked)
      }
      let body = 'DSH 需要你的回答才能继续，点开手机上的 DSH 连接即可回复。'
      try {
        // 提问文案（含选项列表）就地拼装，读依赖失败时退回通用文案。
        const raw = event.data?.arguments
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
        const first = Array.isArray(parsed?.questions) ? parsed.questions[0] : undefined
        const question = typeof first?.question === 'string' ? first.question.trim() : ''
        if (question !== '') body = `需要你的回答：${question}`
        const options = Array.isArray(first?.options) ? first.options.map((option) => option?.label).filter((label) => typeof label === 'string' && label !== '') : []
        if (options.length > 0) body += `\n选项：${options.slice(0, 5).join(' / ')}`
      } catch {
        /* 参数解析失败不该阻断提醒 */
      }
      deliver({
        kind: 'clarify',
        title: `需要你的澄清${where(session)}`,
        body,
        sessionId,
        notificationId: sessionNotificationId(sessionId),
        ongoing: true,
        timeoutMs: 120_000,
      })
      return
    }
    if (event?.type !== 'turn/end') return
    const turn = event.data?.turn
    const reasonKind = event.data?.reason?.kind ?? 'completed'
    const key = `${sessionId}\u0000${turn}`
    if (finished.has(key)) return
    finished.add(key)
    pruneSet(finished)
    const done = reasonKind === 'completed'
    deliver({
      kind: 'session',
      title: done ? `任务完成${where(session)}` : `任务结束${where(session)}`,
      body: done
        ? `第 ${turn} 轮已完成，点开手机上的 DSH 连接即可查看结果。`
        : `第 ${turn} 轮${reasonKind === 'error' ? '出错' : reasonKind === 'aborted' ? '已中止' : `结束（${reasonKind}）`}，点开查看详情。`,
      sessionId,
      notificationId: sessionNotificationId(sessionId),
    })
  }

  return {
    handle,
    notifyApproval,
    notificationIdOf: sessionNotificationId,
    dispose() {
      finished.clear()
      asked.clear()
      approved.clear()
      titles.clear()
    },
  }
}
