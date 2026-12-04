// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * skill_run — Skill 目录与确定性重放入口。
 *
 * action=list  返回已验证 Skill 的 Description/版本/匹配指纹，供模型判断“是否选它”。
 * action=run   只按 skillId 加载并原样重放 plan；不调用模型、不做路由、不改写步骤。
 * action=migrate/promote 为显式管理动作，均由本机文件完成。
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

const render = (_args, value) => [{ type: 'text', text: value?.summary ?? JSON.stringify(value) }]

export function registerSkillTool(ctx, { skillStore, skillRunner, appMemory, log } = {}) {
  const tools = resolveTools(ctx)
  if (tools === null) return null
  if (!skillStore || !skillRunner) return null

  const definition = {
    name: 'skill_run',
    description:
      'Manage phone-operation Skills. action=list returns verified Skill descriptions and fingerprints. action=run requires live package/fingerprint/preconditions and atomically re-verifies them on the device immediately before the recorded steps; caller context is not proof of the device page. action=migrate converts one verified Recipe into a candidate Skill; action=promote explicitly verifies a candidate Skill. Variables carry runtime input text, never stored in the Skill file.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'run', 'migrate', 'promote'] },
        skillId: { type: 'string' },
        version: { type: 'number' },
        contentHash: { type: 'string' },
        deviceId: { type: 'string', description: 'The exact paired phone this replay is bound to; verified replay never falls back to another device.' },
        variables: { type: 'object', additionalProperties: true },
        context: {
          type: 'object',
          additionalProperties: false,
          properties: {
            packageName: { type: 'string' },
            fingerprint: { type: 'string' },
            version: { type: 'string' },
            contentHash: { type: 'string' },
            preconditions: { type: 'object', additionalProperties: true },
          },
        },
        recipeId: { type: 'string' },
        description: { type: 'string' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, summary: { type: 'string' } } },
      render,
    },
    execute: async (args, exec) => {
      const action = args?.action
      if (action === 'list') {
        const skills = await skillStore.listRunnable()
        return {
          ok: true,
          skills: skills.map((skill) => ({
            id: skill.id,
            version: skill.version,
            description: skill.description,
            package: skill.package,
            fingerprint: skill.pageSignature.fingerprint,
            variables: skill.variables.map((item) => item.name),
          })),
          summary: `${skills.length} verified skill(s)`,
        }
      }
      if (action === 'migrate') {
        if (!appMemory) return { ok: false, error: 'app-memory unavailable', summary: 'AppMemory 不可用' }
        const recipes = await appMemory.listAll()
        const recipe = recipes.find((item) => item && item.id === args?.recipeId)
        if (!recipe) return { ok: false, error: 'recipe-not-found', summary: `未找到配方 ${args?.recipeId ?? ''}` }
        const { skillFromRecipe } = await import('./skill-migration.js')
        const migrated = skillFromRecipe(recipe, { description: args?.description, id: args?.skillId })
        if (!migrated.ok) return { ok: false, error: migrated.error, summary: `迁移失败：${migrated.error}` }
        const saved = await skillStore.save(migrated.skill)
        return { ok: saved.ok, skillId: saved.skill?.id, summary: saved.ok ? `已生成候选 Skill ${saved.skill.id}，须显式 promote` : '保存失败' }
      }
      if (action === 'promote') {
        const result = await skillStore.setStatus(args?.skillId, 'verified')
        return { ok: result.ok, error: result.error, summary: result.ok ? `Skill ${args?.skillId} 已验证` : `提升失败：${result.error}` }
      }
      if (action === 'run') {
        const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id ?? ''
        const result = await skillRunner.run({
          skillId: args?.skillId,
          version: args?.version,
          contentHash: args?.contentHash,
          variables: args?.variables ?? {},
          context: args?.context ?? {},
          sessionId,
          deviceId: args?.deviceId ?? null,
        })
        return {
          ok: result.status === 'ok',
          ...result,
          summary: result.status === 'ok'
            ? `Skill ${result.skillId}@${result.skillVersion} 确定性重放完成`
            : `Skill 重放失败：${result.error?.message ?? result.error?.code ?? 'unknown'}`,
        }
      }
      return { ok: false, error: 'unknown-action', summary: '未知动作' }
    },
  }

  try {
    const dispose = tools.register.call(tools, definition)
    log?.('[skill-run] agent tool registered')
    return () => { try { dispose?.() } catch { /* noop */ } }
  } catch (error) {
    log?.(`[skill-run] agent tool registration skipped: ${error?.message ?? error}`)
    return null
  }
}
