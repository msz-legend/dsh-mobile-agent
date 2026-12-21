/**
 * Agent 路由表：任务类型 → 首选/备选 Agent。
 *
 * 目标：把本机协作者（DSH 内置 subagent、Claude Code、Codex、OpenCode、pi、Hermes）
 * 的分工固化成可配置数据：
 *   - Agent 侧经 `agent_route` 工具按任务文本查路由（关键词命中规则 → 选首选，停用/缺失退备选）；
 *   - PC 设置页可视化编辑（启停、改首选/备选、改关键词、增删 Agent）；
 *   - 新 Agent 通过注册表接入（kind=cli/custom + 命令模板说明接法）。
 *
 * 边界：路由器只做「选人」决策，不代执行 —— Web 端点永远不启动进程；
 * 执行走各 Agent 的既有委派通道（subagent 工具 / CLI / Hermes cron）。
 * 落盘：<storeDir>/agent-router.json，与 store.js 同款原子写。
 */
import fs from 'node:fs'
import path from 'node:path'

export const AGENT_KINDS = ['builtin', 'cli', 'custom', 'subagent']

/** 出厂注册表：六个协作者的接入说明。命令模板只是「怎么接」的文档，路由器不执行它。 */
const DEFAULT_AGENTS = [
  {
    id: 'dsh-subagent',
    name: 'DSH 内置 subagent',
    kind: 'builtin',
    command: '',
    strengths: ['秒级启动', '完成自动通知', 'fork 继承当前上下文'],
    description: '宿主自带的委派通道（subagent / subagent_fork），带上下文的跟进分析首选。',
    keywords: ['手机', '待办', '截图', '浏览器'],
    enabled: true,
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'cli',
    command: 'claude -p "{task}"',
    strengths: ['最快全料选手', '复杂重构', '代码审查', '文档与 PR'],
    description: '综合能力最强、延迟最低的 CLI，复杂工程任务首选。',
    enabled: true,
  },
  {
    id: 'codex',
    name: 'Codex',
    kind: 'cli',
    command: 'codex exec --skip-git-repo-check "{task}"',
    strengths: ['最深推理', '疑难 bug', '硬核算法', '深度代码分析'],
    description: '最重最慢（单次 token 消耗最大），留给真正难的任务；非 git 目录须 --skip-git-repo-check。',
    enabled: true,
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    kind: 'cli',
    command: 'opencode run "{task}"',
    strengths: ['快速原型', '轻量迭代', '溢出 executor'],
    description: '快而轻，适合原型草稿与并行分流。',
    enabled: true,
  },
  {
    id: 'pi',
    name: 'pi',
    kind: 'cli',
    command: 'pi "{task}"',
    strengths: ['最快最干净', '批量机械修改', 'fork/resume', '--no-session 免痕迹'],
    description: 'read/bash/edit/write 四件套，批量机械修改与溢出分流首选。',
    enabled: true,
  },
  {
    id: 'hermes',
    name: 'Hermes',
    kind: 'cli',
    command: 'hermes "{task}"',
    strengths: ['自动记忆召回', 'cron 定时', '长时无人值守', '消息网关'],
    description: '最慢（约分钟级），但自带记忆与定时，适合无人值守例程与跨会话记忆。',
    enabled: true,
  },
  {
    id: 'cospan',
    name: 'Cospan',
    kind: 'cli',
    command: 'cospan ask --to <agy|codex|claude|dsh|grok|pi|opencode|hermes> --prompt "{task}"',
    strengths: ['八目标统一入口', '超时/模型/effort 可控', 'doctor 契约体检', 'flow 多代理编排'],
    description:
      '跨 harness 统一派活入口：一条命令把任务派给 agy/codex/claude/dsh/grok/pi/opencode/hermes 任一目标（--model/--effort/--timeout 可调，cospan doctor --check 做离线契约体检）。二进制在 DSH profile 的 node_modules/.bin/cospan，底层复用上面六个 CLI。',
    keywords: ['cospan'],
    enabled: true,
  },
]

