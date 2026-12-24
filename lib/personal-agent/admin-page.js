/**
 * Personal Agent 管理台：一个不依赖构建、只调用本机 JSON 端点的单页。
 * 只在 loopback 上提供；页面不做任何外部资源请求（CSP 也只允许自身与内联样式）。
 */
export function adminPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="content-security-policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'">
<title>Personal Agent 管理台</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; margin: 0 auto; max-width: 1100px; padding: 16px; }
  h1 { font-size: 20px; }
  h2 { font-size: 15px; margin: 0 0 8px; }
  section { border: 1px solid #8884; border-radius: 10px; padding: 12px 16px; margin: 12px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid #8883; vertical-align: top; }
  code { font-size: 12px; word-break: break-all; }
  button { margin: 2px; }
  .muted { opacity: .7; font-size: 12px; }
  .bad { color: #c33; }
  .ok { color: #2a7; }
</style>
</head>
<body>
<h1>Personal Agent 管理台</h1>
<p class="muted">只在本机 loopback 上提供；每 15 秒刷新一次。数据来自 /personal-agent/*.json 端点。</p>

<section>
  <h2>健康</h2>
  <div id="health" class="muted">加载中…</div>
  <div style="margin-top: 8px"><button id="kill" type="button">切换 kill switch</button></div>
</section>

<section>
  <h2>指标</h2>
  <div id="metrics" class="muted">加载中…</div>
  <div id="metrics-rules" class="muted"></div>
</section>

<section>
  <h2>成本与诊断导出</h2>
  <div id="costs" class="muted">加载中…</div>
  <p class="muted">未配置牌价时不估算费用；配置 DSH_PERSONAL_AGENT_MODEL_PRICING（美元/百万 token）后按模型与规则汇总。</p>
  <p><a href="diagnostics.json" download>下载脱敏诊断包</a> ｜ <a href="audit.json?limit=200" download>审计链</a> ｜ <a href="mcp.json" download>MCP 状态</a></p>
</section>

<section>
  <h2>权限与健康自检</h2>
  <div id="permission-guide" class="muted">加载中…</div>
  <div id="source-permissions" class="muted"></div>
  <div id="connectors" class="muted"></div>
  <ol class="muted">
    <li>通知使用权：系统设置 → 通知 → 通知使用权 → 开启 DSH Mobile Bridge（默认只上报元数据，正文需包名白名单）。</li>
    <li>无障碍服务：系统设置 → 无障碍 → 已下载服务 → 开启 DSH Mobile Bridge（用于前台应用与屏幕状态）。</li>
    <li>电池优化：把 DSH Mobile Bridge 加入白名单，避免后台被冻结导致事件断线。</li>
    <li>在手机端「个人智能体」页可查看通知使用权与 WebSocket 状态，并直接审批/取消运行。</li>
  </ol>
</section>

<section>
  <h2>规则</h2>
  <div id="rules" class="muted">加载中…</div>
  <div id="rule-revisions" class="muted"></div>
</section>

<section>
  <h2>新建或编辑规则</h2>
  <p class="muted">粘贴规则 JSON（字段同 PRD 规则 v2：trigger、conditions、action）。</p>
  <textarea id="rule-json" rows="8" style="width: 100%; font-family: ui-monospace, monospace" placeholder='{"name":"示例","trigger":{"event":"notification_posted"},"action":{"type":"notify"}}'></textarea>
  <p class="muted">试运行用的事件 JSON（只读判定，不执行、不通知、不写状态）。</p>
  <textarea id="rule-event" rows="3" style="width: 100%; font-family: ui-monospace, monospace" placeholder='{"event":"notification_posted","packageName":"com.example","state":"posted"}'></textarea>
  <div class="row" style="margin-top: 8px">
    <button id="validate-rule" type="button">校验</button>
    <button id="save-rule" type="button">保存</button>
    <button id="preview-rule" type="button">试运行</button>
  </div>
  <pre id="rule-result" class="muted"></pre>
</section>

<section>
  <h2>最近运行</h2>
  <div id="runs" class="muted">加载中…</div>
  <pre id="run-detail" class="muted"></pre>
  <button type="button" id="run-cancel" hidden>取消该运行</button>
</section>

<section>
  <h2>反馈候选草稿</h2>
  <div id="drafts" class="muted">加载中…</div>
  <p class="muted">对运行点「以后都这样」会生成候选规则草稿；默认 shadow 且停用，需在此确认应用后才进入规则库。</p>
</section>

<section>
  <h2>待审批</h2>
  <div id="approvals" class="muted">加载中…</div>
</section>

<section>
  <h2>收件箱</h2>
  <div id="inbox" class="muted">加载中…</div>
</section>

<section>
  <h2>记忆</h2>
  <div id="memory" class="muted">加载中…</div>
  <p class="muted">显式写入的资料可按「来源/置信度」查看与修改；含凭据的值会自动收紧为 sensitive 且不注入模型上下文。</p>
  <div class="row">
    <label>键 <input id="memory-key" type="text" placeholder="profile:称呼"></label>
    <label>值 <input id="memory-value" type="text" placeholder="例如：叫我小林"></label>
    <label>敏感级 <select id="memory-sensitivity"><option value="metadata">metadata</option><option value="content">content</option><option value="sensitive">sensitive</option></select></label>
    <button type="button" id="memory-save">写入</button>
  </div>
</section>

<section>
  <h2>技能</h2>
  <div id="skills" class="muted">加载中…</div>
  <div class="row">
    <input id="learn-package" placeholder="演示应用包名，如 com.huawei.appmarket">
    <input id="learn-intent" placeholder="意图（可选，作为技能名）">
  </div>
  <div class="row">
    <textarea id="learn-events" rows="3" placeholder='演示步骤 JSON 数组，如 [{"cap":"launch_app","args":{"package":"com.huawei.appmarket"}}]'></textarea>
    <button type="button" id="learn-save">从演示学习</button>
    <span id="learn-msg" class="muted"></span>
  </div>
</section>

<section>
  <h2>死信队列</h2>
  <div id="dead" class="muted">加载中…</div>
</section>

<section>
  <h2>最近决策</h2>
  <div id="decisions" class="muted">加载中…</div>
</section>

<section>
  <h2>决策解释与活动时间线</h2>
  <div class="row">
    <label>规则 <input id="timeline-rule" type="text" placeholder="规则 id"></label>
    <label>结果 <select id="timeline-outcome"><option value="">全部</option><option value="executed">执行</option><option value="notified">通知</option><option value="blocked">拦截</option><option value="shadow">影子</option><option value="skipped">跳过</option></select></label>
    <label>起始日期 <input id="timeline-since" type="date"></label>
    <button type="button" id="timeline-filter">筛选</button>
  </div>
  <div id="timeline" class="muted">加载中…</div>
</section>

<section>
  <h2>最近事件</h2>
  <div id="events" class="muted">加载中…</div>
</section>

<script>
  const base = '/personal-agent'
  const $ = (id) => document.getElementById(id)
  const esc = (v) => String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const get = async (p) => (await fetch(base + p)).json()
  const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
  const list = (data, key) => (data && Array.isArray(data[key]) ? data[key] : Array.isArray(data) ? data : [])
  const table = (headers, rows) => rows.length === 0
    ? '<span class="muted">暂无</span>'
    : '<table><thead><tr>' + headers.map((h) => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table>'

  let killSwitch = false
  $('kill').addEventListener('click', async () => {
    const out = await post('/kill-switch', { enabled: !killSwitch })
    if (out && out.ok === false) $('health').textContent = '切换失败：' + (out.error || 'unknown')
    await refresh()
  })
  $('timeline-filter').addEventListener('click', () => void refreshTimeline())
  $('memory-save').addEventListener('click', async () => {
    const key = $('memory-key').value.trim()
    const value = $('memory-value').value
    if (!key || !value) return
    const out = await post('/memory', { key, value, sensitivity: $('memory-sensitivity').value })
    if (out && out.ok === false) $('memory').textContent = '写入失败：' + (out.error || 'unknown')
    else {
      $('memory-key').value = ''
      $('memory-value').value = ''
    }
    await refresh()
  })
  $('learn-save').addEventListener('click', async () => {
    let events
    try {
      events = JSON.parse($('learn-events').value)
    } catch {
      $('learn-msg').textContent = '步骤 JSON 无法解析'
      return
    }
    const out = await post('/skills/learn', {
      package: $('learn-package').value.trim(),
      intent: $('learn-intent').value.trim(),
      events,
    })
    $('learn-msg').textContent = out && out.ok
      ? '已保存为候选技能，验证后方可被自动化引用'
      : '学习失败：' + ((out && out.error) || 'unknown')
    await refresh()
  })
  const refreshTimeline = async () => {
    const params = new URLSearchParams({ limit: '50' })
    const ruleId = $('timeline-rule').value.trim()
    const outcome = $('timeline-outcome').value
    const since = $('timeline-since').value
    if (ruleId) params.set('ruleId', ruleId)
    if (outcome) params.set('outcome', outcome)
    if (since) {
      const at = Date.parse(since + 'T00:00:00')
      if (Number.isFinite(at)) params.set('since', String(at))
    }
    const decisions = list(await get('/decisions.json?' + params.toString()), 'decisions')
    const runs = list(await get('/runs.json?limit=50'), 'runs')
    const entries = [
      ...decisions.map((d) => ({ at: d.at, kind: '决策', label: d.ruleId + ' → ' + d.outcome, detail: [d.reason, d.mode, d.sourceId, d.eventId].filter(Boolean).join(' / ') })),
      ...runs.map((r) => ({ at: r.startedAt, kind: '运行', label: (r.ruleId || '-') + ' → ' + (r.status || '-'), detail: ['traceId=' + (r.traceId || '-'), r.model || '', r.error || ''].filter(Boolean).join(' / ') })),
    ].filter((e) => !ruleId || e.label.includes(ruleId)).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 50)
    $('timeline').innerHTML = table(['时间', '类型', '摘要', '解释'], entries.map((e) => [
      esc(e.at ? new Date(e.at).toLocaleString() : ''),
      esc(e.kind),
      esc(e.label),
      esc(e.detail),
    ]))
  }

  const bindRules = () => {
    document.querySelectorAll('[data-rule]').forEach((el) => {
      el.addEventListener('change', async () => {
        await post('/rules/toggle', { ruleId: el.dataset.rule, enabled: el.checked })
        await refresh()
      })
    })
    document.querySelectorAll('[data-rule-delete]').forEach((el) => {
      el.addEventListener('click', async () => {
        if (!confirm('删除规则 ' + el.dataset.ruleDelete + '？')) return
        await post('/rules/delete', { ruleId: el.dataset.ruleDelete })
        await refresh()
      })
    })
    document.querySelectorAll('[data-rule-revisions]').forEach((el) => {
      el.addEventListener('click', async () => {
        const ruleId = el.dataset.ruleRevisions
        const out = await get('/rules/revisions?ruleId=' + encodeURIComponent(ruleId))
        const revisions = out.revisions || []
        $('rule-revisions').innerHTML = table(['版本', '规则', '时间', '操作'], revisions.map((r) => [
          esc(r.version),
          esc(r.rule ? r.rule.name || r.rule.id : '-'),
          esc(r.at ? new Date(r.at).toLocaleString() : ''),
          '<button type="button" data-rule-rollback="' + esc(ruleId) + '" data-version="' + esc(r.version) + '">回滚</button>',
        ]))
        bindRuleRollbacks()
      })
    })
  }
  const bindRuleRollbacks = () => {
    document.querySelectorAll('[data-rule-rollback]').forEach((el) => {
      el.addEventListener('click', async () => {
        if (!confirm('回滚到版本 ' + el.dataset.version + '？')) return
        const out = await post('/rules/rollback', { ruleId: el.dataset.ruleRollback, version: Number(el.dataset.version) })
        $('rule-revisions').textContent = out.ok === false ? '回滚失败：' + (out.error || 'unknown') : '已回滚到版本 ' + el.dataset.version
        await refresh()
      })
    })
  }
  const bindInbox = () => {
    document.querySelectorAll('[data-inbox]').forEach((el) => {
      el.addEventListener('click', async () => {
        await post(el.dataset.act === 'read' ? '/inbox/read' : '/inbox/dismiss', { id: el.dataset.inbox })
        await refresh()
      })
    })
  }
  const bindDead = () => {
    document.querySelectorAll('[data-dead]').forEach((el) => {
      el.addEventListener('click', async () => {
        await post('/dead-letters/replay', { id: Number(el.dataset.dead) })
        await refresh()
      })
    })
  }
  const bindMemory = () => {
    document.querySelectorAll('[data-memory]').forEach((el) => {
      el.addEventListener('click', async () => {
        if (!confirm('删除记忆 ' + el.dataset.memory + '？')) return
        await post('/memory/delete', { key: el.dataset.memory })
        await refresh()
      })
    })
  }
  const bindSkills = () => {
    document.querySelectorAll('[data-skill]').forEach((el) => {
      el.addEventListener('change', async () => {
        await post('/skills/enable', { id: el.dataset.skill, enabled: el.checked })
        await refresh()
      })
    })
    document.querySelectorAll('[data-skill-promote]').forEach((el) => {
      el.addEventListener('click', async () => {
        if (!confirm('把技能 ' + el.dataset.skillPromote + ' 标记为已验证？')) return
        await post('/skills/promote', { id: el.dataset.skillPromote })
        await refresh()
      })
    })
    document.querySelectorAll('[data-skill-delete]').forEach((el) => {
      el.addEventListener('click', async () => {
        if (!confirm('删除技能 ' + el.dataset.skillDelete + '？')) return
        await post('/skills/delete', { id: el.dataset.skillDelete })
        await refresh()
      })
    })
  }
  const bindApprovals = () => {
    document.querySelectorAll('[data-approval]').forEach((el) => {
      el.addEventListener('click', async () => {
        if (!confirm('取消待审批 #' + el.dataset.approval + '？')) return
        await post('/approvals/cancel', { id: Number(el.dataset.approval) })
        await refresh()
      })
    })
  }
  const bindRunDetails = () => {
    document.querySelectorAll('[data-feedback]').forEach((el) => {
      el.addEventListener('click', async () => {
        await post('/feedback', { runId: el.dataset.feedback, verdict: el.dataset.verdict })
        await refresh()
      })
    })
    document.querySelectorAll('[data-run-detail]').forEach((el) => {
      el.addEventListener('click', async () => {
        const runId = el.dataset.runDetail
        const detail = await get('/runs/' + encodeURIComponent(runId) + '.json')
        $('run-detail').textContent = renderRunDetail(detail)
        const status = detail?.run?.status
        const cancellable = status === 'queued' || status === 'running' || status === 'waiting_approval'
        $('run-cancel').hidden = !cancellable
        $('run-cancel').dataset.runId = cancellable ? runId : ''
      })
    })
    $('run-cancel').addEventListener('click', async () => {
      const runId = $('run-cancel').dataset.runId
      if (!runId) return
      await post('/runs/cancel', { runId })
      $('run-cancel').hidden = true
    $('run-cancel').dataset.runId = ''
  })
  const bindDrafts = () => {
    document.querySelectorAll('[data-draft-apply]').forEach((el) => {
      el.addEventListener('click', async () => {
        if (!confirm('应用候选草稿 ' + el.dataset.draftApply + '？（加入规则库但保持停用与 shadow）')) return
        await post('/feedback/drafts/apply', { id: el.dataset.draftApply })
        await refresh()
      })
    })
  }
  }

  // 运行详情按时间线展示：每步一行，带与上一步的间隔，长细节截断。
  const summarizeStep = (detail) => {
    if (detail === null || detail === undefined) return ''
    const keys = ['action', 'tool', 'cap', 'idempotencyKey', 'reason', 'ok', 'error', 'status']
    const parts = []
    for (const key of keys) if (detail[key] !== undefined) parts.push(key + '=' + detail[key])
    const text = parts.length > 0 ? parts.join(' ') : JSON.stringify(detail)
    return text.length > 100 ? text.slice(0, 100) + '…' : text
  }
  const renderRunDetail = (detail) => {
    const run = detail.run ?? {}
    const steps = detail.steps ?? []
    const lines = [
      '运行 ' + (run.runId ?? '-') + '  状态 ' + (run.status ?? '-') + '  规则 ' + (run.ruleId ?? '-') + '  模式 ' + (run.mode ?? '-'),
      '模型 ' + (run.provider ?? '-') + '/' + (run.model ?? '-') + '  token 入 ' + (run.inputTokens ?? 0) +
        ' 出 ' + (run.outputTokens ?? 0) + '  延迟 ' + (run.latencyMs ?? '-') + 'ms',
      '',
    ]
    let previous = null
    for (const step of steps) {
      const delta = previous === null || step.at === undefined ? '' : ' +' + (step.at - previous) + 'ms'
      if (step.at !== undefined) previous = step.at
      lines.push('#' + step.seq + ' ' + step.kind + ' ' + (step.at === undefined ? '' : new Date(step.at).toLocaleTimeString()) + delta + '  ' + summarizeStep(step.detail))
    }
    return lines.join('\\n')
  }

  const readRuleJson = () => {
    try {
      return { ok: true, rule: JSON.parse($('rule-json').value) }
    } catch (error) {
      $('rule-result').textContent = 'JSON 解析失败：' + error.message
      return { ok: false }
    }
  }
  $('validate-rule').addEventListener('click', async () => {
    const input = readRuleJson()
    if (!input.ok) return
    const out = await post('/rules/validate', input.rule)
    $('rule-result').textContent = JSON.stringify(out, null, 2)
  })
  $('save-rule').addEventListener('click', async () => {
    const input = readRuleJson()
    if (!input.ok) return
    const out = await post('/rules', { rule: input.rule })
    $('rule-result').textContent = JSON.stringify(out, null, 2)
    if (out && out.ok !== false) await refresh()
  })
  $('preview-rule').addEventListener('click', async () => {
    const input = readRuleJson()
    if (!input.ok) return
    let event
    const rawEvent = $('rule-event').value.trim()
    if (rawEvent !== '') {
      try {
        event = JSON.parse(rawEvent)
      } catch (error) {
        $('rule-result').textContent = '事件 JSON 解析失败：' + error.message
        return
      }
    }
    const out = await post('/rules/preview', { rule: input.rule, event })
    $('rule-result').textContent = JSON.stringify(out, null, 2)
  })

  async function refresh() {
    try {
      const health = (await get('/health.json')).health || {}
      killSwitch = health.killSwitch === true
      $('kill').textContent = killSwitch ? '关闭 kill switch' : '打开 kill switch'
      $('health').innerHTML =
        '状态：' + (health.ok ? '<span class="ok">正常</span>' : '<span class="bad">异常</span>') +
        ' ｜ kill switch：' + (killSwitch ? '开' : '关') +
        ' ｜ 待审批：' + (health.pendingApprovals || 0) +
        ' ｜ 未读收件：' + (health.inboxUnread || 0) +
        ' ｜ 队列：' + (health.queuedJobs || 0) +
        ' ｜ 运行中：' + (health.runningJobs || 0) +
        ' ｜ 死信：' + (health.deadJobs || 0) +
        ' ｜ 事件：' + (health.events || 0) +
        (health.calendar
          ? ' ｜ 日历：' + (health.calendar.ok ? '正常' : '异常') + (health.calendar.ingested ? '（' + health.calendar.ingested + ' 条新事件）' : '')
          : '')
        + (health.scheduler && health.scheduler.length ? ' ｜ 定时规则：' + health.scheduler.length : '')
        + (health.openBreakers && health.openBreakers.length ? ' ｜ 熔断规则：' + health.openBreakers.length : '')

      const config = (await get('/config.json')).config || {}
      $('health').innerHTML +=
        '<br><span class="muted">预算 ' + (config.dailyRunBudget ?? '-') + ' 次 / ' + (config.dailyTokenBudget ?? '-') + ' token' +
        ' ｜ 限流 ' + (config.rateLimitPerMinute ?? '-') + '/分' +
        ' ｜ webhook ' + (config.webhookEnabled ? '启用' : '关闭') +
        ' ｜ 免打扰 ' + (config.quietHours ? config.quietHours.from + '-' + config.quietHours.to : '关') +
        '</span>'

      const metrics = (await get('/metrics.json')).metrics || {}
      const percent = metrics.successRate === null || metrics.successRate === undefined
        ? '-'
        : Math.round(metrics.successRate * 100) + '%'
      $('metrics').innerHTML =
        '运行：' + (metrics.runs || 0) +
        ' ｜ 成功：' + (metrics.succeeded || 0) +
        ' ｜ 失败：' + (metrics.failed || 0) +
        ' ｜ 成功率：' + percent +
        ' ｜ p50/p95：' + (metrics.p50Ms || 0) + '/' + (metrics.p95Ms || 0) + ' ms' +
        ' ｜ 模型 p50/p95：' + (metrics.modelP50Ms || 0) + '/' + (metrics.modelP95Ms || 0) + ' ms' +
        ' ｜ token 入/出：' + (metrics.inputTokens || 0) + '/' + (metrics.outputTokens || 0)
      $('metrics-rules').innerHTML = table(['规则', '运行', '成功', '失败', '成功率'], Object.entries(metrics.byRule || {}).map(([key, value]) => [
        esc(key),
        esc(value.runs),
        esc(value.succeeded),
        esc(value.failed),
        esc(value.successRate === null || value.successRate === undefined ? '-' : Math.round(value.successRate * 100) + '%'),
      ]))

      const costs = (await get('/costs.json')).costs || {}
      $('costs').innerHTML = costs.pricingConfigured
        ? '估算费用：$' + esc(costs.totalUsd ?? 0) +
          ' ｜ 已定价运行：' + esc(costs.pricedRuns || 0) +
          ' ｜ 未定价运行：' + esc(costs.unpricedRuns || 0) +
          (costs.byModel && costs.byModel.length
            ? '<br>' + table(['模型', '运行', '估算费用 (USD)'], costs.byModel.map((item) => [
                esc(item.key), esc(item.runs), esc(item.costUsd),
              ]))
            : '')
        : '未配置模型牌价，当前不做费用估算（token 统计见上方指标）。'

      const permissionItems = [
        ['事件接收', (health.events || 0) > 0],
        ['WebSocket 在线', health.websocketOnline !== false],
        ['预算未耗尽', !(health.budget && health.budget.exceeded)],
        ['未触发 kill switch', health.killSwitch !== true],
        ['无熔断规则', !(health.openBreakers && health.openBreakers.length)],
      ]
      $('permission-guide').innerHTML = table(['自检项', '状态'], permissionItems.map(([name, passed]) => [
        esc(name),
        passed ? '<span class="ok">正常</span>' : '<span class="bad">需检查</span>',
      ]))

      const sources = (await get('/event-sources.json')).sources || []
      $('source-permissions').innerHTML = sources.length
        ? table(['来源', '状态', '所需授权'], sources.map((item) => [
            esc(item.id),
            item.enabled ? '<span class="ok">启用</span>' : '<span class="bad">关闭</span>',
            esc((item.requiredScopes || []).join(', ') || '无'),
          ]))
        : ''

      const connectors = (await get('/connectors.json')).connectors || []
      $('connectors').innerHTML = connectors.length
        ? table(['连接器', '能力', '范围', '风险', '凭据', '状态'], connectors.map((item) => [
            esc(item.id),
            esc((item.capabilities || []).join(', ')),
            esc((item.scopes || []).join(', ')),
            esc(item.risk === 'write' ? '写（需审批）' : '只读'),
            esc(item.credentials?.required ? (item.credentials.envVar || '需要') : '无'),
            esc(item.status || ''),
          ]))
        : ''

      const state = await get('/state.json')
      const rules = list(state, 'rules')
      $('rules').innerHTML = table(['启用', '规则', '模式', '触发', '动作', '操作'], rules.map((r) => [
        '<input type="checkbox" data-rule="' + esc(r.id) + '"' + (r.enabled === false ? '' : ' checked') + '>',
        esc(r.name || r.id),
        esc(r.mode === 'shadow' ? 'shadow（不执行）' : (r.mode || 'execute')),
        esc(JSON.stringify(r.trigger || {})),
        esc(r.action ? r.action.type : ''),
        '<button type="button" data-rule-revisions="' + esc(r.id) + '">历史</button> ' +
          '<button type="button" data-rule-delete="' + esc(r.id) + '">删除</button>',
      ]))
      bindRules()

      const runs = list(await get('/runs.json'), 'runs')
      const feedbackButtons = (runId) => ['useful', 'useless', 'always'].map((verdict) =>
        '<button type="button" data-feedback="' + esc(runId) + '" data-verdict="' + verdict + '">' +
          (verdict === 'useful' ? '有用' : verdict === 'useless' ? '无用' : '以后都这样') + '</button>').join(' ')
      $('runs').innerHTML = table(['运行', '规则', '状态', '模型', 'token', '错误', '操作', '反馈'], runs.slice(0, 20).map((r) => [
        '<code>' + esc(r.runId) + '</code>',
        esc(r.ruleId || ''),
        esc(r.status),
        esc([r.provider, r.model].filter(Boolean).join('/')),
        esc((r.inputTokens || 0) + '/' + (r.outputTokens || 0)),
        esc(r.errorCode || ''),
        '<button type="button" data-run-detail="' + esc(r.runId) + '">步骤</button>',
        feedbackButtons(r.runId),
      ]))
      bindRunDetails()

      const drafts = list(await get('/feedback/drafts.json?status=pending'), 'drafts')
      $('drafts').innerHTML = drafts.length === 0
        ? '<span class="muted">暂无</span>'
        : table(['草稿', '来源规则', '动作', '操作'], drafts.map((d) => [
          '<code>' + esc(d.id) + '</code>',
          esc(d.ruleId || ''),
          esc(d.draft?.action?.type || ''),
          '<button type="button" data-draft-apply="' + esc(d.id) + '">应用草稿</button>',
        ]))
      bindDrafts()

      const approvals = list(await get('/approvals.json?status=pending'), 'approvals')
      $('approvals').innerHTML = table(['动作', '风险', '运行', '步骤', '时间', '操作'], approvals.map((a) => [
        esc(a.action), esc(a.risk || '-'), '<code>' + esc(a.runId) + '</code>', esc(a.stepId), esc(new Date(a.requestedAt || 0).toLocaleString()),
        '<button type="button" data-approval="' + esc(a.id) + '">取消</button>',
      ]))
      bindApprovals()

      const inbox = list(await get('/inbox.json'), 'items')
      $('inbox').innerHTML = inbox.length === 0
        ? '<span class="muted">暂无</span>'
        : '<ul>' + inbox.map((item) => '<li><strong>' + esc(item.title || item.kind) + '</strong> ' + esc(item.body) +
          ' <button type="button" data-inbox="' + esc(item.id) + '" data-act="read">已读</button>' +
          ' <button type="button" data-inbox="' + esc(item.id) + '" data-act="dismiss">丢弃</button></li>').join('') + '</ul>'
      bindInbox()

      const memories = list(await get('/memory.json'), 'memories')
      $('memory').innerHTML = memories.length === 0
        ? '<span class="muted">暂无</span>'
        : table(['键', '值', '来源', '置信度', '敏感级', '更新', '操作'], memories.map((m) => [
          '<code>' + esc(m.key) + '</code>',
          esc(String(m.value === undefined || m.value === null ? '' : m.value).slice(0, 80)),
          esc(m.source || ''),
          esc(m.confidence === undefined || m.confidence === null ? '-' : m.confidence),
          esc(m.sensitivity || ''),
          esc(m.updatedAt ? new Date(m.updatedAt).toLocaleString() : ''),
          '<button type="button" data-memory="' + esc(m.key) + '">删除</button>',
        ]))
      bindMemory()

      const skills = list(await get('/skills.json'), 'skills')
      $('skills').innerHTML = table(['启用', '技能', '状态', '版本', '操作'], skills.map((sk) => [
        '<input type="checkbox" data-skill="' + esc(sk.id) + '"' + (sk.enabled === false ? '' : ' checked') + '>',
        esc(sk.name || sk.id),
        esc(sk.status),
        esc(sk.version),
        (sk.status === 'verified' ? '' : '<button type="button" data-skill-promote="' + esc(sk.id) + '">验证</button> ') +
          '<button type="button" data-skill-delete="' + esc(sk.id) + '">删除</button>',
      ]))
      bindSkills()

      const dead = list(await get('/dead-letters.json'), 'jobs')
      $('dead').innerHTML = table(['任务', '类型', '尝试', '最后错误', '操作'], dead.map((j) => [
        '<code>' + esc(j.id) + '</code>',
        esc(j.jobType),
        esc(j.attempts),
        esc(j.lastError || ''),
        '<button type="button" data-dead="' + esc(j.id) + '">重放</button>',
      ]))
      bindDead()

      const decisions = Array.isArray(state.decisions) ? state.decisions : []
      $('decisions').innerHTML = table(['规则', '结果', '原因', '模式', '时间'], decisions.slice(0, 20).map((d) => [
        esc(d.ruleId),
        esc(d.outcome),
        esc(d.reason || ''),
        esc(d.mode || ''),
        esc(d.at ? new Date(d.at).toLocaleTimeString() : ''),
      ]))

      // 最近事件来自持久层（/events.json），不是内存里的最后几条。
      const events = list(await get('/events.json?limit=10'), 'events')
      $('events').innerHTML = table(['时间', '类型', '来源', '隐私'], events.map((e) => [
        esc(e.receivedAt ? new Date(e.receivedAt).toLocaleString() : ''),
        esc(e.event),
        '<code>' + esc(e.sourceId) + '</code>',
        esc(e.privacyClass || '-'),
      ]))
      await refreshTimeline()
    } catch (error) {
      $('health').textContent = '刷新失败：' + error
    }
  }

  refresh()
  setInterval(refresh, 15000)
</script>
</body>
</html>`
}
