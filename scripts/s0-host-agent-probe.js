// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * S0/S2 宿主能力探针（里程碑 0 spike，只读诊断，不是产品代码）。
 *
 * 目的：在没有真实结论之前，不假定宿主 API 的语义。探针只做三件事：
 * 1. 打印当前宿主提供的 agents/tools 相关服务形状（方法名、是否函数）；
 * 2. 在显式开启时创建一次独立 agent，问一句无副作用的问题，记录工具清单；
 * 3. 把结果写成 JSON 报告，供 S0 评审使用。
 *
 * 安全约束（探针自己也要守）：
 * - 默认不创建 agent（config.runAgent 必须显式 true），避免加载即花钱；
 * - 不调用任何设备、文件写、shell 工具；
 * - 任何 API 形状不符只记录错误，绝不抛异常拖垮宿主。
 *
 * 用法见 docs/design/S0-S2-SPIKE.md。本文件尚未在真实 profile 中执行验证。
 */

export const name = 's0-host-agent-probe'

// 声明依赖让宿主在服务未就绪时不加载探针；不注入 tools 时也能只观察 agents。
export const inject = { optional: ['agents', 'tools'] }

const PROBE_PROMPT = 'This is a capability probe. Reply with the single word: ready'

const shapeOf = (value) => {
  if (value === null || value === undefined) return { present: false }
  const methods = {}
  for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(value) ?? {})) {
    if (key === 'constructor') continue
    methods[key] = typeof value[key]
  }
  return { present: true, type: typeof value, methods }
}

export function apply(ctx, config = {}) {
  const log = (message) => ctx.logger?.info?.(`[s0-probe] ${message}`) ?? console.info(`[s0-probe] ${message}`)
  const report = {
    at: new Date().toISOString(),
    hostKeys: Object.keys(ctx).filter((key) => /agent|tool|approval|session|llm/i.test(key)),
    agents: shapeOf(ctx.agents),
    tools: shapeOf(ctx.tools),
    restrictions: typeof ctx.tools?.restrict === 'function' ? 'restrict-available' : 'restrict-unavailable',
    guards: typeof ctx.tools?.guard === 'function' ? 'guard-available' : 'guard-unavailable',
    agentRun: null,
  }

  log(`services: ${JSON.stringify({ agents: report.agents.present, tools: report.tools.present, ...{ restrict: report.restrictions, guard: report.guards } })}`)

  if (config.runAgent === true && typeof ctx.agents?.create === 'function') {
    // 独立会话：探针自己创建并销毁，绝不塞进用户主会话。
    const sessionId = `s0-probe-${Date.now()}`
    void (async () => {
      const started = Date.now()
      let handle = null
      try {
        handle = await ctx.agents.create({
          sessionId,
          agentOptions: config.agentOptions ?? {},
        })
        const visibleTools = typeof ctx.tools?.getAll === 'function' ? ctx.tools.getAll(handle.agent).map((tool) => tool.name ?? String(tool)) : null
        await handle.agent.followup({ content: [{ type: 'text', text: PROBE_PROMPT }], source: { kind: 's0-probe' } })
        await handle.agent.whenIdle()
        report.agentRun = { ok: true, sessionId, latencyMs: Date.now() - started, visibleTools }
        log(`agent run ok: ${sessionId} (${report.agentRun.latencyMs}ms, tools=${visibleTools === null ? 'unknown' : visibleTools.length})`)
      } catch (error) {
        report.agentRun = { ok: false, sessionId, error: error?.message ?? String(error) }
        log(`agent run failed: ${report.agentRun.error}`)
      } finally {
        try {
          await handle?.dispose()
        } catch (error) {
          log(`dispose failed: ${error?.message ?? error}`)
        }
        log(`report: ${JSON.stringify(report)}`)
        if (typeof config.reportPath === 'string' && config.reportPath !== '') {
          // 探针报告落到用户指定路径；失败不影响宿主。
          void import('node:fs/promises')
            .then((fs) => fs.writeFile(config.reportPath, JSON.stringify(report, null, 2), 'utf8'))
            .catch((error) => log(`write report failed: ${error?.message ?? error}`))
        }
      }
    })()
  } else {
    log(`read-only probe: ${JSON.stringify(report)}`)
  }
}