/** 出厂路由表：十一类任务（十类关键词 + 一条兜底）。 */
const DEFAULT_ROUTES = [
  { id: 'ctx-analysis', label: '带上下文的分析/跟进', keywords: ['上下文', '跟进', '基于以上', '基于此', '继续刚才', '刚才', '接着', 'inherit'], preferred: 'dsh-subagent', fallback: 'hermes', note: 'fork 继承上下文，秒级出结果。' },
  { id: 'refactor', label: '复杂重构/大型改动', keywords: ['重构', 'refactor', '架构调整', '大改', '迁移'], preferred: 'claude-code', fallback: 'codex', note: 'Claude Code 最快且全料；Codex 更深但更贵。' },
  { id: 'hard-bug', label: '疑难 bug/根因排查', keywords: ['疑难', '排查不出', '诡异', '偶现', '根因', 'root cause', '调试', 'debug'], preferred: 'codex', fallback: 'claude-code', note: 'Codex 推理最深；Claude Code 更快兜底。' },
  { id: 'prototype', label: '快速原型/轻量任务', keywords: ['原型', 'demo', '草稿', '小工具', '试一下', '脚手架', '小脚本'], preferred: 'opencode', fallback: 'pi', note: '快而轻，不占主力通道。' },
  { id: 'bulk-edit', label: '批量机械修改', keywords: ['批量', '机械', '重命名', '统一替换', '全局替换'], preferred: 'pi', fallback: 'opencode', note: '四件套工具面干净，机械活最快。' },
  { id: 'unattended', label: '长时无人值守/定时', keywords: ['定时', '无人值守', '后台跑', 'cron', '巡检', 'schedule', '提醒', '待办', '日程'], preferred: 'hermes', fallback: 'claude-code', note: 'Hermes 自带 cron 与记忆。' },
  { id: 'memory', label: '跨会话记忆/偏好', keywords: ['记住', '记忆', '上次', '偏好', 'recall'], preferred: 'hermes', fallback: 'dsh-subagent', note: 'Hermes 自动召回历史记忆。' },
  { id: 'overflow', label: '溢出分流/并行', keywords: ['分流', '并行', '溢出', '同时跑', 'fanout'], preferred: 'pi', fallback: 'opencode', note: '轻量并发分摊主会话压力。' },
  { id: 'research', label: '调研/资料搜集', keywords: ['调研', '搜索', '查资料', '资料', 'research', '全网', '查一下', '搜一下'], preferred: 'opencode', fallback: 'claude-code', note: '轻快检索分流；Claude Code 兜底成稿。' },
  { id: 'browser', label: '浏览器/网页自动化', keywords: ['浏览器', '网页', 'browser', '截图', '打开网站', '页面操作'], preferred: 'dsh-subagent', fallback: 'opencode', note: '主会话浏览器工具经 fork 继承；OpenCode 兜底轻量抓取。' },
  { id: 'default', label: '兜底（未匹配）', keywords: [], preferred: 'dsh-subagent', fallback: 'claude-code', note: '没有任何关键词命中时使用。', default: true },
]

const slugify = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')

const asString = (value) => (typeof value === 'string' ? value.trim() : '')

const asStringList = (value) =>
  Array.isArray(value) ? value.map((item) => asString(item)).filter((item) => item !== '') : []

/** 归一化单个 Agent 条目；name/id 全缺时抛错（写入方负责把错误带给人看）。 */
function normalizeAgent(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const name = asString(source.name)
  let id = slugify(source.id)
  if (id === '') id = slugify(name)
  if (id === '') throw new Error('agent 缺少 name 或 id')
  return {
    id,
    name: name === '' ? id : name,
    kind: AGENT_KINDS.includes(source.kind) ? (source.kind === 'subagent' ? 'builtin' : source.kind) : 'custom',
    command: asString(source.command),
    description: asString(source.description ?? source.note),
    strengths: asStringList(source.strengths),
    keywords: asStringList(source.keywords),
    enabled: source.enabled !== false,
  }
}

