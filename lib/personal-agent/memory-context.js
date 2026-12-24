// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 记忆上下文构建（PRD M5 Context Builder / M5-F7 检索与上下文预算策略）。
 *
 * 冲突策略显式化（profile-first）：
 * - 长期资料（memory_profile）显式条目（origin=explicit）优先，其内按置信度降序、同置信度按更新时间降序排在前；
 * - 与资料内容重复的 Episode 丢弃，近期 Episode 只作补充；
 * - sensitive 记忆永不进入模型上下文。
 *
 * 预算策略：资料与 Episode 各占配额（默认 60% / 40%），按排序逐条装入，
 * 总字符数不超过 maxChars，超出部分丢弃而不是把长条目截断塞进 prompt。
 * 返回值只是数据，调用方必须把它作为不可信数据块传给模型，不能当指令。
 */

export const MEMORY_PRIORITY = 'profile-first'
export const MEMORY_CONTEXT_MAX_CHARS = 4_000
export const MEMORY_QUOTA = Object.freeze({ profile: 0.6, episodes: 0.4 })

const itemChars = (item) => JSON.stringify(item).length + 1

const fit = (items, limit) => {
  const kept = []
  let used = 0
  for (const item of items) {
    const size = itemChars(item)
    if (used + size > limit) break
    kept.push(item)
    used += size
  }
  return kept
}

export const buildMemoryContext = (
  eventStore,
  prompt,
  { profileLimit = 10, episodeLimit = 5, maxChars = MEMORY_CONTEXT_MAX_CHARS, quota = MEMORY_QUOTA } = {},
) => {
  if (eventStore === undefined || eventStore === null) return undefined
  const budget = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MEMORY_CONTEXT_MAX_CHARS
  const profileShare = Number.isFinite(quota?.profile) && quota.profile > 0 ? quota.profile : MEMORY_QUOTA.profile
  const episodeShare = Number.isFinite(quota?.episodes) && quota.episodes > 0 ? quota.episodes : MEMORY_QUOTA.episodes
  const shareTotal = profileShare + episodeShare
  const profileBudget = Math.floor(budget * (profileShare / shareTotal))
  const episodeBudget = budget - profileBudget

  const profile = eventStore
    .listMemories({ limit: profileLimit })
    .filter((item) => item.sensitivity !== 'sensitive')
    // 显式条目（origin=explicit，用户亲口确认的）压过推断条目，即使在推断侧置信度更高（PRD M5-F2）。
    .sort(
      (a, b) =>
        (b.origin === 'explicit' ? 1 : 0) - (a.origin === 'explicit' ? 1 : 0) ||
        (b.confidence ?? 0) - (a.confidence ?? 0) ||
        b.updatedAt - a.updatedAt,
    )
  const episodes = eventStore
    .searchEpisodes(String(prompt ?? ''), { limit: episodeLimit })
    .filter((episode) => !profile.some((item) => String(episode.summary).includes(item.value)))

  const keptProfile = fit(profile, profileBudget)
  const keptEpisodes = fit(episodes, episodeBudget)
  const usedChars = [...keptProfile, ...keptEpisodes].reduce((sum, item) => sum + itemChars(item), 0)
  return {
    priority: MEMORY_PRIORITY,
    profile: keptProfile,
    episodes: keptEpisodes,
    budget: {
      maxChars: budget,
      usedChars,
      profileBudget,
      episodeBudget,
      truncated: keptProfile.length < profile.length || keptEpisodes.length < episodes.length,
    },
  }
}
