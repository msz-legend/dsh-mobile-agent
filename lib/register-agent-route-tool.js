/**
 * agent_route 工具注册：让会话中的 Agent 按任务文本查询路由表选人。
 * 与 registerPhoneProfileTool 同款降级：tools 注册表缺失时静默跳过，不阻塞插件加载。
 */
function resolveTools(ctx) {
  if (ctx === null || ctx === undefined) return null
  let tools
  try { tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined } catch { tools = undefined }
  if (tools === undefined || tools === null) {
    try { tools = ctx.tools } catch { tools = undefined }
  }
  if (tools === undefined || tools === null || typeof tools.register !== 'function') return null
  return tools
}

export function registerAgentRouteTool(ctx, router, log) {
  const tools = resolveTools(ctx)
  if (tools === null) return null
  const register = tools.register
  if (typeof register !== 'function') return null
  try {
    const definition = {
      name: 'agent_route',
      description:
        'Look up the sub-agent routing table for a task: returns which collaborator agent (DSH subagent / Claude Code / Codex / OpenCode / pi / Hermes / Cospan, plus custom entries) should handle this kind of task, its preferred pick and fallback. Read-only; call before delegating work when several collaborators are available.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task: { type: 'string', description: 'The task text to route (used for keyword matching).' },
        },
        required: ['task'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            agent: { type: 'string' },
            fallback: { type: 'string' },
            summary: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: typeof value?.summary === 'string' ? value.summary : JSON.stringify(value) }],
      },
      execute: async (args) => {
        const result = router.route(String(args?.task ?? ''))
        const summary = result.agent === null
          ? '路由表没有可用 Agent（全部停用且无兜底）。'
          : `路由：${result.matched.label} → 首选 ${result.agent.name}${result.fallback ? `（备选 ${result.fallback.name}）` : ''}\n${result.matched.note === '' ? '' : `提示：${result.matched.note}\n`}${router.describe()}`
        return {
          agent: result.agent?.id ?? '',
          fallback: result.fallback?.id ?? '',
          summary,
        }
      },
    }
    const dispose = register.call(tools, definition)
    let section
    try {
      const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
      if (typeof systemPrompt?.section === 'function') {
        section = systemPrompt.section({
          name: 'dsh-mobile-bridge-agent-route',
          order: 112,
          text: 'Before delegating work to a collaborator agent, call agent_route with the task text to pick the right one.',
        })
      }
    } catch { /* prompt section is optional */ }
    return () => {
      try { dispose?.() } catch { /* noop */ }
      try { section?.() } catch { /* noop */ }
    }
  } catch (error) {
    log?.(`[agent-router] agent_route tool registration skipped: ${error?.message ?? error}`)
    return null
  }
}