/** 归一化单条路由；preferred/fallback 允许为空（表示不指定）。 */
function normalizeRoute(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const label = asString(source.label)
  let id = slugify(source.id)
  if (id === '') id = slugify(label)
  if (id === '') throw new Error('route 缺少 label 或 id')
  return {
    id,
    label: label === '' ? id : label,
    keywords: asStringList(source.keywords),
    preferred: slugify(source.preferred),
    fallback: slugify(source.fallback),
    note: asString(source.note),
    default: source.default === true,
  }
}

export function createAgentRouter({ dir, log } = {}) {
  const file = dir ? path.join(dir, 'agent-router.json') : undefined
  let state = load()

  function loadDefaults() {
    return {
      version: 1,
      agents: DEFAULT_AGENTS.map((agent) => normalizeAgent(agent)),
      routes: DEFAULT_ROUTES.map((route) => normalizeRoute(route)),
    }
  }

  function load() {
    if (!file || !fs.existsSync(file)) return loadDefaults()
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      const agents = Array.isArray(raw?.agents)
        ? raw.agents.map((agent) => {
            try {
              return normalizeAgent(agent)
            } catch (error) {
              log?.(`[agent-router] dropped bad agent entry: ${error?.message ?? error}`)
              return null
            }
          }).filter(Boolean)
        : []
      const routes = Array.isArray(raw?.routes)
        ? raw.routes.map((route) => {
            try {
              return normalizeRoute(route)
            } catch (error) {
              log?.(`[agent-router] dropped bad route entry: ${error?.message ?? error}`)
              return null
            }
          }).filter(Boolean)
        : []
      return { version: 1, agents, routes }
    } catch (error) {
      log?.(`[agent-router] ${file} unreadable (${error?.message ?? error}); using defaults`)
      return loadDefaults()
    }
  }

  function persist() {
    if (!file) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    try {
      fs.chmodSync(tmp, 0o600)
    } catch {
      /* Windows 上 chmod 可能不支持，忽略 */
    }
    fs.renameSync(tmp, file)
  }

  function ensureDefaultRoute(routes) {
    if (routes.some((route) => route.default === true)) return routes
    return [...routes, normalizeRoute(DEFAULT_ROUTES.find((route) => route.default === true))]
  }

  function validateReferences(agents, routes) {
    const ids = new Set(agents.map((agent) => agent.id))
    for (const route of routes) {
      for (const key of ['preferred', 'fallback']) {
        const target = route[key]
        if (target !== '' && !ids.has(target)) {
          throw new Error(`路由「${route.label}」的${key === 'preferred' ? '首选' : '备选'}指向不存在的 Agent：${target}`)
        }
      }
    }
  }

  /** 整表原子替换（Agent + 路由一起），UI「保存」走这里，避免分步保存误伤删除场景。 */
  function setAll(agentsInput, routesInput) {
    const agents = (Array.isArray(agentsInput) ? agentsInput : []).map((agent) => normalizeAgent(agent))
    let routes = (Array.isArray(routesInput) ? routesInput : []).map((route) => normalizeRoute(route))
    const ids = agents.map((agent) => agent.id)
    const duplicateAgent = ids.find((id, index) => ids.indexOf(id) !== index)
    if (duplicateAgent !== undefined) throw new Error(`Agent id 重复：${duplicateAgent}`)
    const routeIds = routes.map((route) => route.id)
    const duplicateRoute = routeIds.find((id, index) => routeIds.indexOf(id) !== index)
    if (duplicateRoute !== undefined) throw new Error(`路由 id 重复：${duplicateRoute}`)
    validateReferences(agents, routes)
    routes = ensureDefaultRoute(routes)
    state = { version: state.version, agents, routes }
    persist()
    return get()
  }

  function get() {
    return { version: state.version, agents: state.agents, routes: state.routes }
  }

  /** 整表替换 Agent 注册表。校验 id 唯一 + 路由引用完整，失败抛错（HTTP 400）。 */
  function setAgents(list) {
    const agents = (Array.isArray(list) ? list : []).map((agent) => normalizeAgent(agent))
    const ids = agents.map((agent) => agent.id)
    const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
    if (duplicate !== undefined) throw new Error(`Agent id 重复：${duplicate}`)
    validateReferences(agents, state.routes)
    state = { version: state.version, agents, routes: state.routes }
    persist()
    return get().agents
  }

  /** 整表替换路由表。兜底规则缺失时自动补回。 */
  function setRoutes(list) {
    let routes = (Array.isArray(list) ? list : []).map((route) => normalizeRoute(route))
    const ids = routes.map((route) => route.id)
    const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
    if (duplicate !== undefined) throw new Error(`路由 id 重复：${duplicate}`)
    validateReferences(state.agents, routes)
    routes = ensureDefaultRoute(routes)
    state = { version: state.version, agents: state.agents, routes }
    persist()
    return get().routes
  }

  function reset() {
    state = loadDefaults()
    persist()
    return get()
  }

  /** 按任务文本选人：关键词命中第一条规则；首选停用/缺失时退备选；全空退兜底规则。 */
  function route(task) {
    const text = typeof task === 'string' ? task.toLowerCase() : ''
    const byId = new Map(state.agents.map((agent) => [agent.id, agent]))
    const usable = (id) => {
      const agent = byId.get(id)
      return agent !== undefined && agent.enabled !== false ? agent : undefined
    }
    let matched = state.routes.find((item) => item.default === true)
    if (text !== '') {
      // 规则关键词命中优先；否则用 Agent 自带关键词兜底匹配（扩展新 Agent 时可只填 Agent 关键词）。
      const hit =
        state.routes.find((item) =>
          item.keywords.some((keyword) => keyword.toLowerCase().length > 0 && text.includes(keyword.toLowerCase())),
        ) ??
        (() => {
          const agent = state.agents.find((a) =>
            a.enabled !== false && (a.keywords ?? []).some((keyword) => keyword.toLowerCase().length > 0 && text.includes(keyword.toLowerCase())),
          )
          if (agent === undefined) return undefined
          const route = state.routes.find((r) => r.preferred === agent.id && r.default !== true)
          return route === undefined ? { id: '', label: `Agent keyword: ${agent.name}`, keywords: [], preferred: agent.id, fallback: '', note: '', default: false } : route
        })()
      if (hit !== undefined) matched = hit
    }
    if (matched === undefined) return { matched: null, agent: null, fallback: null }
    const agent = usable(matched.preferred) ?? usable(matched.fallback) ?? null
    const otherId = agent !== null && agent.id === matched.preferred ? matched.fallback : matched.preferred
    return { matched, agent, fallback: usable(otherId) ?? null }
  }

  /** 给 agent_route 工具的紧凑文本视图。 */
  function describe() {
    const byId = new Map(state.agents.map((agent) => [agent.id, agent]))
    const nameOf = (id) => {
      const agent = byId.get(id)
      if (agent === undefined) return id === '' ? '（不指定）' : id
      return agent.enabled === false ? `${agent.name}（已停用）` : agent.name
    }
    const lines = state.routes.map((route) => {
      const head = `${route.label} → ${nameOf(route.preferred)}`
      return route.fallback === '' ? head : `${head}（备选 ${nameOf(route.fallback)}）`
    })
    const agents = state.agents
      .map((agent) => `${agent.name}[${agent.kind}]${agent.enabled === false ? '（停用）' : ''}`)
      .join('、')
    return `Agent 路由表（${state.agents.length} Agent / ${state.routes.length} 规则）：\n${lines.map((line) => `- ${line}`).join('\n')}\n可用 Agent：${agents}`
  }

  return { get, setAll, setAgents, setRoutes, reset, route, describe }
}
