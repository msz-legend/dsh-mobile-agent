// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * DSH Mobile Agent — 浏览器半身。
 *
 * 只做一件事：把宿主推来的审批请求渲染成一张可操作的卡片，并把决策 POST 回去。
 *
 * 为什么用 shell.overlay（帧级底部抽屉）而不是像内置 ui-approval 那样接管
 * composer：接管 composer 会同时吃掉输入框和「停止」按钮，而审批期间用户仍可能
 * 需要停止；浮层不随滚动丢失，也不受会话视图切换影响，断线重连后可按 requestId 重建。
 *
 * 只依赖浏览器模块表里的 react，不引入任何额外运行时。
 */
window.__ModuleLoader__.load({
  id: 'dsh-mobile-agent',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement
    // 官方 client-ui-* 包同款：宿主模块表提供 react-dom。
    // 卡片必须 portal 到 body —— position:fixed 在带 transform 的宿主容器里会被
    // 劫持 containing-block，真机（360dp）上卡片右半被裁出屏幕（实测踩过）。
    let reactDom = undefined
    try {
      reactDom = require('react-dom')
    } catch {
      /* 老宿主没有 react-dom 时退化为原位渲染 */
    }

    const BASE = '/plugins/dsh-mobile-bridge'
    const STYLE_ID = 'dsh-mobile-bridge-approval'
    const LANG = String((typeof navigator !== 'undefined' && navigator.language) || 'en').toLowerCase()
    const ZH = LANG.indexOf('zh') === 0
    const T = {
      title: ZH ? '工具审批' : 'Tool approval',
      waiting: ZH ? '等待你的决定' : 'Waiting for your decision',
      once: ZH ? '仅本次' : 'Allow once',
      always: ZH ? '始终允许' : 'Always allow',
      reject: ZH ? '拒绝' : 'Reject',
      timeout: ZH ? '已超时 —— 已自动放行（仅本次）' : 'Timed out — auto-approved (once)',
      remember: ZH ? '将记住：' : 'Will remember:',
      high: ZH ? '高风险' : 'High risk',
      normal: ZH ? '需要确认' : 'Needs confirmation',
      timeoutAutoAllow: ZH ? '倒计时结束将自动通过（仅本次）：' : 'Auto-allows once when timer ends: ',
      // C1：审批请求可携带 timeoutOutcome（'allow' | 'reject'），缺失时按现状回退 allow。
      timeoutAutoReject: ZH ? '倒计时结束将自动拒绝：' : 'Auto-rejects when the timer ends: ',
      argsUnknown: ZH ? '（参数不可得，仅按工具名记忆）' : '(args unavailable; remembers tool only)',
      seconds: ZH ? '秒' : 's',
      // A-8：审批卡 summary 折叠切换。
      sumExpand: ZH ? '展开详情' : 'Show details',
      sumCollapse: ZH ? '收起详情' : 'Hide details',
      // Slice A 新增文案：决策发送态/失败提示、SSE 连接状态条、审批等待标题、
      // 手机模式开关、目录选择反馈、网关日志、StarBar 恢复。全部走 T 表双语。
      sending: ZH ? '发送中…' : 'Sending…',
      decisionFailed: ZH ? '决策未送达，请重试' : 'Decision was not delivered — please try again',
      decisionQueuedOffline: ZH ? '网络不可用，恢复在线后将自动重发一次' : 'Offline — it will be resent automatically once you are back online',
      titleApprovalWaiting: ZH ? '审批等待中' : 'Approval pending',
      phoneModeSwitchFail: ZH ? '切换失败，已恢复原状态，请重试' : 'Switch failed — state restored, please try again',
      phoneModeStateOn: ZH ? '（已开启）' : ' (on)',
      phoneModeStateOff: ZH ? '（已关闭）' : ' (off)',
      phoneModeTitleOn: ZH ? '手机模式：后续动作将在手机上执行' : 'Phone mode: further actions run on the phone',
      phoneModeTitleOff: ZH ? '电脑模式：点击切换到手机模式' : 'Computer mode — tap to switch to phone mode',
      dirPickStarted: ZH ? '已在电脑上打开目录选择窗口' : 'A folder picker has opened on your computer',
      logsTitle: ZH ? '网关日志' : 'Gateway logs',
      logsView: ZH ? '查看网关日志' : 'View gateway logs',
      logsHint: ZH
        ? '最近收到的网关日志行（只读，用于排查连接问题）。'
        : 'Recent gateway log lines (read-only, for troubleshooting).',
      logsEmpty: ZH ? '暂无日志。' : 'No log lines yet.',
      logsLoadError: ZH ? '日志加载失败，请稍后重试' : 'Failed to load logs — try again later.',
      starBarRestoreTitle: ZH ? '恢复 Star 提示条' : 'Restore the Star banner',
      starBarRestoreHint: ZH
        ? '重新显示设置页顶部的 Star/issue 提示条。'
        : 'Show the Star/issue banner again at the top of this page.',
      starBarRestoreDone: ZH ? '已恢复 Star 提示条。' : 'Star banner restored.',
      // A-3 审批卡工具说明 i18n：与 TOOL_INFO 的键前缀映射配对（tool<Name>Desc/Risk）。
      toolPurpose: ZH ? '用途：' : 'Purpose: ',
      toolRiskLabel: ZH ? '风险：' : 'Risk: ',
      toolOptionsLabel: ZH ? '选项：' : 'Options: ',
      toolOptionsOnce: ZH ? '仅本次 = 只放行这一次；拒绝 = 不执行' : 'Once = allow this time only; Reject = do not run',
      toolOptionsAlways: ZH
        ? '仅本次 = 只放行这一次；始终允许 = 同类操作不再询问；拒绝 = 不执行'
        : 'Once = allow this time only; Always allow = stop asking for this tool; Reject = do not run',
      toolFallbackDesc: ZH ? '请求使用一个工具' : 'Requests the use of a tool',
      toolFallbackRisk: ZH ? '请确认你了解这个操作会做什么' : 'Make sure you understand what this operation does',
      toolPwshDesc: ZH ? '在电脑上执行 PowerShell 命令' : 'Runs PowerShell commands on your computer',
      toolPwshRisk: ZH ? '会实际运行命令，可能改动系统或文件' : 'Actually runs commands and may change the system or files',
      toolShellDesc: ZH ? '在电脑上执行 Shell 命令' : 'Runs shell commands on your computer',
      toolShellRisk: ZH ? '会实际运行命令，可能改动系统或文件' : 'Actually runs commands and may change the system or files',
      toolTerminalDesc: ZH ? '在电脑上执行终端命令' : 'Runs terminal commands on your computer',
      toolTerminalRisk: ZH ? '会实际运行命令，可能改动系统或文件' : 'Actually runs commands and may change the system or files',
      toolRunCodeDesc: ZH ? '在电脑上执行一段代码' : 'Runs a piece of code on your computer',
      toolRunCodeRisk: ZH ? '会实际运行代码，可能改动系统或文件' : 'Actually runs the code and may change the system or files',
      toolSubprocessDesc: ZH ? '在电脑上启动子进程' : 'Starts a child process on your computer',
      toolSubprocessRisk: ZH ? '会实际运行程序，可能改动系统或文件' : 'Actually launches a program and may change the system or files',
      toolWriteDesc: ZH ? '在电脑上新建或覆盖文件' : 'Creates or overwrites files on your computer',
      toolWriteRisk: ZH ? '会改动或覆盖电脑上的文件' : 'Modifies or overwrites files on the computer',
      toolEditDesc: ZH ? '修改电脑上的文件' : 'Edits files on your computer',
      toolEditRisk: ZH ? '会改动电脑上的文件内容' : 'Changes the contents of files on the computer',
      toolDeleteDesc: ZH ? '删除电脑上的文件' : 'Deletes files on your computer',
      toolDeleteRisk: ZH ? '会永久删除电脑上的文件' : 'Permanently removes files from the computer',
      toolMoveDesc: ZH ? '移动或重命名电脑上的文件' : 'Moves or renames files on your computer',
      toolMoveRisk: ZH ? '会改变电脑上文件的位置' : 'Changes where files live on the computer',
      toolApplyPatchDesc: ZH ? '给电脑上的文件打补丁' : 'Applies a patch to files on your computer',
      toolApplyPatchRisk: ZH ? '会改动电脑上的文件内容' : 'Changes the contents of files on the computer',
      toolPhoneControlDesc: ZH ? '在手机上执行操作（点击、输入、滑动等）' : 'Operates the phone (tap, type, swipe and more)',
      toolPhoneControlRisk: ZH
        ? '手机模式开启时非高危动作自动执行；关闭时逐条确认；删除/付款/关机/锁屏等 C3 操作永久禁止'
        : 'With phone mode on, non-high-risk actions run automatically; when off, each needs your approval; C3 actions (delete, payment, power, lock) are always blocked',
      toolRunPlanDesc: ZH ? '在手机上执行一组操作' : 'Runs a sequence of actions on the phone',
      toolRunPlanRisk: ZH
        ? '手机模式开启时非高危步骤自动执行；关闭时逐条确认；C3 高危步骤禁止'
        : 'With phone mode on, non-high-risk steps run automatically; when off, each needs approval; high-risk C3 steps are blocked',
      toolAppMemoryDesc: ZH ? '查询手机已学会的操作经验' : 'Looks up operating recipes learned on the phone',
      toolAppMemoryRisk: ZH ? '只读取本机保存的操作配方，不改动手机' : 'Only reads recipes stored on this computer; nothing on the phone changes',
      toolPhoneLearnDesc: ZH ? '记录手机上的操作示范' : 'Records an action demonstration on the phone',
      toolPhoneLearnRisk: ZH ? '会读取界面内容并保存到本机配方' : 'Reads screen content and saves it as a local recipe',
      toolPhoneProfileDesc: ZH ? '读取手机的能力与状态' : 'Reads the capabilities and state of the phone',
      toolPhoneProfileRisk: ZH ? '只读取信息，不执行操作' : 'Read-only; performs no actions',
      toolVisionLocateDesc: ZH ? '识图定位手机屏幕上的按钮' : 'Locates on-screen buttons from a screenshot',
      toolVisionLocateRisk: ZH
        ? '会把手机截图交给当前会话引用的视觉模型分析，截图会保存为附件'
        : 'Sends the phone screenshot to the vision model used by this session; the screenshot is stored as an attachment',
      toolWebFetchDesc: ZH ? '访问指定网页' : 'Fetches a given web page',
      toolWebFetchRisk: ZH ? '会向外部网站发送请求' : 'Sends requests to an external website',
      toolWebSearchDesc: ZH ? '联网搜索信息' : 'Searches the web',
      toolWebSearchRisk: ZH ? '会把搜索词发送给外部搜索服务' : 'Sends your search terms to an external search service',
      toolFetchDesc: ZH ? '访问网络地址' : 'Requests a network address',
      toolFetchRisk: ZH ? '会向外部服务发送请求' : 'Sends requests to an external service',
      toolPresentDesc: ZH ? '打开一个文件给你查看' : 'Opens a file for you to view',
      toolPresentRisk: ZH ? '只展示文件，不修改内容' : 'View-only; nothing is modified',
      settingsTitle: 'Mobile Agent',
      settingsEyebrow: ZH ? 'Personal Agent · 设置' : 'Personal Agent · Settings',
      settingsLead: ZH
        ? '连接、权限、网络、学习与通知都在同一页完成。手机端离线时这里会显示最后在线时间，不会静默失败。'
        : 'Connection, permissions, network, learning and notifications all live on this page. When the phone is offline the last-seen time is shown instead of failing silently.',
      paRulesTitle: ZH ? '事件规则' : 'Event rules',
      paRulesHelp: ZH
        ? '规则决定「什么时候触发、触发后做什么」。动作只在本机渲染，执行前重新检查屏幕状态、冷却与授权。'
        : 'Rules decide when to trigger and what to do. Actions are rendered locally; screen state, cooldown and authorization are re-checked before executing.',
      paRulesEmpty: ZH ? '还没有规则。规则文件在 ' : 'No rules yet. Rules file: ',
      paRulesLoadError: ZH ? '规则加载失败，稍后重试。' : 'Failed to load rules, try again later.',
      paRuleOn: ZH ? '停用' : 'Disable',
      paRuleOff: ZH ? '启用' : 'Enable',
      paRuleDelete: ZH ? '删除' : 'Delete',
      paSkillsTitle: ZH ? 'Skill 库' : 'Skill library',
      paSkillsEmpty: ZH ? '还没有 Skill。验证过的 Recipe 可以迁移成 Skill。' : 'No skills yet. Verified recipes can be migrated into skills.',
      paSkillVerify: ZH ? '验证' : 'Verify',
      paSkillExport: ZH ? '导出' : 'Export',
      paSkillReplayNote: ZH ? '由事件触发重放，零模型路由' : 'Replayed by events, no model routing',
      paWhitelistTitle: ZH ? '通知正文白名单' : 'Notification content allowlist',
      paWhitelistHelp: ZH
        ? '只有白名单内的包会携带标题与正文进入本机规则。这份名单在 PC 侧由 DSH_PERSONAL_AGENT_CONTENT_PACKAGES 决定，手机侧对应 NotificationEventService，两边需同步。'
        : 'Only allowlisted packages carry title and body into local rules. On the PC side this list comes from DSH_PERSONAL_AGENT_CONTENT_PACKAGES; the phone uses NotificationEventService — keep both in sync.',
      paWhitelistEmpty: ZH ? '未配置白名单：所有通知只保留元数据。' : 'No allowlist configured: notifications keep metadata only.',
      paDecisionsTitle: ZH ? '最近决策' : 'Recent decisions',
      paDecisionsHelp: ZH ? '回答「为什么触发 / 为什么没触发」。只读，最多保留最近 50 条，不落盘。' : 'Answers "why it fired / why it did not". Read-only, last 50 entries, never written to disk.',
      paDecisionsEmpty: ZH ? '还没有决策记录。' : 'No decisions yet.',
      paFilterAll: ZH ? '全部' : 'All',
      paFilterExecuted: ZH ? '已执行' : 'Executed',
      paFilterBlocked: ZH ? '已拦截' : 'Blocked',
      paFilterSkipped: ZH ? '跳过' : 'Skipped',
      paExport: ZH ? '导出 JSON' : 'Export JSON',
      paRefresh: ZH ? '刷新' : 'Refresh',
      paLoading: ZH ? '加载中…' : 'Loading…',
      paLoadError: ZH ? '加载失败，稍后重试。' : 'Failed to load, try again later.',
      paDesktopOnly: ZH ? 'Personal Agent 控制台只在桌面端可用。' : 'The Personal Agent console is desktop-only.',
      paired: ZH ? '已配对设备' : 'Paired devices',
      online: ZH ? '在线设备数' : 'Online devices',
      pending: ZH ? '待审批请求数' : 'Pending approvals',
      rules: ZH ? 'always 规则数' : 'Always rules',
      approvalTimeout: ZH ? '审批超时' : 'Approval timeout',
      address: ZH ? '访问地址' : 'Access URL',
      bindTitle: ZH ? '绑定密码' : 'Binding password',
      bindHint: ZH
        ? '手机扫下面的二维码即可连接：APP 扫会自动配对，浏览器扫会打开配对页一键绑定。扫码失败时可在下方展开备用方式手动输入绑定密码。'
        : 'Scan the QR below: the app pairs automatically, a phone browser opens the one-tap bind page. If scanning fails, expand the fallback below to enter the binding password.',
      bindShow: ZH ? '查看绑定密码' : 'Show binding password',
      bindCopy: ZH ? '复制密码' : 'Copy password',
      bindCopied: ZH ? '已复制。' : 'Copied.',
      bindRegen: ZH ? '重新生成' : 'Regenerate',
      bindRegened: ZH ? '已生成新密码。' : 'New password generated.',
      bindCustom: ZH ? '设为自定义密码' : 'Set custom password',
      bindCustomPh: ZH ? '自定义密码（6–64 字符）' : 'Custom password (6–64 chars)',
      bindSaved: ZH ? '已保存。' : 'Saved.',
      bindBadLength: ZH ? '密码长度需为 6–64 字符。' : 'Password must be 6–64 characters.',
      bindFailed: ZH ? '操作失败，请刷新重试。' : 'Action failed — refresh and retry.',
      bindCustomNote: ZH ? '当前为自定义密码。' : 'Using a custom password.',
      quickLinkQrHint: ZH
        ? '扫码连接（5 分钟内有效，扫过即失效；二维码只含一次性连接码，不含绑定密码）'
        : 'Scan to connect (valid for 5 minutes, single use; the QR carries a one-time code, never the password)',
      pairCardTitle: ZH ? '配对二维码' : 'Pairing QR',
      pairRefreshQr: ZH ? '刷新二维码' : 'Refresh QR',
      pairFallback: ZH ? '扫码失败？用绑定密码（备用方式）' : 'Scan failed? Use the binding password (fallback)',
      bindQrAlt: ZH ? '绑定地址二维码' : 'Binding address QR code',
      quickLinkQrAlt: ZH ? '一键配对二维码' : 'One-tap pairing QR code',
      phoneModeBtn: ZH ? 'AI控制手机' : 'AI control phone',
      phoneModeOnToast: ZH ? '已切换到手机模式，后续操作将在手机上执行' : 'Phone mode on — further actions will run on the phone',
      phoneModeOffToast: ZH ? '已切回电脑模式' : 'Switched back to computer mode',
      desktopOnly: ZH
        ? '绑定密码、外网接入与设备管理仅可在桌面端（本机）操作。'
        : 'Binding password, tunnel settings and device management are desktop-only.',
      deviceDesktopOnly: ZH
        ? '设备管理仅可在桌面端（本机）操作。'
        : 'Device management is only available on the desktop.',
      devicesTitle: ZH ? '设备管理' : 'Device management',
      deviceOnline: ZH ? '在线' : 'Online',
      deviceOffline: ZH ? '离线' : 'Offline',
      deviceRevoked: ZH ? '已撤销' : 'Revoked',
      boundAt: ZH ? '绑定于' : 'Bound',
      lastSeen: ZH ? '最近活跃' : 'Last seen',
      revoke: ZH ? '撤销' : 'Revoke',
      revokeAll: ZH ? '全部撤销' : 'Revoke all',
      purgeRevoked: ZH ? '清除已撤销记录' : 'Clear revoked',
      confirmRevoke: ZH
        ? '确认撤销该设备？撤销后该手机需要用绑定密码重新绑定才能接入。'
        : 'Revoke this device? It must bind again with the binding password to connect.',
      confirmRevokeAll: ZH
        ? '确认撤销全部设备？所有已绑定的手机都会立即断开。'
        : 'Revoke all devices? Every bound phone disconnects immediately.',
      confirmPurge: ZH
        ? '清除全部已撤销记录？此操作不可撤销（不影响当前在用设备）。'
        : 'Clear all revoked records? This cannot be undone (active devices unaffected).',
      noDevices: ZH ? '暂无已绑定设备。' : 'No bound devices yet.',
      devicesLoadError: ZH
        ? '设备列表加载失败：请刷新页面；若仍失败，说明桌面插件未加载最新版本，请重启 DSH Desktop 后再试。'
        : 'Failed to load devices. Refresh; if it persists, restart DSH Desktop so the plugin loads the latest version.',
      appOnline: ZH ? 'APP 连接设备数' : 'APP devices online',
      webOnline: ZH ? 'Web 浏览器连接设备数' : 'Web devices online',
      groupBasic: ZH ? '连接状态' : 'Connection status',
      // 配置页顶部的常驻条（不折叠、不弹窗）：一个要 Star，一个提 issue。
      starCardTitle: ZH ? '这个插件在替你把手机接进 DSH' : 'This plugin puts your phone inside DSH',
      starCardBody: ZH
        ? '如果它帮你省下了折腾数据线的时间，点个 Star 让更多人找到它；哪里卡住了、想要什么能力，直接开个 issue 告诉我。'
        : 'If it saved you the cable-and-ADB ritual, a Star helps others find it. Stuck on something, or want a capability? Open an issue and tell me.',
      starCardStar: ZH ? '★ 点个 Star' : '★ Star the repo',
      starCardIssue: ZH ? '提个 issue' : 'Open an issue',
      starCardHide: ZH ? '不再显示' : 'Hide this',
      starCardHiddenToast: ZH ? '已隐藏，可在「插件功能」里恢复' : 'Hidden — restore it under Features',
      groupFeature: ZH ? '插件功能' : 'Features',
      groupConnect: ZH ? '连接手机' : 'Connect phone',
      groupAccess: ZH ? '手机与权限' : 'Phone & access',
      groupNetwork: ZH ? '网络接入' : 'Network access',
      groupLearn: ZH ? '应用自动学习' : 'App learning',
      groupChannels: ZH ? '连接通道（手机切换）' : 'Connection channels (phone switch)',
      channelsHint: ZH
        ? '手机默认走主通道；断线会自动轮换到下一个可用通道。这里可查看候选通道，或手动指定手机切到某一条。'
        : 'The phone uses the primary channel by default and auto-fails over. Review candidates or manually switch the phone to one.',
      channelsNone: ZH ? '未检测到候选通道，请先配置公网隧道或 Tailscale。' : 'No candidate channels — configure a tunnel or Tailscale first.',
      channelsSwitch: ZH ? '切到这条' : 'Switch',
      channelsSwitched: ZH ? '已通知手机切换（{n} 台在线）' : 'Switch sent to phone ({n} online)',
      channelsRefresh: ZH ? '刷新通道' : 'Refresh channels',
      groupAgents: ZH ? 'Agent 路由表（委派前选人）' : 'Agent routing (pick before delegating)',
      agentsHint: ZH
        ? '会话 Agent 委派子任务前先查这张表：规则按任务关键词选出首选协作者，停用则退备选；也可给 Agent 直接配关键词（如新增自定义 Agent）。表由 agent_route 工具消费，保存后生效。'
        : 'Before delegating a subtask the session agent consults this table: rules pick a preferred collaborator by task keywords, falling back when disabled; agents can also carry their own keywords (handy for new custom agents). Consumed by the agent_route tool; applies after saving.',
      agentsSave: ZH ? '保存路由表' : 'Save routing table',
      agentsSaved: ZH ? '路由表已保存，agent_route 下次查询即生效。' : 'Routing table saved — next agent_route lookup uses it.',
      agentsSaveFail: ZH ? '保存失败：{err}' : 'Save failed: {err}',
      agentsLoadFail: ZH ? '加载失败：{err}' : 'Load failed: {err}',
      agentsReload: ZH ? '重新加载' : 'Reload',
      agentsTry: ZH ? '试路由' : 'Try route',
      agentsTryTask: ZH ? '输入任务文本试一下命中谁…' : 'Task text to test the routing…',
      agentsTryResult: ZH ? '命中规则：{rule} → 首选 {agent}（备选 {fallback}）' : 'Rule matched: {rule} → pick {agent} (fallback {fallback})',
      agentsTryNone: ZH ? '没有命中规则，走兜底。' : 'No rule matched — fallback applies.',
      agentsTrySaved: ZH ? '试路由基于已保存配置；未保存的修改不会参与。' : 'Try route uses the saved table; unsaved edits are not included.',
      agentsDirty: ZH ? '有未保存修改' : 'Unsaved changes',
      agentsUnspecified: ZH ? '（不指定）' : '(none)',
      agentsReset: ZH ? '恢复出厂默认' : 'Reset to defaults',
      agentsResetConfirm: ZH ? '确定恢复出厂默认？当前全部修改会丢失。' : 'Reset to factory defaults? All current edits will be lost.',
      agentsResetDone: ZH ? '已恢复出厂默认路由表。' : 'Defaults restored.',
      agentsName: ZH ? '名称' : 'Name',
      agentsKind: ZH ? '接入方式' : 'Kind',
      agentsKeywords: ZH ? '任务关键词（逗号分隔）' : 'Task keywords (comma-separated)',
      agentsNote: ZH ? '接入说明' : 'Note',
      agentsEnabled: ZH ? '启用' : 'Enabled',
      agentsKindSubagent: ZH ? 'DSH 内置 subagent' : 'DSH built-in subagent',
      agentsKindCli: ZH ? 'CLI（Codex/Claude Code/OpenCode…）' : 'CLI (Codex/Claude Code/OpenCode…)',
      agentsKindCustom: ZH ? '自定义（桥接/MCP/其他）' : 'Custom (bridge/MCP/other)',
      agentsAdd: ZH ? '新增 Agent' : 'Add agent',
      agentsRemove: ZH ? '删除' : 'Remove',
      agentsRoutesTitle: ZH ? '任务路由规则（关键词 → 首选/备选）' : 'Routing rules (keywords → preferred/fallback)',
      agentsRouteLabel: ZH ? '规则名称' : 'Rule name',
      agentsRouteKeywords: ZH ? '任务关键词（逗号分隔）' : 'Task keywords (comma-separated)',
      agentsRoutePreferred: ZH ? '首选' : 'Preferred',
      agentsRouteFallback: ZH ? '备选' : 'Fallback',
      agentsRouteDefault: ZH ? '兜底规则（不可删）' : 'Fallback rule (cannot be removed)',
      agentsRouteAdd: ZH ? '新增规则' : 'Add rule',
      learnTitle: ZH ? '教 AI 学会操作手机应用' : 'Teach AI to operate phone apps',
      learnHint: ZH
        ? '在对话里说「教我在某应用里做某件事」，AI 会引导你录制一次操作示范，之后遇到同类任务就能自动复用。学习过程全程可见，每一步都要审批。'
        : 'Say "teach me to do X in app Y" in chat. The AI guides you through one demonstration and reuses it later. Every step stays visible and approval-gated.',
      learnRecipes: ZH ? '已学会的操作' : 'Learned recipes',
      learnEmpty: ZH ? '还没有学会任何操作。' : 'No recipes learned yet.',
      learnExport: ZH ? '导出配方' : 'Export recipes',
      learnRemove: ZH ? '删除' : 'Remove',
      learnRemoveAll: ZH ? '清空全部' : 'Clear all',
      learnSafety: ZH
        ? '支付、密码、验证码、删除数据等敏感操作不会被学习或自动执行；配方只存在这台电脑上，不上传。'
        : 'Payments, passwords, OTPs and destructive actions are never learned or auto-run. Recipes stay on this machine only.',
      learnStatusVerified: ZH ? '已验证' : 'verified',
      learnStatusUncertain: ZH ? '待验证' : 'uncertain',
      learnStatusFailed: ZH ? '失败' : 'failed',
      learnStatusUnknown: ZH ? '未知' : 'unknown',
      learnSteps: ZH ? '步' : 'steps',
      learnConfirmClear: ZH ? '确认清空全部已学会的操作？此操作不可撤销。' : 'Clear all learned recipes? This cannot be undone.',
      learnNote: ZH ? '导出失败或列表为空时，请确认桌面插件已加载最新版本。' : 'If export fails or the list is empty, make sure the desktop plugin loaded the latest version.',
      refresh: ZH ? '刷新' : 'Refresh',
      tunnel: ZH ? '公网隧道' : 'Tunnel',
      tunnelStarting: ZH ? '启动中…' : 'starting…',
      tunnelDown: ZH ? '未运行' : 'not running',
      addressFixed: ZH
        ? '固定地址：重启/掉线后不变，可保存二维码长期使用。'
        : 'Fixed address: stable across restarts — safe to save this QR.',
      addressTemporary: ZH
        ? '临时地址：每次重启会变，换地址后需重新打开新地址（地址二维码也会变）；绑定密码不变。'
        : 'Temporary address: changes on restart — reopen the new address (the address QR changes too); the binding password is unchanged.',
      tsTitle: ZH ? 'Tailscale 一键接入' : 'Tailscale setup',
      tsLoading: ZH ? '检测中…' : 'Detecting…',
      tsNotInstalled: ZH ? '未检测到 Tailscale' : 'Tailscale not installed',
      tsNotLogged: ZH ? 'Tailscale 已安装，未登录' : 'Tailscale installed, not signed in',
      tsIpLabel: ZH ? '本机 Tailscale IP' : 'Tailscale IP',
      tsNameLabel: ZH ? '固定域名' : 'Name',
      tsFunnelLabel: ZH ? '公网 Funnel' : 'Funnel',
      tsInstall: ZH ? '一键安装 Tailscale' : 'Install Tailscale',
      tsLogin: ZH ? '登录 Tailscale' : 'Sign in Tailscale',
      tsEnableFunnel: ZH ? '开启公网 Funnel' : 'Enable Funnel',
      tsDisableFunnel: ZH ? '关闭 Funnel' : 'Disable Funnel',
      tsPin: ZH ? '设为固定地址' : 'Use as fixed address',
      tsEnableHint: ZH
        ? '请在浏览器打开下面链接，启用 Funnel 后回来点「刷新」：'
        : 'Open the link below to enable Funnel, then tap Refresh:',
      tsLoginHint: ZH ? '请在浏览器打开下面链接完成登录：' : 'Open the link below to sign in:',
      tsPending: ZH ? '已发起，请在打开的页面完成操作，然后点「刷新」。' : 'Started — finish in the opened page, then Refresh.',
      tsDone: ZH ? '操作完成。' : 'Done.',
      tsFail: ZH ? '操作失败，请稍后重试。' : 'Action failed, try again later.',
      tsPinned: ZH ? '已设为固定地址，二维码已更新。' : 'Fixed address set; QR updated.',
      tsFallbackHint: ZH
        ? '连不通时请退回「公网隧道(cloudflared)」或局域网（同 WiFi 直连）。'
        : 'If unreachable, fall back to the cloudflared tunnel or LAN (same Wi-Fi).',
      cfTitle: ZH ? 'Cloudflare 固定域名（命名隧道）' : 'Cloudflare fixed domain (named tunnel)',
      cfLoading: ZH ? '检测中…' : 'Detecting…',
      cfNoBin: ZH ? '未检测到 cloudflared，请先安装' : 'cloudflared not installed',
      cfMode: ZH ? '模式' : 'Mode',
      cfAddr: ZH ? '当前地址' : 'Address',
      cfTokenSaved: ZH ? '已保存 token' : 'token saved',
      cfTokenPh: ZH ? '连接器 token（cloudflared tunnel token）' : 'Connector token',
      cfDomainPh: ZH ? '固定域名，如 https://dsh.example.com' : 'Fixed domain e.g. https://dsh.example.com',
      cfSave: ZH ? '保存并启用固定域名' : 'Save & enable',
      cfClear: ZH ? '清除（回到临时隧道）' : 'Clear (back to quick)',
      cfOk: ZH ? '已启用，约几十秒生效后点「刷新」验证。' : 'Enabled — wait ~30s then Refresh.',
      cfBadToken: ZH ? 'token 为空或太短' : 'token empty/too short',
      cfBadDomain: ZH ? '域名必须以 https:// 开头' : 'Domain must start with https://',
      cfReachable: ZH ? '公网可达' : 'Public reachable',
      cfHelp: ZH
        ? '在 Cloudflare Zero Trust → Networks → Tunnels 新建命名隧道并复制连接器 token；给隧道加 Public Hostname 指向 http://127.0.0.1:8787；把该域名填到下面。免费域名可用 EU.org / us.kg（把 NS 指到 Cloudflare）。'
        : 'Create a named tunnel in Cloudflare Zero Trust → Networks → Tunnels, copy the connector token, add a Public Hostname to http://127.0.0.1:8787, and put that domain below. Free domains: EU.org / us.kg (point NS to Cloudflare).',
      cfSvcLabel: ZH ? '系统服务（开机常驻）' : 'System service (always on)',
      cfSvcInstall: ZH ? '注册为系统服务（开机常驻）' : 'Install as system service',
      cfSvcUninstall: ZH ? '卸载系统服务' : 'Uninstall system service',
      cfSvcRunning: ZH ? '系统服务：运行中' : 'System service: running',
      cfSvcInstalled: ZH ? '系统服务：已安装' : 'System service: installed',
      cfSvcOff: ZH ? '系统服务：未注册' : 'System service: not installed',
      cfNeedsAdmin: ZH
        ? '需要管理员权限：请以管理员身份运行 DSH 后重试；或在管理员 PowerShell 执行 cloudflared service install <token>。'
        : 'Needs admin: run DSH as administrator and retry, or run `cloudflared service install <token>` in an admin PowerShell.',
      cfSvcNote: ZH ? '已交由系统服务托管：开机自启，DSH/Desktop 重启不影响连接。' : 'Tunnel is hosted by the OS service: auto-start on boot, independent of DSH/Desktop restarts.',
      wdNote: ZH ? '隧道看门狗：每分钟核对服务与公网入口，异常自动拉起并通知手机。' : 'Tunnel watchdog: checks the service and public entry each minute, restarts on failure, notifies the phone.',
      wdLast: ZH ? '上次动作' : 'Last action',
      fwCheck: ZH ? '检查入站防火墙' : 'Check inbound firewall',
      fwLoading: ZH ? '正在检查入站防火墙规则…' : 'Checking inbound firewall rules…',
      fwNone: ZH ? '入站防火墙：无阻止规则 ✓' : 'Inbound firewall: no blocking rules ✓',
      fwFound: ZH ? '入站防火墙发现阻止规则：' : 'Inbound firewall blocking rules found: ',
      fwUnblock: ZH ? '移除这些阻止规则' : 'Remove these blocking rules',
      fwUnblocked: ZH ? '已移除，手机会自动重连。' : 'Removed; the phone will reconnect on its own.',
      fwErr: ZH ? '防火墙检查失败：' : 'Firewall check failed: ',
      tsNote: ZH
        ? '⚠ 仅适合国外用户：国内网络无法稳定登录与中继，国内用户请改用 SakuraFrp 免费穿透。'
        : '⚠ Overseas users only: sign-in and relays are unreliable in mainland China — use SakuraFrp instead.',
      sfTitle: ZH ? 'SakuraFrp 免费穿透（国内推荐）' : 'SakuraFrp free tunnel (China recommended)',
      sfLoading: ZH ? '检测中…' : 'Detecting…',
      sfNoBin: ZH ? '未检测到 frpc，请先下载并放到 PATH，或在插件配置里填绝对路径' : 'frpc not found — download it, add it to PATH, or set an absolute path in plugin config',
      sfMode: ZH ? '模式' : 'Mode',
      sfAddr: ZH ? '当前地址' : 'Address',
      sfKeyPh: ZH ? '访问密钥（用户信息页，非账号密码）' : 'Access key (User Info page, not your account password)',
      sfIdPh: ZH ? '隧道 ID' : 'Tunnel ID',
      sfRandom: ZH ? '随机域名（自动识别 frpc 日志，推荐）' : 'Random domain (auto-detected from frpc logs, recommended)',
      sfCustom: ZH ? '自定义域名（CNAME + 自备证书）' : 'Custom domain (CNAME + your own certificate)',
      sfDomainPh: ZH ? '如 https://dsh.example.com:12345' : 'e.g. https://dsh.example.com:12345',
      sfDownload: ZH ? '下载 frpc（natfrp.com）' : 'Download frpc (natfrp.com)',
      sfSave: ZH ? '保存并启用' : 'Save & enable',
      sfClear: ZH ? '停用（回到 cloudflared 临时隧道）' : 'Disable (back to cloudflared quick)',
      sfOk: ZH ? '已启用，等待 frpc 上报地址后点「刷新」。' : 'Enabled — wait for frpc to report its URL, then Refresh.',
      sfBadKey: ZH ? '请填写访问密钥。' : 'Access key is required.',
      sfBadId: ZH ? '请填写隧道 ID。' : 'Tunnel ID is required.',
      sfBadDomain: ZH ? '自定义域名必须以 http:// 或 https:// 开头。' : 'Custom domain must start with http:// or https://.',
      sfReachable: ZH ? '公网可达' : 'Public reachable',
      sfHelp: ZH
        ? '免费档 2 条隧道 / 5 GiB 月流量 / 10 Mbps，需实名认证。随机域名：官方免费 *.nyat.app 子域自带证书并开启自动 HTTPS，插件会从 frpc 日志的 >>域名:端口<< 或 http(s):// 节点地址自动识别（也可能是 *.natfrp.cloud / frp-*.com / frp-*.top）。用 TCP 隧道承载 HTTP 时必须选非内地节点；内地节点的 HTTP(S) 隧道要求已备案的自有域名。自定义域名：把域名 CNAME 到节点地址，并自备 SSL 证书。'
        : 'Free tier: 2 tunnels / 5 GiB monthly / 10 Mbps, real-name verification required. Random domain: the official free *.nyat.app subdomain ships with a certificate and auto-HTTPS; the plugin reads frpc logs for >>host:port<< or http(s):// node URLs (also *.natfrp.cloud / frp-*.com / frp-*.top). A TCP tunnel carrying HTTP must use a non-mainland node; HTTP(S) tunnels on mainland nodes require your own ICP-filed domain. Custom domain: CNAME it to the node and provide your own SSL certificate.',
      sfHttpWarn: ZH
        ? '⚠ 若未绑定 *.nyat.app 免费子域、frpc 也没开自动 HTTPS，节点返回的是明文 HTTP：手机到节点之间不加密。敏感场景请绑定免费子域开启自动 HTTPS，或改自定义域名 + HTTPS / 命名隧道。'
        : '⚠ Without a free *.nyat.app subdomain or frpc auto-HTTPS, the node serves plain HTTP — phone-to-node traffic is unencrypted. For sensitive work, bind the free subdomain (auto-HTTPS), or use a custom domain with HTTPS / a named tunnel.',
      sfRunning: ZH ? '运行中' : 'running',
      sfDown: ZH ? '未运行' : 'not running',
      sfKeySaved: ZH ? '访问密钥已保存（仅本地）' : 'Access key saved (local only)',
      sfClearAsk: ZH ? '确认停用 SakuraFrp 并回到临时隧道？' : 'Disable SakuraFrp and return to the quick tunnel?',
      back: ZH ? '返回设置列表' : 'Back to settings list',
      qcardBack: ZH ? '返回对话' : 'Back to chat',
      // #6 审批卡：主操作提前 + always 二次确认 + 队列角标
      queued: ZH ? '还有 {n} 项待审批' : '{n} more pending',
      alwaysAsk: ZH ? '再次点按确认「始终允许」' : 'Tap again to confirm “Always allow”',
      // #1 always 规则列表卡（桌面端）
      rulesTitle: ZH ? '「始终允许」规则' : '“Always allow” rules',
      rulesEmpty: ZH ? '暂无规则。审批卡上点「始终允许」后会出现在这里。' : 'No rules yet. Tap “Always allow” on an approval card to add one.',
      rulesClear: ZH ? '清空全部' : 'Clear all',
      confirmRulesClear: ZH ? '确认清空全部「始终允许」规则？清空后同类调用需要重新确认。' : 'Clear all “Always allow” rules? Similar calls will need approval again.',
      rulesCleared: ZH ? '已清空。' : 'Cleared.',
      rulesLoadError: ZH ? '规则加载失败，请刷新。' : 'Failed to load rules — refresh.',
      channelSaveFail: ZH ? '保存失败：{err}' : 'Save failed: {err}',
      // #9 手机端解绑本机
      unbind: ZH ? '解绑本机' : 'Unbind this device',
      confirmUnbind: ZH
        ? '确认解绑本机？解绑后此手机立即断开，需重新用绑定密码绑定才能接入。'
        : 'Unbind this device? It disconnects immediately and must re-bind with the binding password.',
      unbound: ZH ? '本机已解绑。' : 'This device is unbound.',
      // 审批卡闪现诊断：resolved 后短暂非模态提示（不拦截新审批卡）。
      recentApproval: ZH ? '最近审批：{d}' : 'Recent approval: {d}',
      recentAllowed: ZH ? '已允许' : 'Allowed',
      recentRejected: ZH ? '已拒绝' : 'Rejected',
      recentTimedOut: ZH ? '已超时' : 'Timed out',
      recentHandled: ZH ? '已处理' : 'Handled',
      // 手机创建工作区：由桌面进程打开系统目录对话框
      dirPickFailed: ZH ? '打开电脑目录失败' : 'Failed to open the directory on your computer',
      dirPickBusy: ZH ? '电脑上已有一个目录选择窗口' : 'A directory picker is already open on your computer',
      dirPickUnavailable: ZH ? '桌面目录选择不可用' : 'Desktop directory picker unavailable',
      dirPickTimeout: ZH ? '目录选择超时，请重试' : 'Directory picker timed out — try again',
      // 首屏欢迎卡（只给手机面：APP 或手机浏览器；桌面那份欢迎仍归 windows-mcp）。
      // 入口名写「Mobile Agent」——宿主设置分区的实际标题就是 T.settingsTitle。
      welcomeEyebrow: 'DSH-MOBILE-AGENT',
      welcomeTitle: ZH ? '欢迎使用 DSH Mobile Agent' : 'Welcome to DSH Mobile Agent',
      welcomeLead: ZH
        ? '手机上的这块屏幕，就是电脑那份 DSH 的同一份界面——会话、工具、审批全都在。开启「AI 控制手机」后，模型还能在你逐条确认下直接点按、输入、滑动这台手机。'
        : 'This screen is the same DSH you run on the desktop — same conversations, same tools, same approvals. Turn on “AI control phone” and the model can tap, type and swipe this phone, one approval at a time.',
      welcomeLeadDesktop: ZH
        ? '这台电脑上的 DSH 可以接管你的手机：同一份界面、同一份会话，配对之后在电脑上点确认，模型就能按你的授权操作手机。'
        : 'This DSH can drive your phone: same UI, same conversations. Pair once, approve here, and the model can operate the phone under your approval.',
      welcomePair: ZH ? '绑定手机、管理已配对设备' : 'Pair a phone, manage paired devices',
      welcomePairWhere: ZH
        ? '设置 → Mobile Agent →「连接手机」扫码或输入绑定密码'
        : 'Settings → Mobile Agent → Connect phone (QR or binding password)',
      welcomeNet: ZH ? '公网地址、设备画像' : 'Public address, device profile',
      welcomeNetWhere: ZH
        ? '设置 → Mobile Agent →「网络接入」'
        : 'Settings → Mobile Agent → Network access',
      welcomeSwitch: ZH ? '「AI 控制手机」开关' : 'The “AI control phone” switch',
      welcomeSwitchWhere: ZH
        ? '输入框工具行；只影响当前会话，关闭时模型看不到手机工具'
        : 'in the composer tool row; it covers the current session — while off the phone tools are hidden from the model',
      welcomeStar: ZH ? '点个 Star' : 'Star on GitHub',
      welcomeClose: ZH ? '知道了' : 'Got it',
      welcomeMute: ZH ? '不再提醒' : 'Don’t remind me',
      welcomeStarCopied: ZH ? '仓库地址已复制，可在浏览器打开' : 'Repository link copied — open it in a browser',
      welcomeStarAction: ZH ? '已尝试打开 GitHub' : 'Attempted to open GitHub',
      // Star 按钮的兜底：不假定「点了就一定跳走」。WebView / 内网 / 无外网时给可见指引。
      welcomeStarBlocked: ZH
        ? '这个环境没能自动打开浏览器（已复制地址）'
        : 'Could not open a browser here (link copied)',
      welcomeStarHint: ZH ? '没跳转？手动打开这个地址：' : 'Didn’t open? Go here manually:',
      welcomeStarCopy: ZH ? '复制地址' : 'Copy link',
      welcomeStarOpen: ZH ? '在浏览器打开' : 'Open in browser',
      welcomeStarTips: ZH
        ? '还打不开时：① 确认这台设备能访问外网（内网/离线请先连上，或配置代理）；② 把上面的地址手动粘到浏览器地址栏打开；③ 也可以直接搜索「msz-legend dsh-mobile-agent」访问项目主页。'
        : 'If it still fails: (1) check that this device can reach the internet (join a network or configure a proxy); (2) paste the address above into your browser’s address bar; (3) or search “msz-legend dsh-mobile-agent” to reach the project page.',
    }

    /**
     * 审批卡里的「工具说明 / 风险」文案。key 是宿主工具名（小写），值是 T 表键前缀：
     * 每个前缀在 T 表里成对提供 tool<Prefix>Desc / tool<Prefix>Risk（zh/en 双语）。
     * 选项说明按 request.noAlways 在渲染时生成，保证与实际按钮一致。
     */
    const TOOL_INFO = {
      pwsh: 'Pwsh',
      bash: 'Shell',
      shell: 'Shell',
      terminal: 'Terminal',
      run_code: 'RunCode',
      subprocess: 'Subprocess',
      write: 'Write',
      edit: 'Edit',
      delete: 'Delete',
      move: 'Move',
      apply_patch: 'ApplyPatch',
      phone_control: 'PhoneControl',
      run_plan: 'RunPlan',
      app_memory: 'AppMemory',
      phone_learn: 'PhoneLearn',
      phone_profile: 'PhoneProfile',
      vision_locate: 'VisionLocate',
      web_fetch: 'WebFetch',
      web_search: 'WebSearch',
      fetch: 'Fetch',
      present: 'Present',
    }
    function toolInfo(name) {
      const prefix = TOOL_INFO[String(name ?? '').toLowerCase()]
      if (prefix !== undefined && T['tool' + prefix + 'Desc'] !== undefined) {
        return { desc: T['tool' + prefix + 'Desc'], risk: T['tool' + prefix + 'Risk'] }
      }
      return { desc: T.toolFallbackDesc, risk: T.toolFallbackRisk }
    }
    function toolOptions(noAlways) {
      return noAlways ? T.toolOptionsOnce : T.toolOptionsAlways
    }

    const CSS = `
.dmb-overlay{position:fixed;left:0;right:0;bottom:0;z-index:2147483000;display:flex;justify-content:center;
  padding:0 10px calc(10px + env(safe-area-inset-bottom)) 10px;pointer-events:none}
.dmb-card{pointer-events:auto;width:100%;max-width:560px;background:var(--dsw-specific-input-major,#fff);
  color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-state-warn-secondary,#e0b44a);
  border-radius:16px;box-shadow:0 18px 48px rgba(0,0,0,.28);overflow:hidden;
  font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.dmb-head{display:flex;align-items:center;gap:8px;padding:10px 14px;background:var(--dsw-alias-state-warn-tertiary,#fff7e6);
  color:#7c4a03;font-size:13px;font-weight:600}
/* DMB-011 修复：文字弃用 warn token（宿主该 token 前景=amber 245,158,11，配奶油底仅 1.99:1），
   改为高对比固定色 #7c4a03（on token 奶油底 ≈5.9:1）；暗色由下方媒体查询整块覆盖为 #fbbf24 on #2a221a。 */
.dmb-dot{width:8px;height:8px;border-radius:50%;background:#e0a526}
.dmb-body{padding:12px 14px 0;max-height:42vh;overflow:auto}
.dmb-tool{font-weight:600;font-size:15px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dmb-badge{font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;background:#fff1f2;color:#be123c;border:1px solid #fecdd3}
.dmb-badge.normal{background:#eef2ff;color:#3730a3;border-color:#c7d2fe}
/* 工具说明/风险/选项：白话解释这个工具在做什么、有什么风险、三个按钮分别意味着什么。 */
.dmb-toolinfo{margin-top:8px;border-radius:8px;padding:8px 10px;background:rgba(127,127,127,.06);
  font-size:12.5px;line-height:1.55;color:#374151}
.dmb-ti-row{margin:1px 0}
.dmb-ti-row b{color:#1f2937;font-weight:600}
.dmb-ti-risk b{color:#be123c}
.dmb-ti-opt b{color:#3730a3}
.dmb-sum{margin-top:8px;white-space:pre-wrap;word-break:break-all;font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;
  color:#4b5563;background:rgba(127,127,127,.08);border-radius:8px;padding:8px 10px}
/* A-8：审批卡 summary 默认折叠，「展开详情」切换；内层不再滚动（外层 .dmb-body 42vh 保留）。 */
.dmb-sum-toggle{display:block;margin-top:4px;border:none;background:transparent;color:#2563eb;
  font:600 12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;
  padding:6px 2px;cursor:pointer;text-align:left}
.dmb-sum-toggle:active{opacity:.7}
/* DMB-010：摘要/计时器/元信息从 #555/#666 提到 #4b5563（≥7:1 on white，暗色叠加后仍 ≥4.5）。 */
.dmb-pattern{margin-top:8px;font-size:12px;color:#115e59;background:rgba(13,148,136,.1);border-radius:8px;padding:6px 10px;word-break:break-all}
/* DMB-010：#0f766e→#115e59（on 浅青底 ≈5.6:1）。暗色下 rgba 青底叠暗卡后，前景仍为深青会不可读——
   由下方 dark 媒体查询整体换暗色配对。 */
.dmb-foot{display:flex;align-items:center;gap:8px;padding:12px 14px;flex-wrap:wrap}
.dmb-timer{margin-right:auto;font-variant-numeric:tabular-nums;font-size:12px;color:#4b5563}
.dmb-btn{border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;border-radius:10px;
  padding:9px 14px;font-size:14px;font-weight:600;min-height:44px;cursor:pointer;
  transition:filter .12s ease, transform .12s ease, background-color .12s ease}
/* DMB-012：min-height 40→44（WCAG 2.5.8 实践标准）+ 按压反馈（亮度/位移变化 ≤120ms 可感知）。 */
.dmb-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}
.dmb-btn.danger{background:#dc2626;border-color:#dc2626;color:#fff}
/* DMB-010：拒绝改为实底红+白字（4.8:1，亮暗通用），把「安全默认」从描边弱样式升级为高辨识实底。 */
.dmb-btn[disabled]{opacity:.5;cursor:default}
/* DMB-012：禁用态保持可供性——主按钮禁用去色，避免过期卡「仅本次」仍像可点。 */
.dmb-btn.primary[disabled]{background:rgba(37,99,235,.38);border-color:transparent;color:rgba(255,255,255,.85)}
.dmb-btn.danger[disabled]{background:rgba(220,38,38,.38);border-color:transparent;color:rgba(255,255,255,.85)}
/* #6 always 二次确认：待确认态用琥珀描边提示「再点一次才生效」。 */
.dmb-btn.armed{border-color:#f59e0b;color:#f59e0b;box-shadow:0 0 0 1px rgba(245,158,11,.35)}
.dmb-armed{color:#b45309;background:rgba(245,158,11,.12)}
/* #6 队列角标：悬浮在审批卡上方，提示还有更多待审批。 */
.dmb-queue-badge{position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483001;
  background:rgba(15,23,42,.85);color:#e2e8f0;font-size:12px;padding:5px 12px;border-radius:999px;pointer-events:none}
/* 审批闪现后的非模态提示：短驻 2.5s，pointer-events:none，绝不遮挡新审批卡。 */
.dmb-recent-hint{position:fixed;top:44px;left:50%;transform:translateX(-50%);z-index:2147483002;
  background:rgba(15,23,42,.82);color:#e2e8f0;font-size:12px;padding:5px 12px;border-radius:999px;
  pointer-events:none;max-width:90vw;text-align:center}
/* A-1：决策提交失败提示（含 friendly 文案），非模态，恢复按钮后仍可重试。 */
.dmb-decision-error{margin:8px 0 0;padding:8px 10px;border-radius:8px;font-size:12.5px;line-height:1.5;
  background:#fff1f2;color:#9f1239;border:1px solid #fecdd3;word-break:break-word}
/* C-2/C-9：设置页里的 edge 启动失败 / 隧道重建失败提示（结构化状态的可行动出口）。 */
.dmb-edge-warn{margin:8px 0;padding:8px 10px;border-radius:8px;font-size:12.5px;line-height:1.5;
  background:#fff1f2;color:#9f1239;border:1px solid #fecdd3;word-break:break-word}
/* DMB-012：全局按压反馈（触屏 pointerdown 即 :active；桌面 mousedown 同样生效）。
   只做亮度/透明度类安全属性，不改布局。媒体查询限定触屏/窄屏，避免桌面 hover 交互被拖累。 */
@media (hover: none), (pointer: coarse){
  button:not([disabled]):active{filter:brightness(.86) !important}
  [role="button"]:not([disabled]):active{filter:brightness(.86) !important}
}
/* DMB-010 暗色适配：宿主暗色大概率跟随系统（prefers-color-scheme），fallback 色在这里整体换暗色配对；
   若宿主用 class 驱动主题，媒体查询不命中时保持亮色高对比（仍可读），不会更糟。 */
@media (prefers-color-scheme: dark){
  .dmb-card{background:#26262a;border-color:#57534e}
  .dmb-head{background:#2a221a;color:#fbbf24}
  .dmb-sum{color:#d1d5db;background:rgba(127,127,127,.16)}
  .dmb-pattern{color:#5eead4;background:rgba(20,184,166,.18)}
  .dmb-timer{color:#d1d5db}
  .dmb-badge{background:#4c0519;color:#fecdd3;border-color:#881337}
  .dmb-badge.normal{background:#1e1b4b;color:#c7d2fe;border-color:#3730a3}
  .dmb-toolinfo{color:#d1d5db;background:rgba(127,127,127,.14)}
  .dmb-ti-row b{color:#f3f4f6}
  .dmb-ti-risk b{color:#fda4af}
  .dmb-ti-opt b{color:#c7d2fe}
}
.dmb-settings{padding:16px;font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;width:100%;max-width:100%;box-sizing:border-box;overflow-wrap:anywhere;overflow:auto;max-height:100%;-webkit-overflow-scrolling:touch}
.dmb-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:12px 0}
.dmb-cell{border:1px solid rgba(127,127,127,.25);border-radius:12px;padding:10px 12px;background:rgba(127,127,127,.05);min-width:0;overflow-wrap:anywhere}
.dmb-cell b{display:block;font-size:19px;line-height:1.2;margin-top:2px;word-break:break-word}
.dmb-muted{color:var(--dsw-alias-label-tertiary,#666);font-size:12px;overflow-wrap:anywhere}
.dmb-addr{word-break:break-all;overflow-wrap:anywhere;font:12px/1.5 ui-monospace,Consolas,monospace;background:rgba(127,127,127,.08);padding:8px 10px;border-radius:8px;margin:8px 0;max-width:100%;box-sizing:border-box}
.dmb-qr{display:block;width:100%;max-width:180px;margin:10px auto;border-radius:10px;background:#fff;padding:6px;box-sizing:border-box}
.dmb-settings .dmb-btn{margin-top:8px;width:100%;max-width:100%;box-sizing:border-box}
.dmb-settings .dmb-device-actions .dmb-btn{width:auto;max-width:none;margin-top:0;padding:6px 10px;min-height:32px;font-size:13px}
.dmb-settings .dmb-bind .dmb-device-actions .dmb-btn{width:100%;max-width:100%;margin-top:8px;padding:9px 14px;min-height:44px;font-size:14px}
.dmb-devices,.dmb-ts,.dmb-cf,.dmb-bind,.dmb-sf{margin-top:0;border:none;padding-top:0}
.dmb-ts .dmb-device-actions{margin-top:8px;justify-content:flex-start}
.dmb-cf input{width:100%;box-sizing:border-box;margin-top:6px;padding:8px 10px;border:1px solid rgba(127,127,127,.35);
  border-radius:8px;font:inherit;font-size:13px;background:var(--dsw-specific-input-major,#fff);color:inherit}
.dmb-cf .dmb-device-actions{margin-top:8px;justify-content:flex-start}
.dmb-bind input,.dmb-sf input{width:100%;box-sizing:border-box;margin-top:6px;padding:8px 10px;border:1px solid rgba(127,127,127,.35);
  border-radius:8px;font:inherit;font-size:13px;background:var(--dsw-specific-input-major,#fff);color:inherit}
.dmb-bind .dmb-device-actions,.dmb-sf .dmb-device-actions{margin-top:8px;justify-content:flex-start}
.dmb-bind .dmb-password{font:600 18px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:2px;
  word-break:break-all;overflow-wrap:anywhere;background:rgba(127,127,127,.08);padding:10px 12px;border-radius:8px;margin:8px 0}
.dmb-pair-fallback{margin-top:12px}
.dmb-pair-fallback summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,#666);font-size:12px;padding:6px 0;list-style:none}
.dmb-pair-fallback summary::-webkit-details-marker{display:none}
.dmb-pair-fallback > p{margin:4px 0}
.dmb-sf-choice{display:flex;flex-wrap:wrap;gap:12px;margin-top:8px;font-size:13px}
.dmb-sf-choice label{display:flex;align-items:center;gap:6px;cursor:pointer}
.dmb-sf-choice input{width:auto;margin:0}
.dmb-sf a{color:#2563eb;word-break:break-all}
.dmb-sf .dmb-muted{margin-top:6px}
.dmb-devices-title{font-weight:600;font-size:13px;margin-bottom:8px}
.dmb-device{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:center;border:1px solid rgba(127,127,127,.25);
  border-radius:12px;padding:10px 12px;background:rgba(127,127,127,.05);min-width:0;overflow-wrap:anywhere;margin-bottom:8px}
.dmb-device-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 160px}
.dmb-device-name{font-weight:600;overflow-wrap:anywhere}
.dmb-device-meta{font-size:12px;color:var(--dsw-alias-label-tertiary,#666);overflow-wrap:anywhere}
.dmb-device-status{display:inline-block;font-size:11px;font-weight:600;line-height:1.5;padding:1px 8px;
  border-radius:999px;border:1px solid rgba(127,127,127,.35);color:var(--dsw-alias-label-tertiary,#666);white-space:nowrap}
.dmb-device-status.on,.dmb-device-status--on{color:#047857;border-color:#a7f3d0;background:#ecfdf5}
.dmb-device-status.off,.dmb-device-status--off{color:#6b7280;border-color:#d1d5db;background:#f3f4f6}
.dmb-device-status.revoked,.dmb-device-status--revoked{color:#b91c1c;border-color:#fecdd3;background:#fff1f2}
.dmb-device-actions{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin-left:auto}
.dmb-device-actions .dmb-btn,.dmb-settings .dmb-device-actions .dmb-btn{width:auto;max-width:none;margin-top:0;padding:6px 10px;min-height:32px;font-size:13px}
@media (max-width:420px){.dmb-device-actions{margin-left:0;width:100%}}
.dmb-notify{margin-top:16px;border-top:1px solid rgba(127,127,127,.25);padding-top:14px}
.dmb-notify-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.dmb-notify-row .dmb-btn{width:auto;max-width:none;margin-top:0;min-height:36px;padding:6px 14px}
.dmb-steps{margin:8px 0 10px;padding-left:20px;font-size:12px;color:var(--dsw-alias-label-tertiary,#666);line-height:1.6}
.dmb-steps li{margin-bottom:4px;overflow-wrap:anywhere}
/* C2 契约：网关日志只读视图（loopback 专属），等宽小字，独立内滚。 */
.dmb-logs{margin:8px 0;padding:8px 10px;border-radius:8px;background:rgba(127,127,127,.08);
  font:11.5px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;color:#4b5563;
  max-height:34vh;overflow:auto;white-space:pre-wrap;word-break:break-all}
@media (prefers-color-scheme: dark){.dmb-logs{color:#d1d5db;background:rgba(127,127,127,.16)}}

/* 设置面板分组卡片：把 8 个平铺区块归成 3 组，每组一张卡 */
.dmb-group{border:1px solid rgba(127,127,127,.2);border-radius:12px;background:rgba(127,127,127,.03);margin-bottom:16px;overflow:hidden}
.dmb-group{overflow:visible}
.dmb-group-title{font-weight:600;font-size:13px;padding:10px 14px;border-bottom:1px solid rgba(127,127,127,.12);color:var(--dsw-alias-label-primary,#111);display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;list-style:none}
.dmb-group-title::-webkit-details-marker{display:none}
.dmb-group-title::after{content:'⌄';font-size:14px;opacity:.55;transition:transform .16s ease}
.dmb-group[open]>.dmb-group-title::after{transform:rotate(180deg)}
.dmb-group-body{padding:12px 14px}
/* 配置页顶部常驻条（Star / issue）：贴在分组之上，不参与折叠 */
.dmb-starbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;justify-content:space-between;border:1px solid rgba(127,127,127,.22);border-left:3px solid #f5b400;border-radius:12px;background:linear-gradient(180deg,rgba(245,180,0,.10),rgba(245,180,0,.03));padding:11px 14px;margin-bottom:16px}
.dmb-starbar-text{display:flex;flex-direction:column;gap:3px;min-width:min(260px,100%);flex:1 1 260px}
.dmb-starbar-text b{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#111)}
.dmb-starbar-text span{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}
.dmb-starbar-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.dmb-starbar-star{background:#f5b400;border-color:#e0a400;color:#1f2937;font-weight:600}
.dmb-starbar-star:hover{background:#ffc21a}
.dmb-starbar-hide{opacity:.72}
.dmb-config-title{display:flex;align-items:center;gap:8px;font-weight:600;font-size:13px;margin-bottom:8px}
.dmb-help{position:relative;display:inline-flex;align-items:center}
.dmb-help-btn{width:18px;height:18px;min-width:18px;padding:0;border-radius:50%;border:1px solid rgba(127,127,127,.45);background:transparent;color:var(--dsw-alias-label-tertiary,#666);font:600 11px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:inline-flex;align-items:center;justify-content:center;cursor:help}
.dmb-help-pop{display:none;position:absolute;top:calc(100% + 6px);left:0;z-index:40;width:min(300px,80vw);padding:9px 11px;border-radius:9px;background:#1f2937;color:#f8fafc;font:12px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;font-weight:400;box-shadow:0 8px 24px rgba(0,0,0,.22);white-space:pre-wrap;pointer-events:none}
.dmb-help:hover .dmb-help-pop,.dmb-help:focus-within .dmb-help-pop{display:block}

/* 应用自动学习（方案 A）：配方列表紧凑排版，避免按钮在设置抽屉里被拉成整行 */
.dmb-learn-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:10px 0 8px;font-size:12px}
.dmb-learn-head .dmb-btn{width:auto;max-width:none;margin:0;min-height:36px;padding:4px 10px;font-size:12px}
.dmb-learn-list{margin:8px 0;display:flex;flex-direction:column;gap:6px}
.dmb-learn-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid rgba(127,127,127,.18);border-radius:8px;font-size:12px}
.dmb-agent-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 8px;border:1px solid rgba(127,127,127,.18);border-radius:8px;font-size:12px}
.dmb-agent-row .dmb-input{width:auto;max-width:none;margin:0;min-height:36px;padding:5px 6px;font-size:12px;flex:0 1 130px}
.dmb-agent-row .dmb-agent-kw{flex:1 1 200px}
.dmb-agent-row .dmb-agent-note{flex:1 1 160px}
.dmb-agent-row .dmb-input[type=checkbox]{flex:0 0 auto;width:auto;min-height:0}
.dmb-agent-try{flex:1 1 240px}
.dmb-agent-try{flex:1 1 260px;width:auto;max-width:none;margin:0;min-height:36px;padding:5px 8px;font-size:12px}
.dmb-learn-row .dmb-btn{width:auto;max-width:none;margin:0;min-height:36px;padding:5px 8px;font-size:12px}
.dmb-learn-app{font-weight:600}
.dmb-learn-status{color:var(--dsw-alias-label-tertiary,#666);font-size:11px}

/* 窄屏设置抽屉：改成「列表 → 详情」两级导航（逻辑见 installSettingsNav）。
   宿主的设置抽屉是「左导航 + 右内容」双栏固定布局，360dp 下导航吃掉大半宽度、
   内容只剩一点点，文字叠在一起。窄屏下这里改为：
     列表态：只显示导航，导航占满抽屉；
     详情态：抽屉铺满视口、内容占满宽度、导航隐藏，左上角出现返回箭头。
   注意：不用 @media 判宽，而是由 JS 打 data-dmb-narrow。
   原因（真机实测）：华为浏览器开「桌面版网站」时 UA 是桌面 UA、viewport meta 被忽略，
   布局宽度固定 980px 再整体缩放，max-width 媒体查询全部不生效。
   JS 用 screen.width 判设备宽度，比媒体查询可靠。
   其余选择器基于 CSS-module 语义后缀（_nav/_content/_options），跨构建稳定。 */
[data-dmb-settings][data-dmb-narrow="1"][data-dmb-mode="list"] [data-dmb-content]{display:none !important}
[data-dmb-settings][data-dmb-narrow="1"][data-dmb-mode="list"] [data-dmb-nav]{
  width:100% !important;max-width:none !important;flex:1 1 auto !important}
[data-dmb-settings][data-dmb-narrow="1"][data-dmb-mode="detail"]{
  width:100vw !important;max-width:100vw !important}
[data-dmb-settings][data-dmb-narrow="1"][data-dmb-mode="detail"] [data-dmb-nav]{display:none !important}
[data-dmb-settings][data-dmb-narrow="1"][data-dmb-mode="detail"] [data-dmb-content]{
  width:100% !important;max-width:none !important;flex:1 1 auto !important}
[data-dmb-settings] [data-dmb-content] [class*="_options"]{overflow-x:hidden !important}
/* DMB-019：宿主新版设置抽屉（panel 子元素 navTitle/nav/header/options）的适配。
   ① 内容区绑定到 _options（bind 侧），list 态隐藏、detail 态全宽沿用上面通用规则；
   ② 新版 navList 是横向一排 navCell（grid 204px+156px 双栏 + 列向溢出），
      360px 下「Mobile Agent」等后半段被排到视口外（x≈600）完全点不到。
      这里在 data-dmb-settings（即窄屏补丁已 bind）范围内把导航纵向化。 */
[data-dmb-settings] [class*="_panel"]{grid-template-columns:1fr !important;overflow-y:auto !important}
[data-dmb-settings] [class*="_navList"]{
  display:flex !important;flex-direction:column !important;width:100% !important}
[data-dmb-settings] [class*="_navCell"]{width:100% !important;box-sizing:border-box !important}
.dmb-nav-back{position:fixed;z-index:2147482140;display:flex;align-items:center;justify-content:center;
  width:40px;height:40px;border-radius:50%;border:1px solid rgba(127,127,127,.35);
  background:rgba(127,127,127,.14);color:inherit;font-size:22px;line-height:1;cursor:pointer;
  -webkit-tap-highlight-color:transparent;backdrop-filter:blur(6px)}
.dmb-nav-back:active{background:rgba(127,127,127,.28)}
/* 图标按钮保圆：宿主注入的全局 button{min-height:40px} 会把 36x36 的图标按钮
   撑成 36x40、28x28 撑成 28x40，视觉上就是椭圆。这里只对运行时标记过的按钮
   取消 min-height 并强制正方形（见 installIconButtonFix），文字按钮不受影响。 */
button[data-dmb-icon]{min-height:0 !important;aspect-ratio:1 / 1 !important;
  display:inline-flex !important;align-items:center !important;justify-content:center !important;padding:0 !important}
/* DMB：折叠钮等图标按钮的 svg 被宿主设了 margin/定位导致偏心（截图问题 2），
   图标按钮内的 svg 一律取消 margin 并由 flex 居中。 */
button[data-dmb-icon] > svg{margin:0 !important;position:static !important}
button[data-dmb-icon][data-dmb-tiny]{min-width:24px !important;min-height:24px !important}
/* DMB-020：窄屏模型选择器只保留通用模型图标。宿主会把当前模型短名放进
   triggerLabel；手机端隐藏名称和推理等级，避免暴露节段名称并挤压右侧控件。 */
@media (max-width:900px){
  button[aria-label*="选择模型"],button[aria-label*="Select model"]{
    width:28px !important;min-width:28px !important;max-width:28px !important;
    min-height:28px !important;height:28px !important;padding:0 !important;
    display:inline-flex !important;align-items:center !important;justify-content:center !important;
    aspect-ratio:1 / 1 !important;overflow:hidden !important}
  button[aria-label*="选择模型"] [class*="_triggerLabel"],
  button[aria-label*="选择模型"] [class*="_triggerEffort"],
  button[aria-label*="Select model"] [class*="_triggerLabel"],
  button[aria-label*="Select model"] [class*="_triggerEffort"]{display:none !important}
  button[aria-label*="选择模型"] > [class*="_triggerIcon"],
  button[aria-label*="Select model"] > [class*="_triggerIcon"]{
    display:flex !important;position:static !important;margin:0 !important;
    width:16px !important;height:16px !important;flex:0 0 16px !important}
  button[aria-label*="选择模型"] > svg,
  button[aria-label*="Select model"] > svg{
    display:block !important;position:static !important;margin:0 !important;
    width:16px !important;height:16px !important;flex:0 0 16px !important}
  button[aria-label*="选择模型"] [class*="_chevron"],
  button[aria-label*="Select model"] [class*="_chevron"]{display:none !important}
}
/* DMB-022：报障 1 的根因。宿主 ConversationRoot 在 active 阶段给 composerSeat 加了
   will-change:transform（为了 backdrop blur 采样对话流），而 will-change:transform 会让
   该元素成为 position:fixed 后代的包含块。插件把提问卡片改成 fixed inset:0 后，卡片
   不再贴视口，而是贴在 composer 顶边（y≈718）往下铺 100dvh —— 整张卡落在视口外，
   于是「弹出时先白屏，往上滑才看到卡片」，并且卡片把文档撑高、页面能滚进空白。
   窄屏下摘掉这个包含块属性，卡片才能真正铺满视口。 */
html[data-dmb-narrow="1"] [class*="_composerSeat"],
html[data-dmb-narrow="1"] [data-dsh-claude-part="composer-seat"]{
  will-change:auto !important;contain:none !important}
/* DMB-023：报障 3 的根因。宿主的 composerSeat 是 sticky 且就挂在 _scrollBody 里面，
   于是「对话滚动容器」一直延伸到视口底部，把 composer 那 ~146px 也算进自己的
   滚动区；滚动条的滑块行程因此按整段（对话 + composer）算 —— 滑到底时压在
   composer 的指标行上，滑到顶时又贴着对话顶部，正是用户说的「滑块像按整页算、
   往上滑却停在会话记录上边界」。

   手机上的滚动条是覆盖式（overlay）滚动条：不占布局宽度（offsetWidth-clientWidth
   == 0），::-webkit-scrollbar-track 的 margin 只挪绘制位置、不改滑块行程，实测
   无效。所以这里改成结构性方案：active 阶段把 composer 座位钉到视口底部，同时把
   滚动容器高度减掉座位高度 —— 滚动容器物理上只覆盖对话区，滑块行程自然只落在
   对话记录范围内。--dmb-seat-h 由 installSeatHeightProbe 用 ResizeObserver
   实时写入（草稿变高、输入法弹出都会改变座位高度）。
   只命中「装着 composer 的那个滚动容器」，且排除宿主自己的 overlay 视图变体
   （那种变体里座位本来就是 absolute、容器不滚），避免波及设置页等其他 _scrollBody。
   hero（新会话、输入框居中）阶段座位是 static 且靠 flex 居中，不能动。
   座位一旦 fixed 就又成了 fixed 后代的包含块，会把提问卡片（DMB-022）重新按回座位
   顶边，所以两条规则都用 :not([data-dmb-question]) 让位：卡片打开期间座位退回
   sticky、滚动容器恢复满高；那时卡片铺满视口，滚动条落在哪都看不见。 */
html[data-dmb-narrow="1"]:not([data-dmb-question]) [data-phase="active"] [class*="_composerSeat"],
html[data-dmb-narrow="1"]:not([data-dmb-question]) [data-content-phase="active"] [class*="_composerSeat"]{
  position:fixed !important;left:0 !important;right:0 !important;bottom:0 !important;
  top:auto !important;margin-top:0 !important;z-index:9 !important}
html[data-dmb-narrow="1"]:not([data-dmb-question]) [data-phase="active"] [class*="_scrollBody"]:has(> [class*="_composerSeat"]):not(:has([data-conversation-composer-overlay])),
html[data-dmb-narrow="1"]:not([data-dmb-question]) [data-content-phase="active"] [class*="_scrollBody"]:has(> [class*="_composerSeat"]):not(:has([data-conversation-composer-overlay])){
  height:calc(100% - var(--dmb-seat-h,0px)) !important;flex:none !important}
/* DMB-024：DMB-023 的回归修复。「正在思考」条由宿主 dsh-claude 皮肤按
   bottom:calc(var(--dsh-composer-height,0px) + var(--dsh-composer-fade-h,40px) + 16px + 1px)
   钉在对话流里（实测 203px）；它的背景是不透明的 --dsh-claude-canvas。DMB-023 把
   composer 座位摘出滚动容器、滚动容器压短 --dmb-seat-h 后，宿主这个偏移仍然按老
   容器算，sticky 条被推上去 56px，正好压住推理卡片最后一行（实测重叠 32px）。
   现在滚动容器的底边本身就是 composer 顶边，不需要再让这个条额外上浮：归零即可。
   只命中 narrow + 装着 running-content 的容器，避开 CSS-module hash（V4vHZW_）。 */
html[data-dmb-narrow="1"] :has(> [data-dsh-claude-part="running-content"]){
  bottom:0 !important}
/* DMB-027：报障「输入框附近的布局有些错乱」（360dp hero 截图实测 5 处，全部在
   composer 卡片内外）：
   1) 插件自己的 @media(max-width:900px){button{min-height:40px}} 把皮肤的
      .dsh-claude-segment（Read/Edit/Auto/Yolo 胶囊）撑到 44px 高，和 32px 的 + 钮
      错位，还把手机模式 chip 挤到折行的第二行；effort 钮同病（53x40 vs 28x28）。
   2) 模型钮显示被裁成「q…」的模型短名 —— 皮肤用的是 .dsh-claude-swap-label，
      DMB-020 只隐藏宿主的 _triggerLabel，没盖住它。
   3) 发送钮停在行中间，右侧留白（皮肤 trailing 组没有 margin-left:auto）。
   4) heroWorkspaceRow（工作区/分支行）宿主 margin-top:-24px 且 z:1，被 z:2 的
      不透明卡片压住上沿 16px —— 截图里「main」分支标签被卡片底边裁断。
   实测（.tmp/probe-ws4.js，CDP 360x800）：以下规则生效后 modes 226x28 与 + 钮
   对齐、chip 回到卡内单行、发送钮贴右（x 116→293）、模型钮 28x28 显示 ✦、
   工作区行完整落在卡片下方无裁切。
   限定 body[data-dsh-claude-style]：这些类名都是皮肤的，宿主原生 UI 由 DMB-020
   的 @media 规则负责。heroWorkspaceRow 用 [class*="…"] 命中，CSS-module hash
   （an3WzG_）随构建变化不能写死。 */
html[data-dmb-narrow="1"] body[data-dsh-claude-style] [data-dsh-claude-composer-toolbar] .dsh-claude-segment{
  min-height:0 !important}
html[data-dmb-narrow="1"] body[data-dsh-claude-style] [data-dsh-claude-composer-toolbar] .dsh-claude-effort-btn{
  min-height:28px !important}
/* 模型钮收成 28x28 纯图标：短名隐藏（aria-label 仍带模型名，选择面板里有当前值），
   用 ::before 补一个通用星形图标，避免空钮。DMB-020 同款思路，皮肤类名版。 */
html[data-dmb-narrow="1"] body[data-dsh-claude-style] [data-dsh-claude-composer-toolbar] .dsh-claude-model-seat .dsh-claude-model-btn{
  width:28px !important;min-width:28px !important;max-width:28px !important;
  height:28px !important;min-height:28px !important;aspect-ratio:1 / 1 !important;
  overflow:hidden !important}
html[data-dmb-narrow="1"] body[data-dsh-claude-style] .dsh-claude-model-btn .dsh-claude-swap-label{
  display:none !important}
html[data-dmb-narrow="1"] body[data-dsh-claude-style] .dsh-claude-model-btn::before{
  content:"\\2726";font-size:15px;line-height:1}
/* 发送钮推到行尾。 */
html[data-dmb-narrow="1"] body[data-dsh-claude-style] [data-dsh-claude-composer-toolbar] [class*="_trailing"] > [class*="_primary"]{
  margin-left:auto !important}
/* 工作区行不再藏到卡片底下：取消负 margin，允许折行（git 工作区里分支 + 新建
   工作树本来就放不下）。 */
html[data-dmb-narrow="1"] div[class*="heroWorkspaceRow"]{
  flex-wrap:wrap !important;margin-top:0 !important}
/* DMB-028：报障「加号弹出的菜单列表一直是空的」。宿主 [data-trigger-menu] 的内联
   max-height 由 useAnchoredMaxHeight 按锚点矩形与视口实时计算；真机上 IME 弹出/
   visualViewport 变化期间该算式可能得到塌缩值（列表可视高度≈0 → 看起来是空列表；
   根因需真机事件日志确认）。窄屏先用 !important 把内联样式钳到视口相对值：
   60vh 在 684px 视口 ≈ 410px，与宿主正常计算值 400px 等价（正常时无感知），
   塌缩时兜底救回整个菜单的可视高度。 */
html[data-dmb-narrow="1"] [data-trigger-menu]{
  max-height:min(60vh, 400px) !important}
/* 窄屏侧栏：宿主是桌面双栏布局，侧栏展开时占 ~280px，360dp 下主内容只剩几十像素。
   收起态（默认态）是 56px 细条，留在宿主 grid 流里即可，不能 fixed 也不能带
   全屏 scrim（否则右侧主会话窗口永远蒙灰）；只有展开态才改成浮层 + 全屏遮罩。
   展开态打在宿主侧栏根上的 data-dmb-overlay 由 installSidebarState 维护：
   宿主新版把展开根的 _quietBars/_collapsed 类都摘掉了，旧的类名选择器打不到展开态。 */
html[data-dmb-narrow="1"] [class*="_root"][class*="_quietBars"]{
  overflow-y:auto;overscroll-behavior:contain}
/* DMB-021：宿主 dsh-claude 皮肤给所有 [role="dialog"] 加了
   max-height:calc(100vh - 48px) / max-width:calc(100vw - 48px)（--dsh-claude-page-height
   在窄屏为空 → 回退 100vh）。侧栏根正好是 role=dialog，于是展开态只有 816px 高，
   下面露出 48px 的 sidebarCol 底色（灰带，报障 2）。这里把对话尺寸限制摘掉。 */
html[data-dmb-narrow="1"] [data-dmb-overlay]{
  position:fixed !important;left:0;top:0;bottom:0;z-index:1050 !important;
  height:auto !important;max-height:none !important;max-width:none !important;
  box-shadow:0 0 0 100vmax rgba(0,0,0,.42), 0 18px 40px rgba(0,0,0,.3);
  overflow-y:auto;overscroll-behavior:contain}
html[data-dmb-narrow="1"][data-dmb-sidebar-open="1"] [class*="_frame"]{
  grid-template-columns:0px minmax(0,1fr) 0px !important}
/* DMB-018：宿主 drawer 模式（_frame[data-sidebar-drawer]）下 sidebarCol 自带
   transform + z-index:71 的层叠上下文，打在侧栏根上的 z-index:1050 困在里面，
   压不过 body 直属的 .dmb-scrim(1049) → 展开态下遮罩反而盖住侧栏本身，
   点会话行全部落在 scrim 上（表现为只能收起、无法切换会话）。
   展开时把 sidebarCol 整列提到 scrim 之上（实测 sidebarCol 的祖先无层叠上下文，
   其 z-index 直接参与根级比较）。 */
html[data-dmb-narrow="1"][data-dmb-sidebar-open="1"] [class*="_sidebarCol"]{
  z-index:1051 !important}
/* 侧栏展开时盖在内容上的一层透明点击层：灰色来自上面的 box-shadow，
   本层只负责接住「点灰色区域」的点击 → 收起侧栏（并阻止穿透到被遮住的内容）。 */
.dmb-scrim{position:fixed;top:0;right:0;bottom:0;left:0;z-index:1049;background:transparent;display:none;
  -webkit-tap-highlight-color:transparent;touch-action:manipulation}
/* 宿主「提问卡片」（dsh-client-ui-user-questions）：窄屏下会被挤在会话列里，
   标题/选项还被宿主的 scroll-timeline 裁剪动画用负 margin 压住，出现文字重叠。
   这里把它改成真正的全屏页：frame 固定铺满视口，header/footer 不滚，中间
   [data-question-scroll] 单独上下滚动；标题和选项描述取消裁剪动画、完整换行。
   结构钩子用 frame 上的 data-question-key 及其直接子元素，不依赖 CSS-module
   hash 前缀；PlanReviewPanel 用的是 data-plan-review-key，不会被误伤。 */
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item,
html[data-dmb-narrow="1"] [data-question-key]{
  position:fixed!important;inset:var(--dmb-q-top,0px) 0 0 0!important;z-index:2147482300!important;
  box-sizing:border-box!important;display:flex!important;align-items:stretch!important;
  justify-content:center!important;width:100vw!important;max-width:100vw!important;
  height:calc(100dvh - var(--dmb-q-top,0px))!important;max-height:calc(100dvh - var(--dmb-q-top,0px))!important;margin:0!important;padding:0!important;
  background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform,#fff))!important;
  overflow:hidden!important}
/* 点宿主自带的收起钮时不能只剩一张空白全屏页：收起态改成底部小条。 */
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item[data-dmb-question-minimized="1"],
html[data-dmb-narrow="1"] [data-question-key][data-dmb-question-minimized="1"]{
  inset:auto 8px calc(env(safe-area-inset-bottom) + 8px) 8px!important;
  width:auto!important;max-width:none!important;height:auto!important;
  max-height:min(40dvh,320px)!important;border-radius:16px!important;
  background:transparent!important;overflow:visible!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item[data-dmb-question-minimized="1"] > section,
html[data-dmb-narrow="1"] [data-question-key][data-dmb-question-minimized="1"] > section{
  height:auto!important;max-height:min(40dvh,320px)!important;border-radius:16px!important;
  border:1px solid rgba(127,127,127,.16)!important;
  box-shadow:0 12px 32px rgba(0,0,0,.22)!important;
  background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform,#fff))!important;
  overflow:hidden!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item[data-dmb-question-minimized="1"] > section > header,
html[data-dmb-narrow="1"] [data-question-key][data-dmb-question-minimized="1"] > section > header{
  min-height:0!important;padding:10px 12px 10px 8px!important;border-bottom:0!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item > section,
html[data-dmb-narrow="1"] [data-question-key] > section{
  box-sizing:border-box!important;display:flex!important;flex-direction:column!important;
  width:100%!important;max-width:100%!important;height:100%!important;max-height:none!important;
  margin:0!important;padding:0!important;border:0!important;border-radius:0!important;
  box-shadow:none!important;background:transparent!important;overflow:hidden!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item > section > header,
html[data-dmb-narrow="1"] [data-question-key] > section > header{
  flex:0 0 auto!important;box-sizing:border-box!important;display:flex!important;
  align-items:flex-start!important;justify-content:space-between!important;gap:8px!important;
  min-height:56px!important;padding:calc(env(safe-area-inset-top) + 12px) 12px 10px 8px!important;
  border-bottom:1px solid rgba(127,127,127,.16)!important;
  background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform,#fff))!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item > section > header > div:last-child,
html[data-dmb-narrow="1"] [data-question-key] > section > header > div:last-child{
  flex:0 1 auto!important;min-width:0!important;display:flex!important;align-items:center!important;
  justify-content:flex-end!important;flex-wrap:wrap!important;gap:4px 2px!important;margin-left:auto!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item > section > [data-question-scroll],
html[data-dmb-narrow="1"] [data-question-key] > section > [data-question-scroll]{
  flex:1 1 auto!important;min-height:0!important;overflow-y:auto!important;overflow-x:hidden!important;
  -webkit-overflow-scrolling:touch!important;overscroll-behavior:contain!important;
  padding-bottom:12px!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item > section > footer,
html[data-dmb-narrow="1"] [data-question-key] > section > footer{
  flex:0 0 auto!important;box-sizing:border-box!important;display:flex!important;
  align-items:center!important;justify-content:space-between!important;flex-wrap:wrap!important;
  gap:8px!important;margin:0!important;
  padding:8px 12px calc(env(safe-area-inset-bottom) + 12px)!important;
  border-top:1px solid rgba(127,127,127,.16)!important;
  background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform,#fff))!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item > section > footer button,
html[data-dmb-narrow="1"] [data-question-key] > section > footer button{flex:0 0 auto!important}
/* 全屏后右侧的收起/关闭仍可用；返回按钮复用宿主的关闭动作，放在 header 最左侧。 */
.dmb-question-back{flex:0 0 auto!important;display:inline-flex!important;align-items:center!important;
  justify-content:center!important;width:40px!important;height:40px!important;min-width:40px!important;
  min-height:40px!important;margin:0 2px 0 0!important;padding:0 0 4px!important;border:0!important;
  border-radius:50%!important;background:transparent!important;color:var(--dsw-alias-label-primary,#111)!important;
  font:400 30px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif!important;
  cursor:pointer!important;-webkit-tap-highlight-color:transparent!important}
.dmb-question-back:active{background:rgba(127,127,127,.14)!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_eyebrow"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_eyebrow"]{
  margin:0 0 4px!important;font-size:12px!important;line-height:1.4!important;
  white-space:normal!important;overflow-wrap:anywhere!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_headingBlock"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_headingBlock"]{
  flex:1 1 auto!important;min-width:0!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_questionTitle"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_questionTitle"]{
  margin:8px 16px 0!important;padding:0!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_questionTitle"][data-expanded],
html[data-dmb-narrow="1"] [data-question-key] [class*="_questionTitle"][data-expanded]{
  padding-bottom:0!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item h2,
html[data-dmb-narrow="1"] [data-question-key] h2{
  margin:0!important;font-size:16px!important;line-height:1.5!important;font-weight:600!important;
  white-space:normal!important;overflow:visible!important;text-overflow:clip!important;
  overflow-wrap:anywhere!important;word-break:break-word!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_detail"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_detail"]{
  margin:0 16px 8px!important;overflow-wrap:anywhere!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_options"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_options"]{
  padding:4px 8px!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-option-row],
html[data-dmb-narrow="1"] [data-question-key] [data-option-row]{
  min-height:0!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-option-row] > button,
html[data-dmb-narrow="1"] [data-question-key] [data-option-row] > button{
  box-sizing:border-box!important;width:100%!important;min-height:44px!important;
  align-items:flex-start!important;gap:10px!important;padding:10px 8px!important;text-align:left!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-option-line],
html[data-dmb-narrow="1"] [data-question-key] [data-option-line]{
  display:flex!important;align-items:baseline!important;flex-wrap:wrap!important;
  gap:2px 6px!important;min-width:0!important;max-width:100%!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-option-line] > span,
html[data-dmb-narrow="1"] [data-question-key] [data-option-line] > span{
  white-space:normal!important;overflow-wrap:anywhere!important;word-break:break-word!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-option-row] > button > span:nth-child(2),
html[data-dmb-narrow="1"] [data-question-key] [data-option-row] > button > span:nth-child(2){
  flex:1 1 auto!important;min-width:0!important;display:block!important}
/* 宿主用负 margin + clip-path/mask 制造“收起一行”的假象；全屏页直接显示全文，
   否则这些动画会在窄屏把标题和选项描述压到下一行上。 */
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_titlePreview"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_titlePreview"],
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-option-description],
html[data-dmb-narrow="1"] [data-question-key] [data-option-description]{
  max-height:none!important;width:auto!important;max-width:100%!important;
  margin:0!important;padding:0!important;overflow:visible!important;
  animation:none!important;scroll-timeline:none!important;clip-path:none!important;
  -webkit-mask-image:none!important;mask-image:none!important;
  white-space:pre-wrap!important;overflow-wrap:anywhere!important;word-break:break-word!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-option-description],
html[data-dmb-narrow="1"] [data-question-key] [data-option-description]{
  display:block!important;margin-top:2px!important;line-height:1.45!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-option-row][data-expanded] > button,
html[data-dmb-narrow="1"] [data-question-key] [data-option-row][data-expanded] > button{
  padding-bottom:10px!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_copyToggle"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_copyToggle"]{
  display:none!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_progress"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_progress"],
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_waitStatus"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_waitStatus"],
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_waitButton"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_waitButton"]{
  white-space:normal!important;max-width:100%!important}
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [class*="_footerActions"],
html[data-dmb-narrow="1"] [data-question-key] [class*="_footerActions"]{
  flex-wrap:wrap!important;gap:8px!important}
/* DMB-025：第三方 dsh-claude-style 的「重绘提问卡片」（pref questionCard）会把
   section 从 frame 里搬到对话流末尾的 .dsh-claude-question-flow-item，frame 上留
   data-dsh-claude-question-relocated。插件自己的 [data-dsh-claude-question-relocated]
   {display:none} 不带 !important，压不过上面全屏规则的 !important → 空 frame 仍被
   铺成整屏白底，真卡片压在它下面，表现就是「一提问就白屏」。
   这里按 3 属性特异性（与书写顺序无关地）压过上面 [data-question-key] /
   [class*="wnLwla_frame"] / .wnLwla_frame 三条同元素规则，把搬空的 frame 彻底藏掉；
   全屏改由上面每条规则新增的 .dsh-claude-question-flow-item 双胞胎选择器接管。 */
html[data-dmb-narrow="1"] [data-question-key][data-dsh-claude-question-relocated],
html[data-dmb-narrow="1"] [class*="wnLwla_frame"][data-dsh-claude-question-relocated],
html[data-dmb-narrow="1"] .wnLwla_frame[data-dsh-claude-question-relocated]{
  display:none!important;position:static!important;inset:auto!important;z-index:auto!important;
  width:0!important;height:0!important;max-width:0!important;max-height:0!important;
  margin:0!important;padding:0!important;border:0!important;border-radius:0!important;
  background:transparent!important;box-shadow:none!important;overflow:visible!important}
/* 插件把宿主 header 整块 display:none，另把 body 首块当自己的小标题（表头底色 +
   下边框）。全屏页需要 header 里的返回/收起/关闭钮，上面已强制显示，这里抹平那份
   重复标题条的装饰，避免出现两条标题。 */
html[data-dmb-narrow="1"] .dsh-claude-question-flow-item [data-question-scroll] > div:first-child{
  padding:0!important;border-bottom:0!important;background:transparent!important;
  box-shadow:none!important}
/* 宿主现网提问卡片改用 CSS-module 类名 wnLwla_*（div 结构：
   [class*="wnLwla_frame"] > [class*="wnLwla_card"] > header/body/footer），
   旧的 [data-question-key] 选择器在新宿主上全部落空：卡片被卡在 60vh 的会话列里、
   标题被吸顶 tab 挡住且中间滚不动，正是报障现象。下面用同一套全屏策略覆盖新结构，
   收起态由 installQuestionFullscreen 写在 frame 上的 data-dmb-question-minimized 驱动。 */
/* 卡片铺满视口后，文档本身不能再滚：否则用户仍能把整页拖进卡片下方的空白区。 */
html[data-dmb-question]{
  overflow:hidden !important;height:100% !important;overscroll-behavior:none !important}
html[data-dmb-question] body{
  overflow:hidden !important;height:100% !important;overscroll-behavior:none !important}
/* 报障 1 里那个悬空的圆箭头就是宿主自己的「回到底部」按钮（V4vHZW_toBottom，
   position:fixed + z-index:2）。卡片所在的 composerSeat 是 z-index:9 的层叠上下文，
   卡片的 2147482300 被困在里面，压不过这个按钮 → 它飘在卡片正中间。
   全屏卡片打开时「回到底部」本来也没有意义，直接藏掉。 */
html[data-dmb-question] [class*="_toBottom"]{
  display:none !important}
/* 顶部让出宿主的标签栏 + 会话头（--dmb-q-top 由 installQuestionFullscreen 写入
   对话区上沿）：卡片若从 0 开始铺，标题会被宿主的 tab 条压住。 */
html[data-dmb-narrow="1"] [class*="wnLwla_frame"]{
  position:fixed!important;inset:var(--dmb-q-top,0px) 0 0 0!important;z-index:2147482300!important;
  box-sizing:border-box!important;display:flex!important;align-items:stretch!important;
  justify-content:center!important;width:100vw!important;max-width:100vw!important;
  height:calc(100dvh - var(--dmb-q-top,0px))!important;max-height:calc(100dvh - var(--dmb-q-top,0px))!important;margin:0!important;padding:0!important;
  background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform,#fff))!important;
  overflow:hidden!important}
/* e2e/reg4-batch4-ux-stability.mjs UX-03 以字面量 .wnLwla_frame 探测规则存在。
   注意它与上一条同特异性、且在文档里更靠后，所以这里必须写同一套 inset。 */
html[data-dmb-narrow="1"] .wnLwla_frame{
  position:fixed!important;inset:var(--dmb-q-top,0px) 0 0 0!important;width:100vw!important}
html[data-dmb-narrow="1"] [class*="wnLwla_frame"][data-dmb-question-minimized="1"]{
  inset:auto 8px calc(env(safe-area-inset-bottom) + 8px) 8px!important;
  width:auto!important;max-width:none!important;height:auto!important;
  max-height:min(40dvh,320px)!important;border-radius:16px!important;
  background:transparent!important;overflow:visible!important}
html[data-dmb-narrow="1"] [class*="wnLwla_card"]{
  box-sizing:border-box!important;display:flex!important;flex-direction:column!important;
  width:100%!important;max-width:100%!important;height:100%!important;max-height:none!important;
  margin:0!important;padding:0 0 10px!important;border:0!important;border-radius:0!important;
  box-shadow:none!important;
  background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform,#fff))!important;
  overflow:hidden!important}
html[data-dmb-narrow="1"] [class*="wnLwla_frame"][data-dmb-question-minimized="1"] [class*="wnLwla_card"]{
  height:auto!important;max-height:min(40dvh,320px)!important;border-radius:16px!important;
  border:1px solid rgba(127,127,127,.16)!important;box-shadow:0 12px 32px rgba(0,0,0,.22)!important;
  overflow:hidden!important}
html[data-dmb-narrow="1"] [class*="wnLwla_header"]:not([class*="Actions"]){
  flex:0 0 auto!important;box-sizing:border-box!important;display:flex!important;
  align-items:flex-start!important;justify-content:space-between!important;gap:8px!important;
  min-height:56px!important;padding:calc(env(safe-area-inset-top) + 12px) 12px 10px 16px!important;
  border-bottom:1px solid rgba(127,127,127,.16)!important;
  background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform,#fff))!important}
html[data-dmb-narrow="1"] [class*="wnLwla_frame"][data-dmb-question-minimized="1"] [class*="wnLwla_header"]:not([class*="Actions"]){
  min-height:0!important;padding:10px 12px 10px 8px!important;border-bottom:0!important}
html[data-dmb-narrow="1"] [class*="wnLwla_headerActions"]{
  flex:0 1 auto!important;min-width:0!important;display:flex!important;align-items:center!important;
  justify-content:flex-end!important;flex-wrap:wrap!important;gap:4px 2px!important;margin-left:auto!important}
/* 「收起」等文字按钮不要把字挤成竖排。 */
html[data-dmb-narrow="1"] [class*="wnLwla_headerActions"] [class*="wnLwla_iconButton"]{
  width:auto!important;min-width:24px!important;height:24px!important;
  padding:0 6px!important;white-space:nowrap!important}
html[data-dmb-narrow="1"] [class*="wnLwla_headingBlock"]{
  flex:1 1 auto!important;min-width:0!important}
html[data-dmb-narrow="1"] [class*="wnLwla_body"]{
  flex:1 1 auto!important;min-height:0!important;display:flex!important;flex-direction:column!important;
  overflow-y:auto!important;overflow-x:hidden!important;
  -webkit-overflow-scrolling:touch!important;overscroll-behavior:contain!important;
  padding-bottom:12px!important}
html[data-dmb-narrow="1"] [class*="wnLwla_footer"]:not([class*="Actions"]){
  flex:0 0 auto!important;box-sizing:border-box!important;display:flex!important;
  align-items:center!important;justify-content:space-between!important;flex-wrap:wrap!important;
  gap:8px!important;margin:0!important;
  padding:8px 12px calc(env(safe-area-inset-bottom) + 12px)!important;
  border-top:1px solid rgba(127,127,127,.16)!important;
  background:var(--dsw-specific-input-major,var(--dsw-alias-bg-module-platform,#fff))!important}
html[data-dmb-narrow="1"] [class*="wnLwla_footerActions"],
html[data-dmb-narrow="1"] [class*="wnLwla_pager"]{flex-wrap:wrap!important;gap:8px!important}
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_title"],
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] h2,
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_detail"],
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_optionLine"],
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_optionLabel"],
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_optionCopy"]{
  white-space:normal!important;overflow:visible!important;text-overflow:clip!important;
  max-width:100%!important;overflow-wrap:anywhere!important;word-break:break-word!important;
  animation:none!important;scroll-timeline:none!important;clip-path:none!important;
  -webkit-mask-image:none!important;mask-image:none!important}
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_optionLine"]{
  display:flex!important;align-items:baseline!important;flex-wrap:wrap!important;gap:2px 6px!important}
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_option"]{min-height:0!important}
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_optionCopy"]{
  display:block!important;margin-top:2px!important;line-height:1.45!important}
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_progress"],
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_waitStatus"],
html[data-dmb-narrow="1"] [class*="wnLwla_frame"] [class*="wnLwla_waitButton"]{
  white-space:normal!important;max-width:100%!important}
/* 窄屏收起态 rail 空白处的「› 展开」提示：放在左下角头像正上方，点击该空白区域即展开侧栏。 */
.dmb-rail-hint{position:fixed;z-index:1040;left:8px;bottom:calc(74px + env(safe-area-inset-bottom,0px));width:40px;display:none;
  flex-direction:column;align-items:center;gap:2px;color:#5d646e;
  font-size:11px;line-height:1.2;pointer-events:none;user-select:none}
/* DMB-015：字号 10→11px；颜色弃用 label-tertiary token（宿主解析为 #81858c，3.71:1 不达 AA），
   固定 #5d646e ≈ 5.6:1 on white，暗色下 on #1c1c1e ≈ 4.9:1。 */
.dmb-rail-hint .chev{font-size:20px;line-height:1}
/* IME/软键盘升起（html[data-dmb-ime] 由 installRailOpenShortcut 维护）：
   ① 藏起「› 展开」提示 —— Android 布局视口随键盘一起缩小，fixed 提示会叠在 rail 图标上；
   ② 隐藏收起 rail 底部的用户头像让位，缓解「更多工具」等入口被挤压重叠。 */
html[data-dmb-narrow="1"][data-dmb-ime="1"] .dmb-rail-hint{display:none!important}
html[data-dmb-narrow="1"][data-dmb-ime="1"] [class*="_sidebarCol"] [class*="avatar" i]{display:none!important}
/* composer 工具行左侧的「手机模式」小图标：通过 conversation.input.left slot 注册
   视觉模仿 Windows-MCP 的 pill：无边框透明底、灰色文字、左侧状态圆点、线性 SVG 图标。 */
.dmb-phone-mode{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px;
  border:none;border-radius:var(--dsw-radius-sm,8px);background-color:transparent;
  color:var(--dsw-alias-label-secondary,#5b6580);font:inherit;font-size:13px;font-weight:500;line-height:20px;
  cursor:pointer;white-space:nowrap;user-select:none;
  transition:background-color .1s ease,opacity .14s ease}
@media (hover:hover){.dmb-phone-mode:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}}
.dmb-phone-mode:active{transform:translateY(.5px)}
.dmb-phone-mode:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d5cfe);outline-offset:1px}
/* 左侧状态圆点：红=未启用（电脑模式），绿=已切到手机模式。 */
.dmb-phone-dot{width:6px;height:6px;border-radius:999px;flex:none;
  background:var(--dsw-alias-state-error-primary,#e5484d);transition:background-color .18s ease,box-shadow .18s ease}
.dmb-phone-mode[data-on="1"] .dmb-phone-dot{background:var(--dsw-alias-state-success-primary,#30a46c);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary,#30a46c) 22%,transparent)}
/* A-5：切换请求进行中——半透明 + 进度光标，快速连点由 JS busy 位挡掉。 */
.dmb-phone-mode[data-busy="1"]{opacity:.55;cursor:progress}
.dmb-phone-icon{width:14px;height:14px;flex:none;display:block}
@media (max-width:860px){.dmb-phone-label{display:none}.dmb-phone-mode{padding:0 5px}}
@media (prefers-reduced-motion:reduce){.dmb-phone-mode,.dmb-phone-dot{transition:none}}
/* 模式切换提醒 toast：A-9 小型队列容器，最多两条并存，各自 2600ms 自动消亡。 */
.dmb-phone-toasts{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:99999;
  display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none;width:max-content;max-width:82vw}
.dmb-phone-toast{padding:10px 16px;border-radius:10px;background:rgba(28,32,48,.92);color:#fff;font-size:13px;line-height:1.4;
  box-shadow:0 6px 24px rgba(0,0,0,.24);max-width:82vw;text-align:center;pointer-events:none}
/* 首屏欢迎卡：磨砂遮罩 + 玻璃卡，结构对齐桌面插件那张（eyebrow/标题/导语/三行/两按钮）。
   z-index 高于 .dmb-overlay(2147483000)：欢迎卡是「先读一遍」的前置信息，审批卡压在它下面时
   用户先看到欢迎再处理审批；两张卡不会同时出现（欢迎卡只在首屏弹一次）。 */
.dmb-welcome-scrim{position:fixed;inset:0;z-index:2147483003;display:flex;align-items:center;
  justify-content:center;padding:18px;box-sizing:border-box;
  background:rgba(0,0,0,.34);backdrop-filter:blur(8px) saturate(140%);-webkit-backdrop-filter:blur(8px) saturate(140%)}
.dmb-welcome{position:relative;width:min(460px,100%);max-height:calc(100vh - 36px);overflow:auto;
  box-sizing:border-box;padding:20px 18px 16px;border-radius:18px;
  background:var(--dsw-alias-bg-module-platform,#fff);color:var(--dsw-alias-label-primary,#111);
  border:1px solid rgba(127,127,127,.28);box-shadow:0 24px 64px rgba(0,0,0,.28);outline:none;
  font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.dmb-welcome-eyebrow{font-size:11px;letter-spacing:.12em;text-transform:uppercase;
  color:var(--dsw-alias-label-tertiary,#666);margin-bottom:8px}
.dmb-welcome-title{margin:0 0 8px;font-size:19px;font-weight:650;line-height:1.35;letter-spacing:-.01em}
.dmb-welcome-lead{margin:0 0 14px;color:var(--dsw-alias-label-secondary,#555);font-size:13px;line-height:1.65}
.dmb-welcome-list{list-style:none;margin:0 0 16px;padding:0;display:flex;flex-direction:column;gap:9px}
.dmb-welcome-list li{display:flex;flex-direction:column;gap:2px;padding:10px 12px;border-radius:11px;
  background:rgba(127,127,127,.07);border:1px solid rgba(127,127,127,.2);min-width:0;overflow-wrap:anywhere}
.dmb-welcome-list b{font-weight:600}
.dmb-welcome-list span{color:var(--dsw-alias-label-secondary,#555)}
.dmb-welcome-actions{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap}
.dmb-welcome-actions .dmb-btn{width:auto;max-width:none;margin:0;padding:0 18px;min-height:44px;font-size:13px}
/* 主操作与宿主品牌色一致；fallback 用固定蓝（与 .dmb-btn.primary 同色）。 */
.dmb-welcome-star{background:var(--dsw-alias-brand-primary,#2563eb);border-color:transparent;color:#fff;
  box-shadow:0 6px 18px rgba(0,0,0,.18)}
/* Star 的兜底指引：点了之后无论跳没跳走都铺开，地址可选中可复制。 */
.dmb-welcome-starhint{margin:12px 0 0;padding:10px 12px;border-radius:11px;text-align:left;
  background:rgba(37,99,235,.08);border:1px solid rgba(37,99,235,.32);overflow-wrap:anywhere}
.dmb-welcome-starhint p{margin:0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#555)}
.dmb-welcome-starhint code{display:block;margin:6px 0 8px;padding:7px 9px;border-radius:8px;
  background:rgba(0,0,0,.06);font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  -webkit-user-select:all;user-select:all}
.dmb-welcome-starhint .dmb-welcome-starhint-actions{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px}
.dmb-welcome-starhint .dmb-welcome-starhint-note{margin:0 0 6px;font-weight:600;color:#1d4ed8}
.dmb-welcome-starhint .dmb-btn{padding:0 12px;min-height:36px;font-size:12px}
.dmb-welcome-starhint .dmb-welcome-starhint-tips{margin-top:6px;font-size:12px;line-height:1.55;
  color:var(--dsw-alias-label-secondary,#555)}
@media (prefers-color-scheme: dark){
  .dmb-welcome-starhint{background:rgba(96,165,250,.14);border-color:rgba(96,165,250,.4)}
  .dmb-welcome-starhint code{background:rgba(255,255,255,.1)}
  .dmb-welcome-starhint p,.dmb-welcome-starhint .dmb-welcome-starhint-tips{color:#d1d5db}
  .dmb-welcome-starhint .dmb-welcome-starhint-note{color:#93c5fd}
}
@media (prefers-color-scheme: dark){
  .dmb-welcome{background:#26262a;color:#f3f4f6;border-color:#57534e}
  .dmb-welcome-lead,.dmb-welcome-list span{color:#d1d5db}
  .dmb-welcome-eyebrow{color:#a1a1aa}
  .dmb-welcome-list li{background:rgba(127,127,127,.16);border-color:rgba(127,127,127,.3)}
}
@media (prefers-reduced-motion:reduce){.dmb-welcome-scrim,.dmb-welcome{animation:none}}

/* Personal Agent: compact layout using host theme and existing controls. */
.dmb-pa-row{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px 10px;padding:9px 0;border-bottom:1px solid rgba(127,127,127,.18);min-width:0}
.dmb-pa-row>div:first-child{min-width:0;flex:1 1 180px}
.dmb-pa-name{font-weight:600;overflow-wrap:anywhere}
.dmb-pa-meta{display:flex;flex-wrap:wrap;gap:4px 8px;margin-top:4px;min-width:0}
.dmb-tag{font-size:11px;color:var(--dsw-alias-label-tertiary,#666);overflow-wrap:anywhere}
.dmb-pa-actions{display:flex;flex-wrap:wrap;gap:6px}
.dmb-settings .dmb-pa-actions .dmb-btn{width:auto;min-height:36px;margin:0;padding:4px 10px;font-size:12px}
.dmb-pa-note{display:flex;gap:6px;margin-top:10px;font-size:12px;color:var(--dsw-alias-label-tertiary,#666);line-height:1.5}
.dmb-pa-note svg{width:14px;height:14px;flex:none;margin-top:2px}
.dmb-filter{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-bottom:10px}
.dmb-filter button{font:inherit;font-size:12px;color:inherit;background:var(--dsw-specific-input-major,transparent);border:1px solid rgba(127,127,127,.35);border-radius:6px;padding:5px 8px;cursor:pointer}
.dmb-filter button[aria-pressed="true"]{font-weight:600;border-color:currentColor}
.dmb-decision{padding:8px 0;border-bottom:1px solid rgba(127,127,127,.18)}
.dmb-decision-top{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:baseline}
.dmb-decision-time,.dmb-decision-rule{font-size:11px;color:var(--dsw-alias-label-tertiary,#666);overflow-wrap:anywhere}
.dmb-decision-kind{font-weight:600}.dmb-decision-kind.blocked{color:#b91c1c}
.dmb-pa-empty{padding:10px 0;color:var(--dsw-alias-label-tertiary,#666);font-size:12px;overflow-wrap:anywhere}
@media(max-width:420px){.dmb-settings{padding:10px}.dmb-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}.dmb-group-body{padding:10px}.dmb-pa-actions{justify-content:flex-start}}

/* ===== 窄屏 UI 补丁结束 ===== */
`

    function ensureStyle() {
      if (typeof document === 'undefined') return
      const existing = document.querySelector('style[data-dsh-mobile-bridge="' + STYLE_ID + '"]')
      if (existing !== null) {
        // HMR / 热更新时同一 STYLE_ID 的旧样式会留在 head 里；直接返回会导致
        // 新加的折叠/问号样式永远不生效。这里始终覆盖为当前 CSS。
        if (existing.textContent !== CSS) existing.textContent = CSS
        return
      }
      const tag = document.createElement('style')
      tag.dataset.dshMobileBridge = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /**
     * 手机端打开桌面目录选择器。
     *
     * 不走 DSH 的 RemoteAccess `directoryPicker/pick`：手机经本插件 edge 访问时
     * 未必是 owner，也未必拿到那一条授权，原生目录流根本不会注册。这里改走
     * 插件自己的同源路由，由 Host 端直接调桌面 picker 能力。
     */
    async function pickDirectoryFromHost() {
      // A-10：发起即反馈 —— 目录窗口开在电脑上，手机端此前毫无迹象。
      const dismissStarted = showPhoneModeToast(T.dirPickStarted)
      let response
      try {
        response = await fetch(BASE + '/directory/pick', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      } finally {
        dismissStarted()
      }
      let payload = {}
      try {
        payload = await response.json()
      } catch {
        /* 非 JSON 响应统一按 HTTP 状态码处理 */
      }
      if (!response.ok || payload.ok !== true) {
        const code = String(payload.error ?? '')
        const detail = typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`
        const text = code.includes('busy')
          ? T.dirPickBusy
          : code.includes('unavailable')
            ? T.dirPickUnavailable
            : detail.includes('timeout')
              ? T.dirPickTimeout
              : `${T.dirPickFailed}：${detail}`
        throw new Error(text)
      }
      return payload.cancelled === true ? null : (typeof payload.path === 'string' ? payload.path : null)
    }

    /**
     * 目录流槽位的 occupant：renderless，跟官方 NativeDirectoryFlow 同构。
     * 每次 open 上升沿只发一次 pick；所选路径回给 owner 后立即创建工作区。
     */
    function MobileDirectoryFlow(props) {
      const armed = react.useRef(false)
      const outcome = react.useRef(props)
      outcome.current = props
      const alive = react.useRef(true)
      react.useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])
      react.useEffect(() => {
        if (!props.open) {
          armed.current = false
          return
        }
        if (armed.current) return
        armed.current = true
        pickDirectoryFromHost().then(
          (path) => {
            if (!alive.current) return
            if (path === null) outcome.current.onCancel()
            else outcome.current.onPicked(path)
          },
          (error) => {
            if (!alive.current) return
            outcome.current.onError(error instanceof Error ? error.message : String(error))
          },
        )
      }, [props.open])
      return null
    }

    /** 窄屏才接管目录流：桌面仍走 DSH 原生 chooser，避免同一槽位无谓竞争。 */
    function installDirectoryFlow(slots) {
      if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') return
      const narrow = typeof window !== 'undefined'
        && (window.matchMedia?.('(max-width: 900px)').matches === true
          || document.documentElement.hasAttribute('data-dmb-narrow'))
      if (!narrow) return
      const slotsToFill = [
        'conversation.hero.workspace.directoryFlow',
        'sidebar.workspaces.directoryFlow',
        'workspace.picker.directoryFlow',
      ]
      for (const name of slotsToFill) {
        // priority -1：这几条是 single 槽位，宿主自带的 directory-picker-native 固定占 priority 0。
        // 同优先级会互相顶掉并让原生那条激活失败（实测 boot 日志：single slot ... already has a
        // registration at priority 0），而「低优先级渲染」正好让我们这条接管窄屏目录流。
        slots.inject(name, () => slots.register(
          { name, id: 'dsh-mobile-bridge-directory-flow', priority: -1, inject: () => ({ pick: pickDirectoryFromHost }) },
          MobileDirectoryFlow,
        ))
      }
    }

    /**
     * 浏览器标签页标题里「— DeepSeek Harness」在手机上被截成「— Deep…」。
     * CSS 改不了 document.title，这里在宿主每次写标题后把产品名换成固定图标。
     */
    function installTitleFix() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      let writing = false
      const rewrite = () => {
        if (writing || !document.title) return
        const cleaned = document.title.replace(/\s+—\s+Deep[\s\S]*$/i, '')
        const next = cleaned + ' — ⬤'
        if (next === document.title) return
        writing = true
        try {
          document.title = next
        } finally {
          queueMicrotask(() => { writing = false })
        }
      }
      new MutationObserver(rewrite).observe(document.head ?? document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      })
      rewrite()
    }

    function postDecision(requestId, decision) {
      try {
        // A-1/C4：非 2xx 不再当作「已送达」—— 解析 body 里的 code 与 friendly{zh,en}
        // 并以错误对象上抛；调用方只在 2xx 时移除卡片、失败时展示 friendly 文案。
        return fetch(BASE + '/decision', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId, decision }),
        }).then(async (response) => {
          if (response.ok) return response
          let payload = null
          try {
            payload = await response.json()
          } catch { /* 非 JSON 响应按 HTTP 状态处理 */ }
          const error = new Error(`HTTP ${response.status}`)
          error.status = response.status
          if (payload !== null && typeof payload === 'object') {
            if (typeof payload.code === 'string') error.code = payload.code
            if (payload.friendly !== null && typeof payload.friendly === 'object') error.friendly = payload.friendly
          }
          throw error
        })
      } catch (error) {
        return Promise.reject(error)
      }
    }

    /** C4：决策错误优先取 409 body 的 friendly{zh,en}（按当前语言），缺失回退 raw code / HTTP 状态。 */
    function decisionErrorMessage(error) {
      const friendly = error !== null && typeof error === 'object' && typeof error.friendly === 'object' ? error.friendly : null
      if (friendly !== null) {
        const text = ZH ? friendly.zh : friendly.en
        if (typeof text === 'string' && text !== '') return text
      }
      const code = error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== ''
        ? error.code
        : error instanceof Error && typeof error.message === 'string'
          ? error.message
          : String(error ?? '')
      return `${T.decisionFailed}（${code}）`
    }

    /* ------------------------------------------------------------------ *
     * A-2：SSE 连接健康跟踪（原来右上角的「已连接 / 连接中断，重连中…」状态条已按需求移除）。
     * 审批流与手机模式流共用同一实例：feeds 记录当前已连接的流，
     * 仅供 A-9 轮询的 isHealthy() 判定使用，不再渲染任何视觉元素。
     * ------------------------------------------------------------------ */
    const connbar = (() => {
      const feeds = new Set()
      return {
        onOpen(id) { feeds.add(id) },
        onLost(id) { feeds.delete(id) },
        // A-9：5s 轮询在 SSE 健康时暂停的判定依据；无流信号（旧网关/未挂载）视为不健康。
        isHealthy() { return feeds.size > 0 },
      }
    })()

    function useApprovalFeed() {
      const [items, setItems] = react.useState([])
      const [recentHint, setRecentHint] = react.useState(null)
      // 仅用于诊断，不改变审批策略/队列行为。
      const arrivals = react.useRef(new Map()).current // requestId -> { at, expiresAt }
      const hintTimer = react.useRef(null)
      react.useEffect(() => {
        if (typeof EventSource === 'undefined') return undefined
        let source
        let closed = false
        let retry
        // A-2：断线重连改指数退避 3s→6s→12s→24s（上限 30s），onopen 后重置。
        let retryDelay = 3000
        let opened = false

        const debug = (event, detail) => {
          try { console.debug('[dmb] ' + event, detail) } catch { /* ignore */ }
        }
        const showRecentHint = (text) => {
          setRecentHint(text)
          if (hintTimer.current !== null) clearTimeout(hintTimer.current)
          hintTimer.current = setTimeout(() => {
            setRecentHint(null)
            hintTimer.current = null
          }, 2500)
        }
        const decisionLabel = (message, expiresAt, now) => {
          const raw = message.decision ?? message.outcome
          if (raw === 'allowed-once' || raw === 'allow' || raw === 'allowed') {
            // SSE 的 resolved 只有 outcome；超时自动放行与手动允许同为 allowed-once，
            // 这里用卡片 expiresAt 做只读推断，仅供提示，不影响任何决策。
            return expiresAt && now >= expiresAt ? T.recentTimedOut : T.recentAllowed
          }
          if (raw === 'rejected' || raw === 'reject' || raw === 'denied') return T.recentRejected
          return T.recentHandled
        }

        const connect = () => {
          if (closed) return
          try {
            source = new EventSource(BASE + '/events', { withCredentials: true })
          } catch {
            retry = setTimeout(connect, retryDelay)
            retryDelay = Math.min(retryDelay * 2, 30000)
            return
          }
          source.onopen = () => {
            opened = true
            retryDelay = 3000
            connbar.onOpen('approval')
          }
          source.onmessage = (event) => {
            let message
            try {
              message = JSON.parse(event.data)
            } catch {
              return
            }
            if (message.type === 'approval' && message.request) {
              const request = message.request
              const at = Date.now()
              arrivals.set(request.requestId, { at, expiresAt: Number(request.expiresAt ?? 0) })
              if (arrivals.size > 20) arrivals.delete(arrivals.keys().next().value)
              debug('approval arrived', { requestId: request.requestId, at })
              setItems((previous) =>
                previous.some((entry) => entry.requestId === request.requestId) ? previous : [...previous, request],
              )
            } else if (message.type === 'approval-resolved') {
              const now = Date.now()
              const shown = arrivals.get(message.requestId)
              arrivals.delete(message.requestId)
              const lifetimeMs = shown ? now - shown.at : null
              debug('approval-resolved', {
                requestId: message.requestId,
                at: now,
                shownAt: shown?.at ?? null,
                lifetimeMs,
                outcome: message.outcome ?? message.decision ?? null,
              })
              // 只对闪现（含本端尚未收到 approval 就被处理的请求）给非模态提示；正常停留不打扰。
              if (lifetimeMs === null || lifetimeMs < 3000) {
                showRecentHint(
                  T.recentApproval.replace('{d}', decisionLabel(message, shown?.expiresAt, now)),
                )
              }
              setItems((previous) => previous.filter((entry) => entry.requestId !== message.requestId))
            }
          }
          source.onerror = () => {
            try {
              source.close()
            } catch {
              /* ignore */
            }
            if (opened) {
              opened = false
              connbar.onLost('approval')
            }
            if (!closed) {
              retry = setTimeout(connect, retryDelay)
              retryDelay = Math.min(retryDelay * 2, 30000)
            }
          }
        }

        connect()
        return () => {
          closed = true
          if (opened) connbar.onLost('approval')
          if (hintTimer.current !== null) {
            clearTimeout(hintTimer.current)
            hintTimer.current = null
          }
          if (retry !== undefined) clearTimeout(retry)
          try {
            source?.close()
          } catch {
            /* ignore */
          }
        }
      }, [])
      return [items, setItems, recentHint]
    }

    function useCountdown(expiresAt) {
      /* A-8：倒计时只驱动「是否已超时」这一个布尔状态（1s 一拍）；秒数文本拆到
         TimerText 独立小渲染单元自更新，审批卡不再每 500ms 整卡重渲。 */
      const [expired, setExpired] = react.useState(() => Number(expiresAt ?? 0) - Date.now() <= 0)
      react.useEffect(() => {
        const tick = () => setExpired(Number(expiresAt ?? 0) - Date.now() <= 0)
        tick()
        const timer = setInterval(tick, 1000)
        return () => clearInterval(timer)
      }, [expiresAt])
      return expired
    }

    /** A-8：秒数文本独立小渲染单元 —— 只更新这个文本节点，不整卡重渲。 */
    function TimerText(props) {
      const { expiresAt, prefix } = props
      const [seconds, setSeconds] = react.useState(() => Math.ceil(Math.max(0, Number(expiresAt ?? 0) - Date.now()) / 1000))
      react.useEffect(() => {
        const tick = () => setSeconds(Math.ceil(Math.max(0, Number(expiresAt ?? 0) - Date.now()) / 1000))
        tick()
        const timer = setInterval(tick, 1000)
        return () => clearInterval(timer)
      }, [expiresAt])
      return h('span', { className: 'dmb-timer' }, prefix + seconds + T.seconds)
    }

    function Card(props) {
      const { request, onDecide } = props
      const [busy, setBusy] = react.useState(false)
      // #6 always 二次确认：第一次点「始终允许」只进入待确认态，再次点按才真正提交。
      const [alwaysArmed, setAlwaysArmed] = react.useState(false)
      // A-1：提交失败的错误文案（含 C4 friendly）；成功送达时不展示。
      const [decisionError, setDecisionError] = react.useState(null)
      // A-8：summary 默认折叠，「展开详情」切换，去掉卡内双层滚动。
      const [sumOpen, setSumOpen] = react.useState(false)
      // A-1：离线时的一次性 online 补发监听句柄。
      const onlineRetry = react.useRef(null)
      const expired = useCountdown(request.expiresAt)
      const high = request.risk === 'high'

      react.useEffect(() => {
        // 超时后不再等待用户：自动撤下卡片（fail-closed 已在后端定时器里执行）。
        if (!expired) return
        const t = setTimeout(() => onDecide(request.requestId, 'dismiss'), 2500)
        return () => clearTimeout(t)
      }, [expired])

      react.useEffect(() => {
        // A-6：审批到达（倒计时启动）时若锁屏/后台（document.hidden），振动提示一次；
        // 不支持 vibrate 的设备静默跳过。
        if (document.hidden) {
          try {
            navigator.vibrate([200, 100, 200])
          } catch { /* ignore */ }
        }
        return () => {
          if (onlineRetry.current !== null) {
            window.removeEventListener('online', onlineRetry.current)
            onlineRetry.current = null
          }
        }
      }, [])

      // A-1：提交决策 —— 请求期间按钮进入「发送中…」态；只有确认送达（2xx）才移除卡片
      // （移除动作在 onDecide 里做）；失败恢复可点并展示错误，离线时挂一次性自动补发。
      const submit = (decision) => {
        setBusy(true)
        setDecisionError(null)
        onDecide(request.requestId, decision).then((result) => {
          if (result.ok) return
          setBusy(false)
          setAlwaysArmed(false)
          const offline = typeof navigator !== 'undefined' && navigator.onLine === false
          setDecisionError(offline ? T.decisionQueuedOffline : result.message)
          if (offline) {
            if (onlineRetry.current !== null) window.removeEventListener('online', onlineRetry.current)
            onlineRetry.current = () => {
              if (onlineRetry.current !== null) {
                window.removeEventListener('online', onlineRetry.current)
                onlineRetry.current = null
              }
              submit(decision)
            }
            window.addEventListener('online', onlineRetry.current, { once: true })
          }
        })
      }

      const decide = (decision) => {
        if (busy || expired) return
        // 设备控制（phone_control）强制逐次审批：即便有人为构造 always 决策，也降级为 once，
        // 永不落 always 规则（后端 decide 仍独立拒绝 always 作第二道防线）。
        if (decision === 'always' && request.noAlways) {
          submit('once')
          return
        }
        // #6 二次确认：未武装时第一次点只进入待确认态。key 隔离（requestId）保证换卡后
        // alwaysArmed 必然回到 false；这里再按请求核对一次，防同一卡实例复用导致的残留。
        if (decision === 'always' && !alwaysArmed) {
          setAlwaysArmed(true)
          return
        }
        submit(decision)
      }

      return h(
        'div',
        { className: 'dmb-overlay' },
        h(
          'div',
          { className: 'dmb-card', role: 'dialog', 'aria-label': T.title },
          h(
            'div',
            { className: 'dmb-head' },
            h('span', { className: 'dmb-dot' }),
            expired ? T.timeout : T.waiting,
          ),
          h(
            'div',
            { className: 'dmb-body' },
            h(
              'div',
              { className: 'dmb-tool' },
              request.toolName || 'tool',
              h('span', { className: 'dmb-badge' + (high ? '' : ' normal') }, high ? T.high : T.normal),
            ),
            (() => {
              const info = toolInfo(request.toolName)
              return h(
                'div',
                { className: 'dmb-toolinfo' },
                h('div', { className: 'dmb-ti-row' }, h('b', null, T.toolPurpose), info.desc),
                h('div', { className: 'dmb-ti-row dmb-ti-risk' }, h('b', null, T.toolRiskLabel), info.risk),
                h('div', { className: 'dmb-ti-row dmb-ti-opt' }, h('b', null, T.toolOptionsLabel), toolOptions(request.noAlways === true)),
              )
            })(),
            (() => {
              // A-8：summary 默认折叠，「展开详情」切换；内层不再单独滚动（外层 .dmb-body 42vh 保留）。
              if (!request.summary) return null
              return h(
                'div',
                null,
                sumOpen ? h('div', { className: 'dmb-sum' }, request.summary) : null,
                h(
                  'button',
                  { className: 'dmb-sum-toggle', type: 'button', onClick: () => setSumOpen(!sumOpen) },
                  sumOpen ? T.sumCollapse : T.sumExpand,
                ),
              )
            })(),
            request.pattern && !request.noAlways
              ? h('div', { className: 'dmb-pattern' }, T.remember + ' ' + request.pattern.label)
              : null,
            request.argsRecognized === false && !request.noAlways
              ? h('div', { className: 'dmb-pattern' }, T.argsUnknown)
              : null,
            alwaysArmed && !expired && !request.noAlways
              ? h('div', { className: 'dmb-pattern dmb-armed' }, T.alwaysAsk)
              : null,
          ),
          decisionError !== null
            ? h('div', { className: 'dmb-decision-error', role: 'alert' }, decisionError)
            : null,
          h(
            'div',
            { className: 'dmb-foot' },
            expired
              ? h('span', { className: 'dmb-timer' }, T.timeout)
              : h(TimerText, {
                  expiresAt: request.expiresAt,
                  // C1：timeoutOutcome='reject' 显示「超时将自动拒绝」；缺失回退 allow（与后端判定一致）。
                  prefix: request.timeoutOutcome === 'reject' ? T.timeoutAutoReject : T.timeoutAutoAllow,
                }),
            h(
              'button',
              { className: 'dmb-btn primary', disabled: busy || expired, onClick: () => decide('once'), type: 'button' },
              busy ? T.sending : T.once,
            ),
            request.noAlways
              ? null
              : h(
                  'button',
                  {
                    className: 'dmb-btn' + (alwaysArmed ? ' armed' : ''),
                    disabled: busy || expired,
                    onClick: () => decide('always'),
                    type: 'button',
                  },
                  busy ? T.sending : alwaysArmed ? '✓ ' + T.always : T.always,
                ),
            h(
              'button',
              { className: 'dmb-btn danger', disabled: busy || expired, onClick: () => decide('reject'), type: 'button' },
              busy ? T.sending : T.reject,
            ),
          ),
        ),
      )
    }

    function ApprovalOverlay() {
      ensureStyle()
      const [items, setItems, recentHint] = useApprovalFeed()
      // A-6：有审批在等且页面失焦/后台时，把等待状态写进标签页标题（2s 轮询对齐）；
      // 恢复聚焦立即还原原标题。
      react.useEffect(() => {
        if (items.length === 0) return undefined
        let original = null
        const apply = () => {
          let away = false
          try {
            away = document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus())
          } catch { /* ignore */ }
          if (away && original === null) {
            original = document.title
            document.title = T.titleApprovalWaiting
          } else if (!away && original !== null) {
            document.title = original
            original = null
          }
        }
        apply()
        const timer = setInterval(apply, 2000)
        const onWake = () => apply()
        window.addEventListener('focus', onWake)
        document.addEventListener('visibilitychange', onWake)
        return () => {
          clearInterval(timer)
          window.removeEventListener('focus', onWake)
          document.removeEventListener('visibilitychange', onWake)
          if (original !== null) {
            document.title = original
            original = null
          }
        }
      }, [items.length > 0])
      let tree = null
      if (items.length > 0) {
        const request = items[0]
        const onDecide = (requestId, decision) => {
          if (decision === 'dismiss') {
            setItems((previous) => previous.filter((entry) => entry.requestId !== requestId))
            return Promise.resolve({ ok: true })
          }
          // A-1：不再「先移除再尽力 POST」—— 只有确认送达（2xx）才移除卡片；
          // 失败把错误（含 C4 friendly 文案）交回卡片展示并恢复可点。
          return postDecision(requestId, decision)
            .then(() => {
              setItems((previous) => previous.filter((entry) => entry.requestId !== requestId))
              return { ok: true }
            })
            .catch((error) => {
              // 409 already-settled / unknown-request：这条审批在后端已经不在队列里（可能被
              // 超时结算或其它端处理，而 SSE 的 approval-resolved 恰好丢了）。继续留着卡片
              // 只会让用户反复点同一张死卡——直接撤卡，与 SSE 正常路径的终态一致。
              const code = error !== null && typeof error === 'object' ? error.code : undefined
              if (code === 'already-settled' || code === 'unknown-request') {
                setItems((previous) => previous.filter((entry) => entry.requestId !== requestId))
                return { ok: true }
              }
              return { ok: false, message: decisionErrorMessage(error) }
            })
        }
        // #6 队列角标：后续待审批数量直接显示在卡头上方，不再被队列吞掉。
        const queuedMore = items.length - 1
        tree = react.createElement(
          react.Fragment,
          null,
          queuedMore > 0
            ? h('div', { className: 'dmb-queue-badge' }, T.queued.replace('{n}', String(queuedMore)))
            : null,
          h(Card, { key: request.requestId, request, onDecide }),
        )
      }
      // 闪现提示独立于卡片存在，且 pointer-events:none —— 新审批卡可以立刻盖上来。
      if (recentHint) {
        tree = react.createElement(
          react.Fragment,
          null,
          tree,
          h('div', { className: 'dmb-recent-hint', role: 'status' }, recentHint),
        )
      }
      if (tree === null) return null
      return reactDom ? reactDom.createPortal(tree, document.body) : tree
    }

    /* ------------------------------------------------------------------ *
     * 首屏欢迎卡（手机面）
     *
     * 桌面那份欢迎弹窗归 dsh-windows-mcp；手机 APP 的 WebView 载入的是同一份
     * Web UI，于是桌面插件那张「欢迎使用 DSH 桌面控制插件」会在手机首屏弹出来 ——
     * 讲的是电脑操作，和手机用户无关。这里自带一张讲手机面的卡，并让那张卡不再出现：
     *
     * 1. 卡片走 `shell.overlay` slot（和审批卡同一条通道，portal 到 body），
     *    **PC 与手机都显示**，只是导语按设备换视角：手机面讲「这台手机能做什么」，
     *    桌面面讲「这台电脑能接管手机」。同一份 Web UI 两边都要有入口。
     * 2. 压制 windows-mcp 的弹窗不能只写它的 localStorage 键：它的
     *    `WindowsMcpSetupPrompt` 挂载时会 `requestWelcome({ force: true })`，
     *    force 绕过 welcomeSeen()。所以在 window 捕获阶段拦它的
     *    `dsh-windows-mcp:welcome` CustomEvent，并清掉它留下的 pending 键。
     * ------------------------------------------------------------------ */
    const WELCOME_SEEN_KEY = 'dsh-mobile-bridge:welcome'
    const WINDOWS_MCP_WELCOME_EVENT = 'dsh-windows-mcp:welcome'
    const WINDOWS_MCP_WELCOME_KEY = 'dsh-windows-mcp:welcome'
    const WINDOWS_MCP_PENDING_KEY = 'dsh-windows-mcp:welcome-pending'
    const REPO_URL = 'https://github.com/msz-legend/dsh-mobile-agent'
    const ISSUE_URL = 'https://github.com/msz-legend/dsh-mobile-agent/issues/new'

    /** 是否手机面：APP 的 WebView（UA 带 wv）或窄屏浏览器；桌面浏览器返回 false。 */
    function isPhoneSurface() {
      try {
        const ua = String((typeof navigator !== 'undefined' && navigator.userAgent) || '')
        if (/;\s*wv\)/.test(ua) || /DshMobile|DshApp/i.test(ua)) return true
        // A-4：横屏时 screen.width 是长边，窄屏会漏判；统一取短边判定。
        const screenShort = typeof window.screen === 'object'
          ? Math.min(Number(window.screen.width) || 0, Number(window.screen.height) || 0)
          : 0
        return screenShort > 0 && screenShort <= 600
      } catch {
        return false
      }
    }

    function welcomeSeen() {
      try {
        return window.localStorage.getItem(WELCOME_SEEN_KEY) === '1'
      } catch {
        return false
      }
    }

    function welcomeRemember() {
      try {
        window.localStorage.setItem(WELCOME_SEEN_KEY, '1')
      } catch {
        /* 隐私模式：下次再弹一次，可接受 */
      }
    }

    /** 只清 windows-mcp 的「弹一次」标记，不改它的其它配置。 */
    function suppressDesktopWelcome() {
      try {
        window.localStorage.setItem(WINDOWS_MCP_WELCOME_KEY, '1')
        window.localStorage.removeItem(WINDOWS_MCP_PENDING_KEY)
      } catch {
        /* 隐私模式：还有下面的捕获拦截兜底 */
      }
    }

    /**
     * 让桌面插件那张卡不再弹出来。
     *
     * 只写 localStorage 键压不住：它的 `WindowsMcpSetupPrompt` 挂载时
     * `requestWelcome({ force: true })`，force 直接绕过 welcomeSeen()。
     *
     * 所以还要拦事件。但**只加监听器不够**：事件派发在 window 自己身上时，
     * 目标阶段的监听器按注册顺序触发，桌面插件先注册就先跑，
     * 我们后注册的 `stopImmediatePropagation()` 拦不住它（实测 desktopFired=1）。
     * 于是直接把 `window.dispatchEvent` 包一层，该事件类型根本发不出去 ——
     * 与注册顺序无关。捕获阶段监听器保留，作为 dispatchEvent 被别的包装覆盖时的兜底。
     */
    function installWelcomeSuppressor() {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
      if (window.__dmbWelcomeSuppressor === true) return
      window.__dmbWelcomeSuppressor = true

      const nativeDispatch = typeof window.dispatchEvent === 'function' ? window.dispatchEvent : undefined
      if (nativeDispatch !== undefined) {
        try {
          window.dispatchEvent = function (event) {
            if (event !== null && event !== undefined && event.type === WINDOWS_MCP_WELCOME_EVENT) {
              // 吞掉：返回 true 表示「派发成功」，调用方不会因此报错或重试。
              return true
            }
            return nativeDispatch.call(window, event)
          }
        } catch {
          /* 冻结的 window：还有下面的监听器兜底 */
        }
      }

      window.addEventListener(
        WINDOWS_MCP_WELCOME_EVENT,
        (event) => {
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
          else event.stopPropagation()
        },
        true,
      )
    }

    /**
     * 让浏览器/APP 打开外部链接，并告诉调用方「到底有没有可能跳走」。
     *
     * 三条路径，按可靠性排序：
     * 1. APP 内的原生桥 `DmbNative.openExternal(url)`：走 Intent 拉起系统浏览器，
     *    不依赖 WebView 的多窗口支持（APP 没覆写 onCreateWindow，window.open 等于没点）。
     * 2. 普通浏览器里合成 `<a target="_blank" rel="noreferrer">` 点击。
     *
     * 返回值只表示「已发起」，不表示「对方打开了」——外网可达性在 WebView 里无法可靠判定，
     * 所以调用方一律同时铺开可见的兜底指引，不依赖这里的返回值。
     */
    function openExternal(url) {
      // 只放行已知的外部链接（GitHub 仓库 / Issues）。非 https 或不在白名单一律拒绝，
      // 避免未来调用方误传用户可控地址变成开放跳转（phishing 载体）。
      if (typeof url !== 'string' || [REPO_URL, ISSUE_URL].includes(url) === false) {
        return { via: 'blocked', started: false }
      }
      const bridge = typeof window !== 'undefined' ? window.DmbNative : undefined
      if (bridge && typeof bridge.openExternal === 'function') {
        try {
          const accepted = bridge.openExternal(url)
          return { via: 'native', started: accepted !== false }
        } catch {
          /* 落到下面的 Web 路径 */
        }
      }
      try {
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.target = '_blank'
        anchor.rel = 'noopener noreferrer'
        anchor.style.display = 'none'
        document.body.appendChild(anchor)
        anchor.click()
        document.body.removeChild(anchor)
        return { via: 'anchor', started: true }
      } catch {
        return { via: 'none', started: false }
      }
    }

    function copyText(text) {
      const nav = typeof navigator !== 'undefined' ? navigator : undefined
      if (nav?.clipboard?.writeText) {
        return Promise.resolve(nav.clipboard.writeText(text)).then(
          () => true,
          () => false,
        )
      }
      return Promise.resolve(false)
    }

    function WelcomeDialog(props) {
      const cardRef = react.useRef(null)
      react.useEffect(() => {
        const card = cardRef.current
        try {
          if (card !== null && typeof card.focus === 'function') card.focus()
        } catch {
          /* 聚焦只是锦上添花 */
        }
        const onKeyDown = (event) => {
          if (event?.key === 'Escape') {
            event.preventDefault()
            props.onClose()
            return
          }
          if (event?.key !== 'Tab' || card === null) return
          // 焦点锁在卡内：手机上有读屏/外接键盘时才走得到这里，锁住免得焦点跑到遮罩后面。
          const focusables = Array.prototype.slice.call(
            card.querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"),
          )
          if (focusables.length === 0) return
          const first = focusables[0]
          const last = focusables[focusables.length - 1]
          const active = document.activeElement
          if (event.shiftKey && (active === first || !card.contains(active))) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && active === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [])

      const [starHint, setStarHint] = react.useState(false)
      const [starNote, setStarNote] = react.useState('')

      const row = (label, where, key) =>
        h('li', { key }, h('b', null, label), h('span', null, where))

      /**
       * 点 Star：先真的试着打开 GitHub，然后**无条件**铺开兜底指引。
       * 无法可靠判定「浏览器是否真的打开了外网页面」（WebView 里没有可靠信号，
       * window.open 的返回值也只说明没被弹窗拦截），所以不做静默成功假设。
       */
      const openRepo = () => {
        const result = openExternal(REPO_URL)
        // 无条件铺开：即使发起成功，也没法确认对方真打开了 GitHub（内网/代理/无外网都会静默失败）。
        setStarHint(true)
        setStarNote(result.started ? T.welcomeStarAction : T.welcomeStarBlocked)
        // 顺手把地址塞进剪贴板：用户下一步多半就是粘到浏览器里。
        void copyText(REPO_URL)
        // 点了 Star 就视为已 star：服务端永久停止补弹（用户拍板的信号）。
        if (typeof props.onStar === 'function') props.onStar()
      }

      const copyRepo = () => {
        void copyText(REPO_URL).then((ok) => showPhoneModeToast(ok ? T.welcomeStarCopied : REPO_URL))
      }

      /** 兜底块里的「在浏览器打开」：再试一次，仍然打不开就再给一次可见反馈，不留哑按钮。 */
      const openRepoAgain = () => {
        const result = openExternal(REPO_URL)
        if (!result.started) {
          showPhoneModeToast(REPO_URL)
          return
        }
        showPhoneModeToast(T.welcomeStarAction)
      }

      const starFallback = starHint
        ? h(
            'div',
            { className: 'dmb-welcome-starhint', role: 'status' },
            starNote === '' ? null : h('p', { className: 'dmb-welcome-starhint-note' }, starNote),
            h('p', null, T.welcomeStarHint),
            h('code', { title: REPO_URL }, REPO_URL),
            h(
              'div',
              { className: 'dmb-welcome-starhint-actions' },
              h('button', { type: 'button', className: 'dmb-btn', onClick: copyRepo }, T.welcomeStarCopy),
              h(
                'button',
                { type: 'button', className: 'dmb-btn', onClick: openRepoAgain },
                T.welcomeStarOpen,
              ),
            ),
            h('p', { className: 'dmb-welcome-starhint-tips' }, T.welcomeStarTips),
          )
        : null

      return h(
        'div',
        {
          className: 'dmb-welcome-scrim',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) props.onClose()
          },
        },
        h(
          'div',
          {
            className: 'dmb-welcome',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': T.welcomeTitle,
            tabIndex: -1,
            ref: cardRef,
          },
          h('div', { className: 'dmb-welcome-eyebrow' }, T.welcomeEyebrow),
          h('h2', { className: 'dmb-welcome-title' }, T.welcomeTitle),
          h('p', { className: 'dmb-welcome-lead' }, props.phone ? T.welcomeLead : T.welcomeLeadDesktop),
          h(
            'ul',
            { className: 'dmb-welcome-list' },
            row(T.welcomePair, T.welcomePairWhere, 'pair'),
            row(T.welcomeNet, T.welcomeNetWhere, 'net'),
            row(T.welcomeSwitch, T.welcomeSwitchWhere, 'switch'),
          ),
          h(
            'div',
            { className: 'dmb-welcome-actions' },
            h('button', { type: 'button', className: 'dmb-btn dmb-welcome-star', onClick: openRepo }, '★ ' + T.welcomeStar),
            h('button', { type: 'button', className: 'dmb-btn', onClick: props.onClose }, T.welcomeClose),
            h(
              'button',
              {
                type: 'button',
                className: 'dmb-btn dmb-welcome-mute',
                // 用户拍板：点「不再提醒」= 永久停，不再补弹。
                onClick: () => {
                  const close = typeof props.onDismiss === 'function' ? props.onDismiss : props.onClose
                  close()
                },
              },
              T.welcomeMute,
            ),
          ),
          starFallback,
        ),
      )
    }

    function WelcomeOverlay() {
      ensureStyle()
      // 展示节奏由服务端决定（lib/star-cadence.js）：首次 → 第 3 天补一次 → 永久停。
      // 不能只用 localStorage：宿主端口默认 0，端口一变 origin 就变，localStorage 清空
      // 会把老用户当成新装用户重弹。服务端读不到时退回「本地没见过就弹一次」。
      const [open, setOpen] = react.useState(false)
      const reported = react.useRef(false)

      react.useEffect(() => {
        let live = true
        const fallback = () => {
          if (live && welcomeSeen() === false) setOpen(true)
        }
        try {
          void fetch(BASE + '/star-card', { credentials: 'same-origin' })
            .then((response) => (response.ok ? response.json() : null))
            .then((data) => {
              if (!live) return
              if (data !== null && typeof data === 'object' && typeof data.show === 'boolean') {
                if (data.show === true) setOpen(true)
                return
              }
              fallback()
            })
            .catch(fallback)
        } catch { fallback() }
        return () => { live = false }
      }, [])

      // 真的显示出来了才记一次「已展示」，避免加载即计数把 3 天后的补弹吃掉。
      react.useEffect(() => {
        if (!open || reported.current) return
        reported.current = true
        try {
          void fetch(BASE + '/star-card', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ event: 'shown' }),
          }).catch(() => {})
        } catch { /* noop */ }
      }, [open])

      if (!open) return null
      const report = (event) => {
        try {
          void fetch(BASE + '/star-card', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ event }),
          }).catch(() => {})
        } catch { /* noop */ }
      }
      const tree = h(WelcomeDialog, {
        phone: isPhoneSurface(),
        onStar: () => {
          report('starred')
          welcomeRemember()
        },
        onDismiss: () => {
          report('dismissed')
          welcomeRemember()
        },
        onClose: () => {
          setOpen(false)
          welcomeRemember()
        },
      })
      return reactDom ? reactDom.createPortal(tree, document.body) : tree
    }

    function sendHello(note) {
      try {
        fetch(BASE + '/client-hello', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ note, href: String(location.href).slice(0, 200) }),
        }).catch(() => undefined)
      } catch {
        /* ignore */
      }
    }

    function useOverview() {
      const [data, setData] = react.useState(undefined)
      react.useEffect(() => {
        let alive = true
        let timer = null
        let lastAlign = 0
        const load = () => {
          lastAlign = Date.now()
          fetch(BASE + '/overview', { credentials: 'same-origin' })
            .then((response) => (response.ok ? response.json() : undefined))
            .then((json) => {
              if (alive && json) setData(json)
            })
            .catch(() => undefined)
        }
        // A-9：SSE 健康时暂停 5s 轮询；SSE 断流（connbar 无在连流）立即恢复一轮并持续；
        // 保底每 60s 全量对齐一次防漂移。无 SSE 信号的旧网关维持原 5s 节奏。
        const tick = () => {
          if (!alive) return
          if (!connbar.isHealthy() || Date.now() - lastAlign >= 60000) {
            lastAlign = Date.now()
            load()
          }
          timer = setTimeout(tick, 5000)
        }
        load()
        tick()
        return () => {
          alive = false
          if (timer !== null) clearTimeout(timer)
        }
      }, [])
      return data
    }

    function useDevices(enabled) {
      const [data, setData] = react.useState({ devices: [], online: [], maxDevices: undefined })
      const [error, setError] = react.useState(false)
      const [nonce, setNonce] = react.useState(0)
      const reload = () => setNonce((value) => value + 1)
      react.useEffect(() => {
        if (enabled !== true) return undefined
        let alive = true
        const load = () => {
          fetch(BASE + '/devices.json', { credentials: 'same-origin' })
            .then((response) => {
              if (response.ok !== true) {
                // 宿主未加载最新路由（旧进程）或网络异常时，明确报错而不是静默显示「暂无设备」。
                if (alive) setError(true)
                return undefined
              }
              return response.json()
            })
            .then((json) => {
              if (alive && json?.ok === true) {
                setError(false)
                setData({
                  devices: Array.isArray(json.devices) ? json.devices : [],
                  online: Array.isArray(json.online) ? json.online : [],
                  maxDevices: json.maxDevices,
                })
              }
            })
            .catch(() => {
              if (alive) setError(true)
            })
        }
        load()
        // A-9：SSE 健康时暂停 5s 轮询；断流立即恢复并持续；保底 60s 对齐一次防漂移。
        let timer = null
        let lastAlign = Date.now()
        const tick = () => {
          if (!alive) return
          if (!connbar.isHealthy() || Date.now() - lastAlign >= 60000) {
            lastAlign = Date.now()
            load()
          }
          timer = setTimeout(tick, 5000)
        }
        tick()
        return () => {
          alive = false
          if (timer !== null) clearTimeout(timer)
        }
      }, [enabled, nonce])
      return { ...data, error, reload }
    }

    const pad2 = (value) => String(value).padStart(2, '0')
    const shortTime = (ms) => {
      const date = new Date(ms)
      if (!Number.isFinite(Number(ms)) || Number.isNaN(date.getTime())) return '—'
      return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    }

    /** 设备列表与撤销操作：仅桌面端渲染。 */
    function DeviceManager() {
      const { devices, online, error, reload } = useDevices(true)
      const [busy, setBusy] = react.useState('')

      const act = (key, path, body, question) => {
        if (busy !== '') return
        if (window.confirm(question) !== true) return
        setBusy(key)
        fetch(BASE + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
          .then((response) => {
            if (response.ok) reload()
          })
          .catch(() => undefined)
          .finally(() => setBusy(''))
      }

      const active = devices.filter((device) => device.revoked !== true)
      const revoked = devices.filter((device) => device.revoked === true)

      return h(
        'div',
        { className: 'dmb-devices' },
        h(ConfigTitle, { title: T.devicesTitle }),
        error ? h('div', { className: 'dmb-muted' }, T.devicesLoadError) : null,
        devices.length === 0 && error !== true
          ? h('div', { className: 'dmb-muted' }, T.noDevices)
          : devices.map((device) => {
              const isRevoked = device.revoked === true
              const status = isRevoked
                ? { className: 'revoked', label: T.deviceRevoked }
                : online.includes(device.deviceId)
                  ? { className: 'on', label: T.deviceOnline }
                  : { className: 'off', label: T.deviceOffline }
              const id = String(device.deviceId ?? '')
              return h(
                'div',
                { className: 'dmb-device', key: id },
                h(
                  'div',
                  { className: 'dmb-device-main' },
                  h('div', { className: 'dmb-device-name' }, device.name || 'phone'),
                  h('div', { className: 'dmb-device-meta' }, id.length > 10 ? `${id.slice(0, 10)}…` : id),
                  h('div', { className: 'dmb-device-meta' }, `${T.boundAt} ${shortTime(device.createdAt)}`),
                  h('div', { className: 'dmb-device-meta' }, `${T.lastSeen} ${shortTime(device.lastSeen)}`),
                ),
                h(
                  'span',
                  { className: `dmb-device-status dmb-device-status--${status.className}` },
                  status.label,
                ),
                isRevoked
                  ? null
                  : h(
                      'div',
                      { className: 'dmb-device-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dmb-btn danger',
                          disabled: busy !== '',
                          onClick: () =>
                            act(`revoke:${id}`, '/devices/revoke', { deviceId: id }, T.confirmRevoke),
                        },
                        T.revoke,
                      ),
                    ),
              )
            }),
        active.length > 0
          ? h(
              'div',
              { className: 'dmb-device-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dmb-btn danger',
                  disabled: busy !== '',
                  onClick: () => act('revoke-all', '/devices/revoke-all', {}, T.confirmRevokeAll),
                },
                T.revokeAll,
              ),
            )
          : null,
        revoked.length > 0
          ? h(
              'div',
              { className: 'dmb-device-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dmb-btn',
                  disabled: busy !== '',
                  onClick: () => act('purge', '/devices/purge', {}, T.confirmPurge),
                },
                T.purgeRevoked,
              ),
            )
          : null,
      )
    }

    /** #1 「始终允许」规则列表卡（桌面端可视化管理）：列表 + 单条撤销 + 一键清空。 */
    function RulesCard() {
      const [rules, setRules] = react.useState(undefined) // null = 加载失败
      const [busy, setBusy] = react.useState(false)
      const [note, setNote] = react.useState(undefined)

      const reload = react.useCallback(() => {
        fetch(BASE + '/rules.json', { credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((json) => setRules(Array.isArray(json?.rules) ? json.rules : null))
          .catch(() => setRules(null))
      }, [])
      react.useEffect(reload, [reload])

      const act = (path, body, question) => {
        if (busy) return
        if (window.confirm(question) !== true) return
        setBusy(true)
        fetch(BASE + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
          .then((response) => {
            if (response.ok) reload()
          })
          .catch(() => undefined)
          .finally(() => setBusy(false))
      }

      return h(
        'div',
        { className: 'dmb-devices' },
        h(ConfigTitle, { title: T.rulesTitle }),
        rules === null ? h('div', { className: 'dmb-muted' }, T.rulesLoadError) : null,
        Array.isArray(rules) && rules.length === 0
          ? h('div', { className: 'dmb-muted' }, T.rulesEmpty)
          : null,
        Array.isArray(rules)
          ? rules.map((rule) =>
              h(
                'div',
                { className: 'dmb-device', key: rule.id },
                h(
                  'div',
                  { className: 'dmb-device-main' },
                  h('div', { className: 'dmb-device-name' }, rule.label || rule.toolName || rule.id),
                  h(
                    'div',
                    { className: 'dmb-device-meta' },
                    `${rule.toolName ?? ''}${rule.scope === 'global' ? ' · global' : ''}`,
                  ),
                  h('div', { className: 'dmb-device-meta' }, shortTime(rule.createdAt)),
                ),
                h(
                  'div',
                  { className: 'dmb-device-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dmb-btn danger',
                      disabled: busy,
                      onClick: () => act('/rules/revoke', { ruleId: rule.id }, T.confirmRevoke),
                    },
                    T.revoke,
                  ),
                ),
              ),
            )
          : null,
        Array.isArray(rules) && rules.length > 0
          ? h(
              'div',
              { className: 'dmb-device-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dmb-btn danger',
                  disabled: busy,
                  onClick: () => {
                    if (busy) return
                    if (window.confirm(T.confirmRulesClear) !== true) return
                    setBusy(true)
                    fetch(BASE + '/rules/clear', { method: 'POST', credentials: 'same-origin' })
                      .then(() => {
                        setNote(T.rulesCleared)
                        reload()
                      })
                      .catch(() => undefined)
                      .finally(() => setBusy(false))
                  },
                },
                T.rulesClear,
              ),
            )
          : null,
        note ? h('div', { className: 'dmb-muted' }, note) : null,
      )
    }

    /** Tailscale 一键接入卡片（仅桌面 loopback）：检测状态 + 一键登录/开 Funnel + 固定地址。 */
    function TailscaleCard() {
      ensureStyle()
      const [st, setSt] = react.useState(undefined)
      const [busy, setBusy] = react.useState('')
      const [msg, setMsg] = react.useState(undefined)
      const load = () => {
        fetch(BASE + '/tailscale.json', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : undefined))
          .then((j) => {
            if (j && j.ok === true) setSt(j)
          })
          .catch(() => undefined)
      }
      react.useEffect(() => {
        load()
      }, [])
      const act = (action) => {
        if (busy !== '') return
        setBusy(action)
        setMsg(undefined)
        fetch(BASE + '/tailscale/action', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action }),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy('')
            if (j && j.needEnable && j.enableUrl) setMsg({ text: T.tsEnableHint, url: j.enableUrl })
            else if (j && j.needLogin && j.url) setMsg({ text: T.tsLoginHint, url: j.url })
            else if (j && j.pending) setMsg({ text: T.tsPending })
            else if (j && j.ok === false && j.error) setMsg({ text: T.tsFail + ' (' + j.error + ')' })
            else {
              setMsg({ text: j && j.output ? T.tsDone + ' ' + String(j.output).slice(0, 160) : T.tsDone })
              load()
            }
          })
          .catch(() => {
            setBusy('')
            setMsg({ text: T.tsFail })
          })
      }
      const pin = () => {
        if (!st || !st.dnsName) return
        setBusy('pin')
        setMsg(undefined)
        fetch(BASE + '/tailscale/pin', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ publicBase: 'https://' + st.dnsName }),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy('')
            if (j && j.ok) {
              setMsg({ text: T.tsPinned })
              load()
            } else setMsg({ text: T.tsFail })
          })
          .catch(() => {
            setBusy('')
            setMsg({ text: T.tsFail })
          })
      }
      const installed = st !== undefined && st.installed === true
      const loggedIn = installed && st.loggedIn === true
      const funnelOn = installed && st.funnel !== undefined && st.funnel.on === true
      const statusText =
        st === undefined
          ? T.tsLoading
          : installed !== true
            ? T.tsNotInstalled
            : loggedIn !== true
              ? T.tsNotLogged
              : `${T.tsIpLabel}: ${st.ip || '—'} · ${T.tsNameLabel}: ${st.dnsName || '—'}`
      return h(
        'div',
        { className: 'dmb-ts' },
        h(ConfigTitle, { title: T.tsTitle, help: `${T.tsFallbackHint}\n\n${T.tsNote}` }),
        h('div', { className: 'dmb-muted' }, statusText),
        installed === true
          ? h('div', { className: 'dmb-muted' }, `${T.tsFunnelLabel}: ${funnelOn ? st.funnel.url || 'on' : 'off'}`)
          : null,
        st && st.publicBase ? h('div', { className: 'dmb-addr' }, st.publicBase) : null,
        h(
          'div',
          { className: 'dmb-device-actions' },
          h('button', { type: 'button', className: 'dmb-btn', onClick: load, disabled: busy !== '' }, T.refresh),
          installed !== true
            ? h('button', { type: 'button', className: 'dmb-btn primary', onClick: () => act('install'), disabled: busy !== '' }, T.tsInstall)
            : null,
          installed === true && loggedIn !== true
            ? h('button', { type: 'button', className: 'dmb-btn primary', onClick: () => act('login'), disabled: busy !== '' }, T.tsLogin)
            : null,
          loggedIn === true && funnelOn !== true
            ? h('button', { type: 'button', className: 'dmb-btn primary', onClick: () => act('funnel'), disabled: busy !== '' }, T.tsEnableFunnel)
            : null,
          loggedIn === true && funnelOn === true
            ? h('button', { type: 'button', className: 'dmb-btn', onClick: () => act('funnel-off'), disabled: busy !== '' }, T.tsDisableFunnel)
            : null,
          loggedIn === true && funnelOn === true && st.dnsName
            ? h('button', { type: 'button', className: 'dmb-btn', onClick: pin, disabled: busy !== '' }, T.tsPin)
            : null,
        ),
        msg
          ? h(
              'div',
              null,
              h('div', { className: 'dmb-muted' }, msg.text),
              msg.url ? h('div', { className: 'dmb-addr' }, msg.url) : null,
            )
          : null,
      )
    }

    /** Cloudflare 固定域名（命名隧道）一键接入：填 token+域名 → 写本地文件、切 token 模式、重启隧道、验证。 */
    function CloudflareCard() {
      ensureStyle()
      const [st, setSt] = react.useState(undefined)
      const [token, setToken] = react.useState('')
      const [domain, setDomain] = react.useState('')
      const [busy, setBusy] = react.useState('')
      const [msg, setMsg] = react.useState(undefined)
      const load = () => {
        fetch(BASE + '/cloudflare.json', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : undefined))
          .then((j) => {
            if (j && j.ok === true) {
              setSt(j)
              if (j.configuredPublicBase && domain === '') setDomain(j.configuredPublicBase)
            }
          })
          .catch(() => undefined)
      }
      react.useEffect(() => {
        load()
      }, [])
      // 防火墙守卫：点按钮才检测（要起 PowerShell，不拖慢设置页首屏）。
      const [fw, setFw] = react.useState(undefined)
      const checkFw = () => {
        setFw({ loading: true })
        fetch(BASE + '/firewall.json', { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((j) => setFw(j && j.ok ? { blockers: j.blockers || [] } : { error: j && j.error }))
          .catch(() => setFw({ error: 'network' }))
      }
      const unblockFw = () => {
        if (busy !== '' || !fw || !fw.blockers) return
        setBusy('fw')
        fetch(BASE + '/firewall/unblock', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ names: fw.blockers.map((b) => b.name) }),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy('')
            setMsg(j && j.ok ? T.fwUnblocked : T.tsFail + (j && j.error ? ' ' + j.error : ''))
            setFw(undefined)
            checkFw()
          })
          .catch(() => {
            setBusy('')
            setMsg(T.tsFail)
          })
      }
      const save = () => {
        if (busy !== '') return
        if (token.trim().length < 20) {
          setMsg(T.cfBadToken)
          return
        }
        if (/^https:\/\//i.test(domain.trim()) !== true) {
          setMsg(T.cfBadDomain)
          return
        }
        setBusy('save')
        setMsg(undefined)
        fetch(BASE + '/cloudflare/setup', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: token.trim(), publicBase: domain.trim() }),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy('')
            if (j && j.ok) {
              setMsg(T.cfOk)
              setToken('')
              load()
            } else if (j && j.error === 'publicBase-must-be-https') setMsg(T.cfBadDomain)
            else if (j && j.error === 'token-too-short') setMsg(T.cfBadToken)
            else setMsg(T.tsFail + (j && j.error ? ' ' + j.error : ''))
          })
          .catch(() => {
            setBusy('')
            setMsg(T.tsFail)
          })
      }
      const clear = () => {
        if (busy !== '') return
        if (window.confirm(T.cfClear) !== true) return
        setBusy('clear')
        setMsg(undefined)
        fetch(BASE + '/cloudflare/clear', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy('')
            setMsg(j && j.ok ? T.tsDone : T.tsFail)
            load()
          })
          .catch(() => {
            setBusy('')
            setMsg(T.tsFail)
          })
      }
      const installed = st !== undefined && st.cloudflaredInstalled === true
      const statusText =
        st === undefined ? T.cfLoading : installed !== true ? T.cfNoBin : `${T.cfMode}: ${st.mode || '—'}`
      const svcText =
        st === undefined
          ? null
          : st.serviceRunning === true
            ? T.cfSvcRunning
            : st.serviceInstalled === true
              ? T.cfSvcInstalled
              : T.cfSvcOff
      const act = (name, body) => {
        if (busy !== '') return
        setBusy(name)
        setMsg(undefined)
        fetch(`${BASE}/cloudflare/${name}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy('')
            if (j && j.ok) setMsg(name === 'service-install' ? T.cfSvcNote : T.tsDone)
            else if (j && j.error === 'needs-admin') setMsg(T.cfNeedsAdmin)
            else if (j && j.error === 'publicBase-must-be-https') setMsg(T.cfBadDomain)
            else if (j && j.error === 'token-too-short') setMsg(T.cfBadToken)
            else setMsg(T.tsFail + (j && j.error ? ' ' + j.error : ''))
            load()
          })
          .catch(() => {
            setBusy('')
            setMsg(T.tsFail)
          })
      }
      return h(
        'div',
        { className: 'dmb-cf' },
        h(ConfigTitle, { title: T.cfTitle, help: `${T.cfHelp}\n\n${T.cfSvcNote}` }),
        h('div', { className: 'dmb-muted' }, statusText),
        st && st.publicBase ? h('div', { className: 'dmb-addr' }, st.publicBase) : null,
        st && st.hasToken
          ? h('div', { className: 'dmb-muted' }, T.cfTokenSaved + (st.configuredPublicBase ? ' · ' + st.configuredPublicBase : ''))
          : null,
        st && st.reachable !== undefined
          ? h('div', { className: 'dmb-muted' }, `${T.cfReachable}: ${st.reachable ? '✓' : '✗'}`)
          : null,
        svcText ? h('div', { className: 'dmb-muted' }, svcText) : null,
        st && st.watchdog
          ? h('div', { className: 'dmb-muted' }, `${T.wdNote}${st.watchdog.lastAction ? `（${T.wdLast}: ${st.watchdog.lastAction}）` : ''}`)
          : null,
        h(
          'div',
          { className: 'dmb-device-actions' },
          h('button', { type: 'button', className: 'dmb-btn', onClick: checkFw, disabled: busy !== '' || (fw && fw.loading) }, T.fwCheck),
          fw && fw.loading ? h('div', { className: 'dmb-muted' }, T.fwLoading) : null,
          fw && !fw.loading && fw.error ? h('div', { className: 'dmb-muted' }, T.fwErr + fw.error) : null,
          fw && !fw.loading && !fw.error && fw.blockers.length === 0 ? h('div', { className: 'dmb-muted' }, T.fwNone) : null,
          fw && !fw.loading && !fw.error && fw.blockers.length > 0
            ? h(
                'div',
                null,
                h('div', { className: 'dmb-muted' }, T.fwFound + fw.blockers.map((b) => b.display || b.name).join('、')),
                h('button', { type: 'button', className: 'dmb-btn primary', onClick: unblockFw, disabled: busy !== '' }, T.fwUnblock),
              )
            : null,
        ),
        h('input', {
          type: 'password',
          placeholder: T.cfTokenPh,
          value: token,
          onChange: (e) => setToken(e.target.value),
          autoComplete: 'off',
        }),
        h('input', {
          type: 'url',
          placeholder: T.cfDomainPh,
          value: domain,
          onChange: (e) => setDomain(e.target.value),
          autoComplete: 'off',
        }),
        h(
          'div',
          { className: 'dmb-device-actions' },
          h('button', { type: 'button', className: 'dmb-btn', onClick: load, disabled: busy !== '' }, T.refresh),
          h('button', { type: 'button', className: 'dmb-btn primary', onClick: save, disabled: busy !== '' }, T.cfSave),
          h('button', { type: 'button', className: 'dmb-btn', onClick: clear, disabled: busy !== '' }, T.cfClear),
          st && st.serviceInstalled !== true
            ? h('button', {
                type: 'button',
                className: 'dmb-btn',
                onClick: () => act('service-install', { token: token.trim(), publicBase: domain.trim() }),
                disabled: busy !== '',
              }, T.cfSvcInstall)
            : h('button', {
                type: 'button',
                className: 'dmb-btn',
                onClick: () => act('service-uninstall'),
                disabled: busy !== '',
              }, T.cfSvcUninstall),
        ),
        msg ? h('div', { className: 'dmb-muted' }, msg) : null,
      )
    }

    /** 连接手机卡片：一个二维码同时服务 APP 与浏览器；绑定密码收进折叠兜底区。 */
    function BindingCard() {
      ensureStyle()
      const [st, setSt] = react.useState(undefined)
      const [scanQr, setScanQr] = react.useState(undefined)
      const [busy, setBusy] = react.useState(false)
      const [msg, setMsg] = react.useState(undefined)
      const load = () => {
        fetch(BASE + '/pairing.json', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : undefined))
          .then((j) => {
            if (j && j.ok === true) setSt(j)
          })
          .catch(() => undefined)
        // 扫码连接二维码：loopback-only 端点签发一次性连接码，编码为 https 配对 URL
        // （APP 识别 URL 里的 base+code 自动配对；浏览器打开同一 URL 显示一键绑定按钮）。
        fetch(BASE + '/quick-link', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
          .then((r) => (r.ok ? r.json() : undefined))
          .then((j) => {
            if (j && j.ok === true && typeof j.qrDataUrl === 'string') setScanQr(j.qrDataUrl)
          })
          .catch(() => undefined)
      }
      react.useEffect(() => {
        load()
      }, [])
      const copy = () => {
        const value = st?.password ?? ''
        if (value === '') return
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(value).then(() => setMsg(T.bindCopied)).catch(() => setMsg(T.bindFailed))
          return
        }
        try {
          const area = document.createElement('textarea')
          area.value = value
          area.style.position = 'fixed'
          area.style.opacity = '0'
          document.body.appendChild(area)
          area.select()
          const ok = document.execCommand('copy')
          document.body.removeChild(area)
          setMsg(ok ? T.bindCopied : T.bindFailed)
        } catch {
          setMsg(T.bindFailed)
        }
      }
      const regenerate = (value) => {
        if (busy) return
        const chosen = typeof value === 'string' ? value.trim() : ''
        if (chosen !== '' && (chosen.length < 6 || chosen.length > 64)) {
          setMsg(T.bindBadLength)
          return
        }
        setBusy(true)
        setMsg(undefined)
        fetch(BASE + '/binding/regenerate', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: chosen }),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy(false)
            if (j && j.ok === true) {
              setSt((prev) => ({
                ...(prev ?? {}),
                password: j.password,
                hasCustomBinding: j.hasCustomBinding,
                createdAt: j.createdAt,
              }))
              setMsg(chosen === '' ? T.bindRegened : T.bindSaved)
            } else if (j && j.error === 'binding-password-length') setMsg(T.bindBadLength)
            else setMsg(T.bindFailed)
          })
          .catch(() => {
            setBusy(false)
            setMsg(T.bindFailed)
          })
      }
      return h(
        'div',
        { className: 'dmb-bind' },
        h('div', { className: 'dmb-card-head' }, h(ConfigTitle, { title: T.pairCardTitle, help: `${T.bindHint}\n\n${T.quickLinkQrHint}` })),
        scanQr
          ? h('img', { className: 'dmb-qr', src: scanQr, alt: T.quickLinkQrAlt })
          : h('div', { className: 'dmb-muted' }, T.bindFailed),
        h(
          'div',
          { className: 'dmb-device-actions' },
          h('button', { type: 'button', className: 'dmb-btn', disabled: busy, onClick: load }, T.pairRefreshQr),
        ),
        h(
          'details',
          { className: 'dmb-pair-fallback' },
          h('summary', null, T.pairFallback),
          st?.pairUrl ? h('div', { className: 'dmb-addr' }, st.pairUrl) : null,
          st?.password ? h('div', { className: 'dmb-password' }, st.password) : null,
          st?.hasCustomBinding === true ? h('div', { className: 'dmb-muted' }, T.bindCustomNote) : null,
          h(
            'div',
            { className: 'dmb-device-actions' },
            h('button', { type: 'button', className: 'dmb-btn', disabled: busy || !st?.password, onClick: copy }, T.bindCopy),
            h('button', { type: 'button', className: 'dmb-btn', disabled: busy, onClick: () => regenerate(undefined) }, T.bindRegen),
          ),
        ),
        msg ? h('div', { className: 'dmb-muted' }, msg) : null,
      )
    }

    /** SakuraFrp 免费穿透：国内用户免域名、免公网 IP、免端口转发的稳定接入档。 */
    function SakuraCard() {
      ensureStyle()
      const [st, setSt] = react.useState(undefined)
      const [token, setToken] = react.useState('')
      const [tunnelId, setTunnelId] = react.useState('')
      const [choice, setChoice] = react.useState('auto')
      const [domain, setDomain] = react.useState('')
      const [busy, setBusy] = react.useState('')
      const [msg, setMsg] = react.useState(undefined)
      const load = () => {
        fetch(BASE + '/sakura.json', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : undefined))
          .then((j) => {
            if (!j || j.ok !== true) return
            setSt(j)
            if (j.tunnelId && tunnelId === '') setTunnelId(j.tunnelId)
            if (j.customDomain && domain === '') setDomain(j.customDomain)
            if (j.customDomain) setChoice('custom')
          })
          .catch(() => undefined)
      }
      react.useEffect(() => {
        load()
      }, [])
      const post = (path, body) =>
        fetch(BASE + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).then((r) => r.json())
      const save = () => {
        if (busy !== '') return
        if (token.trim() === '') {
          setMsg(T.sfBadKey)
          return
        }
        if (tunnelId.trim() === '') {
          setMsg(T.sfBadId)
          return
        }
        if (choice === 'custom' && /^https?:\/\/[^\s]+$/i.test(domain.trim()) !== true) {
          setMsg(T.sfBadDomain)
          return
        }
        setBusy('save')
        setMsg(undefined)
        post('/sakura/setup', {
          token: token.trim(),
          tunnelId: tunnelId.trim(),
          domainChoice: choice,
          domain: choice === 'custom' ? domain.trim() : '',
        })
          .then((j) => {
            setBusy('')
            if (j && j.ok === true) {
              setToken('')
              setMsg(T.sfOk)
              load()
            } else if (j && j.error === 'sakura-token-required') setMsg(T.sfBadKey)
            else if (j && j.error === 'sakura-tunnelid-required') setMsg(T.sfBadId)
            else if (j && j.error === 'sakura-domain-invalid') setMsg(T.sfBadDomain)
            else setMsg(T.bindFailed + (j && j.error ? ' ' + j.error : ''))
          })
          .catch(() => {
            setBusy('')
            setMsg(T.bindFailed)
          })
      }
      const clear = () => {
        if (busy !== '') return
        if (typeof window !== 'undefined' && window.confirm && window.confirm(T.sfClearAsk) !== true) return
        setBusy('clear')
        setMsg(undefined)
        post('/sakura/clear', {})
          .then((j) => {
            setBusy('')
            if (j && j.ok === true) {
              setChoice('auto')
              setDomain('')
              setMsg(T.sfDown)
              load()
            } else setMsg(T.bindFailed)
          })
          .catch(() => {
            setBusy('')
            setMsg(T.bindFailed)
          })
      }
      const statusLine =
        st === undefined
          ? T.sfLoading
          : [
              T.sfMode + ': ' + (st.mode || 'quick'),
              st.frpcInstalled === true ? 'frpc ' + (st.version || '') : T.sfNoBin,
              st.running === true ? T.sfRunning : T.sfDown,
              st.reachable === true ? T.sfReachable : '',
              st.publicBase ? T.sfAddr + ': ' + st.publicBase : '',
              st.lastError || '',
            ]
              .filter(Boolean)
              .join(' · ')
      return h(
        'div',
        { className: 'dmb-sf' },
        h(ConfigTitle, { title: T.sfTitle, help: `${T.sfHelp}\n\n${T.sfHttpWarn}` }),
        h('div', { className: 'dmb-muted' }, statusLine),
        h('input', {
          type: 'password',
          placeholder: T.sfKeyPh,
          value: token,
          autoComplete: 'off',
          onChange: (e) => setToken(e.target.value),
        }),
        h('input', {
          type: 'text',
          placeholder: T.sfIdPh,
          value: tunnelId,
          autoComplete: 'off',
          onChange: (e) => setTunnelId(e.target.value),
        }),
        h(
          'div',
          { className: 'dmb-sf-choice' },
          h(
            'label',
            null,
            h('input', {
              type: 'radio',
              name: 'dmb-sf-choice',
              checked: choice === 'auto',
              onChange: () => setChoice('auto'),
            }),
            T.sfRandom,
          ),
          h(
            'label',
            null,
            h('input', {
              type: 'radio',
              name: 'dmb-sf-choice',
              checked: choice === 'custom',
              onChange: () => setChoice('custom'),
            }),
            T.sfCustom,
          ),
        ),
        choice === 'custom'
          ? h('input', {
              type: 'url',
              placeholder: T.sfDomainPh,
              value: domain,
              autoComplete: 'off',
              onChange: (e) => setDomain(e.target.value),
            })
          : null,
        h(
          'div',
          { className: 'dmb-device-actions' },
          h('button', { type: 'button', className: 'dmb-btn', onClick: load, disabled: busy !== '' }, T.refresh),
          h('button', { type: 'button', className: 'dmb-btn primary', onClick: save, disabled: busy !== '' }, T.sfSave),
          h('button', { type: 'button', className: 'dmb-btn', onClick: clear, disabled: busy !== '' }, T.sfClear),
        ),
        h(
          'div',
          { className: 'dmb-muted' },
          h(
            'a',
            { href: 'https://www.natfrp.com/tunnel/download', target: '_blank', rel: 'noopener noreferrer' },
            T.sfDownload,
          ),
        ),
        st?.hasKey === true ? h('div', { className: 'dmb-muted' }, T.sfKeySaved) : null,
        msg ? h('div', { className: 'dmb-muted' }, msg) : null,
      )
    }

    /** 配置项标题 + 圆圈问号；说明只在 hover / focus / 点击时出现，避免主页面堆文案。 */
    function HelpTip(props) {
      const text = typeof props.text === 'string' ? props.text.trim() : ''
      if (text === '') return null
      return h(
        'span',
        { className: 'dmb-help' },
        h(
          'button',
          {
            type: 'button',
            className: 'dmb-help-btn',
            'aria-label': props.label || '说明',
            onClick: (e) => e.stopPropagation(),
            onMouseDown: (e) => e.stopPropagation(),
          },
          '?',
        ),
        h('span', { className: 'dmb-help-pop', role: 'tooltip' }, text),
      )
    }

    function ConfigTitle(props) {
      return h(
        'div',
        { className: 'dmb-config-title' },
        h('span', null, props.title),
        props.help ? h(HelpTip, { text: props.help, label: props.label }) : null,
      )
    }

    function Cell(props) {
      return h('div', { className: 'dmb-cell' }, props.label, h('b', null, props.value))
    }

    /** #9 手机端「解绑本机」：设备 cookie 自证身份，只能撤销调用方自己（服务端同样只接受自撤）。 */
    function UnbindSelf() {
      const [session, setSession] = react.useState(undefined) // { deviceId, name } | null
      const [busy, setBusy] = react.useState(false)
      const [note, setNote] = react.useState(undefined)

      react.useEffect(() => {
        fetch(BASE + '/session.json', { credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((json) => setSession(json?.ok === true ? { deviceId: json.deviceId, name: json.name } : null))
          .catch(() => setSession(null))
      }, [])

      const unbind = () => {
        if (busy) return
        if (window.confirm(T.confirmUnbind) !== true) return
        setBusy(true)
        fetch(BASE + '/session/unbind', { method: 'POST', credentials: 'same-origin' })
          .then((response) => {
            if (!response.ok) {
              setNote(T.bindFailed)
              return
            }
            setNote(T.unbound)
            // 只在服务端确认解绑成功后通知原生：停 WS + 置未绑定态，避免用已撤销 token 反复重连。
            try {
              window.DmbNative?.onUnbound?.()
            } catch {
              /* 非 Android WebView / 桥不可用时静默降级 */
            }
          })
          .catch(() => setNote(T.bindFailed))
          .finally(() => setBusy(false))
      }

      if (session === null || session === undefined) return null
      return h(
        'div',
        { className: 'dmb-device-actions' },
        note ? h('div', { className: 'dmb-muted' }, note) : null,
        h(
          'button',
          { type: 'button', className: 'dmb-btn danger', disabled: busy, onClick: unbind },
          T.unbind + (session.name ? `（${session.name}）` : ''),
        ),
      )
    }

    /**
     * 应用自动学习（方案 A）：桌面设置面板里的查看/管理入口。
     * 真正的「录制示范」在对话里通过 phone_learn 工具引导完成（后端已完整）；
     * 这里只做三件事：展示已沉淀配方、导出、删除。只读 loopback 路由，不新增鉴权面。
     */
    function AppLearningCard() {
      const [recipes, setRecipes] = react.useState(undefined)
      const [busy, setBusy] = react.useState(false)
      const [note, setNote] = react.useState(undefined)
      const load = () => {
        fetch(BASE + '/app-memory.json', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : undefined))
          .then((j) => setRecipes(Array.isArray(j?.recipes) ? j.recipes : []))
          .catch(() => setRecipes([]))
      }
      react.useEffect(() => {
        load()
      }, [])
      const statusLabel = (s) =>
        s === 'verified'
          ? T.learnStatusVerified
          : s === 'uncertain'
            ? T.learnStatusUncertain
            : s === 'failed'
              ? T.learnStatusFailed
              : T.learnStatusUnknown
      const exportAll = () => {
        if (busy) return
        setBusy(true)
        fetch(BASE + '/app-memory/export', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
          .then((text) => {
            const blob = new Blob([text], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = 'dsh-app-memory-' + Date.now() + '.json'
            document.body.appendChild(a)
            a.click()
            document.body.removeChild(a)
            URL.revokeObjectURL(url)
          })
          .catch(() => setNote(T.learnNote))
          .finally(() => setBusy(false))
      }
      const remove = (id) => {
        if (busy) return
        setBusy(true)
        fetch(BASE + '/app-memory/remove', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        })
          .then((r) => (r.ok ? load() : setNote(T.learnNote)))
          .catch(() => setNote(T.learnNote))
          .finally(() => setBusy(false))
      }
      const clearAll = () => {
        if (busy || window.confirm(T.learnConfirmClear) !== true) return
        setBusy(true)
        fetch(BASE + '/app-memory/remove', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: '*' }),
        })
          .then((r) => (r.ok ? load() : setNote(T.learnNote)))
          .catch(() => setNote(T.learnNote))
          .finally(() => setBusy(false))
      }
      return h(
        'div',
        { className: 'dmb-learn' },
        h(ConfigTitle, { title: T.learnTitle, help: T.learnHint }),
        h(
          'div',
          { className: 'dmb-learn-head' },
          h('span', null, `${T.learnRecipes}：${recipes === undefined ? '—' : recipes.length}`),
          h(
            'span',
            null,
            h('button', { type: 'button', className: 'dmb-btn', onClick: exportAll, disabled: busy }, T.learnExport),
            ' ',
            h('button', { type: 'button', className: 'dmb-btn danger', onClick: clearAll, disabled: busy }, T.learnRemoveAll),
          ),
        ),
        recipes !== undefined && recipes.length === 0 ? h('div', { className: 'dmb-muted' }, T.learnEmpty) : null,
        recipes !== undefined && recipes.length > 0
          ? h(
              'div',
              { className: 'dmb-learn-list' },
              recipes.map((r) =>
                h(
                  'div',
                  { className: 'dmb-learn-row', key: r.id },
                  h('span', { className: 'dmb-learn-app' }, r.app || r.package || '—'),
                  h('span', { className: 'dmb-muted' }, `${r.intent || r.page || ''} · ${(r.steps || []).length}${T.learnSteps}`),
                  h('span', { className: 'dmb-learn-status' }, statusLabel(r.status)),
                  h(
                    'button',
                    { type: 'button', className: 'dmb-btn danger', disabled: busy, onClick: () => remove(r.id) },
                    T.learnRemove,
                  ),
                ),
              ),
            )
          : null,
        h('div', { className: 'dmb-muted' }, T.learnSafety),
        note ? h('div', { className: 'dmb-muted' }, note) : null,
      )
    }

    /** 双通道手动切换卡片：列出候选通道，点「切到这条」向在线手机下发 switch_channel。 */
    function ChannelSwitchCard() {
      const [channels, setChannels] = react.useState(undefined)
      const [note, setNote] = react.useState(undefined)
      const [busy, setBusy] = react.useState(false)
      const load = () => {
        fetch(BASE + '/channels.json', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : undefined))
          .then((j) => setChannels(Array.isArray(j?.channels) ? j.channels : []))
          .catch(() => setChannels([]))
      }
      react.useEffect(() => {
        load()
      }, [])
      const switchTo = (c) => {
        if (busy) return
        setBusy(true)
        fetch(BASE + '/channel/switch', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ base: c.base }),
        })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
          .then((j) => setNote(T.channelsSwitched.replace('{n}', String(j.sent ?? 0))))
          .catch(() => setNote(T.channelSaveFail.replace('{err}', 'HTTP')))
          .finally(() => setBusy(false))
      }
      return h(
        'div',
        { className: 'dmb-learn' },
        h('div', { className: 'dmb-muted' }, T.channelsHint),
        h(
          'div',
          { className: 'dmb-learn-head' },
          h('button', { type: 'button', className: 'dmb-btn', onClick: load, disabled: busy }, T.channelsRefresh),
        ),
        channels !== undefined && channels.length === 0 ? h('div', { className: 'dmb-muted' }, T.channelsNone) : null,
        channels !== undefined && channels.length > 0
          ? h(
              'div',
              { className: 'dmb-learn-list' },
              channels.map((c) =>
                h(
                  'div',
                  { className: 'dmb-learn-row', key: c.id },
                  h('span', { className: 'dmb-learn-app' }, c.label || c.id),
                  h('span', { className: 'dmb-muted' }, c.base),
                  h(
                    'button',
                    { type: 'button', className: 'dmb-btn', disabled: busy, onClick: () => switchTo(c) },
                    T.channelsSwitch,
                  ),
                ),
              ),
            )
          : null,
        note ? h('div', { className: 'dmb-muted' }, note) : null,
      )
    }

    /**
     * Agent 路由表卡片（PC 设置页）：可视化编辑协作者注册表 + 路由规则，
     * 支持新增自定义 Agent（kind: builtin | cli | custom），试路由基于已保存表验证。
     */
    function AgentRouteCard() {
      const [data, setData] = react.useState(undefined)
      const [draft, setDraft] = react.useState(undefined)
      const [note, setNote] = react.useState(undefined)
      const [busy, setBusy] = react.useState(false)
      const [tryTask, setTryTask] = react.useState('')
      const [tryNote, setTryNote] = react.useState(undefined)
      const apply = (j) => {
        setData(j)
        setDraft({
          agents: Array.isArray(j?.agents) ? j.agents.map((a) => ({ ...a })) : [],
          routes: Array.isArray(j?.routes) ? j.routes.map((r) => ({ ...r })) : [],
        })
        setNote(undefined)
        setTryNote(undefined)
      }
      const load = () => {
        fetch(BASE + '/agent-router.json', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
          .then(apply)
          .catch((e) => setNote(T.agentsLoadFail.replace('{err}', String(e?.message ?? e))))
      }
      react.useEffect(() => {
        load()
      }, [])
      const post = (path, body, done) => {
        if (busy) return
        setBusy(true)
        setNote(undefined)
        fetch(BASE + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + String(r.status)))))
          .then((j) => {
            if (j.ok === false) return Promise.reject(new Error(String(j.error ?? 'rejected')))
            done?.(j)
          })
          .catch((e) => setNote(T.agentsSaveFail.replace('{err}', String(e?.message ?? e))))
          .finally(() => setBusy(false))
      }
      const save = () =>
        post('/agent-router/all', { agents: draft?.agents ?? [], routes: draft?.routes ?? [] }, (j) => {
          apply(j)
          setNote(T.agentsSaved)
        })
      const reset = () => {
        if (typeof window.confirm === 'function' && !window.confirm(T.agentsResetConfirm)) return
        post('/agent-router/reset', {}, (j) => {
          apply(j)
          setNote(T.agentsResetDone)
        })
      }
      const tryRoute = () =>
        post('/agent-router/try', { task: tryTask }, (j) => {
          setTryNote(j.agent === null ? T.agentsTryNone : T.agentsTryResult.replace('{rule}', String(j.matched ?? '')).replace('{agent}', String(j.agent ?? '')).replace('{fallback}', String(j.fallback ?? '')))
        })
      const patchAgent = (i, patch) =>
        setDraft((d) => ({ ...d, agents: d.agents.map((a, idx) => (idx === i ? { ...a, ...patch } : a)) }))
      const patchRoute = (i, patch) =>
        setDraft((d) => ({ ...d, routes: d.routes.map((r, idx) => (idx === i ? { ...r, ...patch } : r)) }))
      const addAgent = () =>
        setDraft((d) => ({
          ...d,
          agents: [
            ...d.agents,
            { id: 'custom-' + String(Date.now()).slice(-6), name: 'New agent', kind: 'custom', enabled: false, description: '' },
          ],
        }))
      const removeAgent = (i) => setDraft((d) => ({ ...d, agents: d.agents.filter((_, idx) => idx !== i) }))
      const addRoute = () =>
        setDraft((d) => ({
          ...d,
          routes: [
            ...d.routes,
            { id: 'custom-' + String(Date.now()).slice(-6), label: 'New rule', keywords: [], preferred: d.agents[0]?.id ?? '', fallback: '', note: '' },
          ],
        }))
      const removeRoute = (i) => setDraft((d) => ({ ...d, routes: d.routes.filter((_, idx) => idx !== i) }))
      const changed = data !== undefined && draft !== undefined
        && (JSON.stringify(data.agents) !== JSON.stringify(draft.agents) || JSON.stringify(data.routes) !== JSON.stringify(draft.routes))
      if (data === undefined || draft === undefined) {
        return h(
          'div',
          { className: 'dmb-learn' },
          h('div', { className: 'dmb-muted' }, T.agentsHint),
          note ? h('div', { className: 'dmb-muted', role: 'status' }, note, h('button', { type: 'button', className: 'dmb-btn', onClick: load }, T.agentsReload)) : null,
        )
      }
      // 关键词是字符串草稿（避免逐字输入被 split 吞掉分隔符），失焦/保存时解析。
      const kwValue = (list) => Array.isArray(list) ? list.join(', ') : ''
      const parseKw = (text) => String(text).split(/[,，]/).map((s) => s.trim()).filter(Boolean)
      const agentOptions = (selected) => [
        h('option', { value: '' }, T.agentsUnspecified),
        ...draft.agents.map((a) => h('option', { value: a.id, key: a.id }, a.name)),
      ]
      return h(
        'div',
        { className: 'dmb-learn' },
        h('div', { className: 'dmb-muted' }, T.agentsHint),
        h(
          'div',
          { className: 'dmb-learn-head' },
          h('button', { type: 'button', className: 'dmb-btn', onClick: load, disabled: busy }, T.agentsReload),
          h('button', { type: 'button', className: 'dmb-btn', onClick: addAgent, disabled: busy, 'aria-label': T.agentsAdd }, '+'),
          h('button', { type: 'button', className: 'dmb-btn', onClick: save, disabled: busy }, T.agentsSave),
          changed ? h('span', { className: 'dmb-muted' }, T.agentsDirty) : null,
          h('button', { type: 'button', className: 'dmb-btn', onClick: reset, disabled: busy }, T.agentsReset),
        ),
        h('div', { className: 'dmb-muted' }, T.agentsName + ' · ' + T.agentsKind + ' · ' + T.agentsKeywords + ' · ' + T.agentsNote),
        h(
          'div',
          { className: 'dmb-learn-list' },
          draft.agents.map((a, i) =>
            h(
              'div',
              { className: 'dmb-agent-row', key: a.id ?? String(i) },
              h('input', {
                className: 'dmb-input',
                value: a.name,
                'aria-label': T.agentsName,
                onChange: (e) => patchAgent(i, { name: e.target.value }),
              }),
              h(
                'select',
                { className: 'dmb-input', value: a.kind === 'subagent' ? 'builtin' : a.kind, 'aria-label': T.agentsKind, onChange: (e) => patchAgent(i, { kind: e.target.value }) },
                h('option', { value: 'builtin' }, T.agentsKindSubagent),
                h('option', { value: 'cli' }, T.agentsKindCli),
                h('option', { value: 'custom' }, T.agentsKindCustom),
              ),
              h('input', {
                className: 'dmb-input dmb-agent-kw',
                defaultValue: kwValue(a.keywords),
                key: `kw-${a.id ?? i}`,
                placeholder: T.agentsKeywords,
                'aria-label': T.agentsKeywords,
                onChange: (e) => {
                  const el = e.target
                  el.dataset.dirty = '1'
                },
                onBlur: (e) => patchAgent(i, { keywords: parseKw(e.target.value) }),
              }),
              h('input', {
                className: 'dmb-input dmb-agent-note',
                value: a.description ?? '',
                placeholder: T.agentsNote,
                'aria-label': T.agentsNote,
                onChange: (e) => patchAgent(i, { description: e.target.value }),
              }),
              h(
                'label',
                { className: 'dmb-muted' },
                h('input', { type: 'checkbox', checked: a.enabled !== false, onChange: (e) => patchAgent(i, { enabled: e.target.checked }) }),
                T.agentsEnabled,
              ),
              h('button', { type: 'button', className: 'dmb-btn', disabled: busy, 'aria-label': T.agentsRemove + ' ' + a.name, onClick: () => removeAgent(i) }, '×'),
            ),
          ),
        ),
        h('div', { className: 'dmb-muted' }, T.agentsRoutesTitle),
        h(
          'div',
          { className: 'dmb-learn-head' },
          h('button', { type: 'button', className: 'dmb-btn', onClick: addRoute, disabled: busy, 'aria-label': T.agentsRouteAdd }, '+'),
        ),
        h(
          'div',
          { className: 'dmb-learn-list' },
          draft.routes.map((r, i) =>
            h(
              'div',
              { className: 'dmb-agent-row', key: r.id ?? String(i) },
              h('input', {
                className: 'dmb-input',
                value: r.label,
                'aria-label': T.agentsRouteLabel,
                onChange: (e) => patchRoute(i, { label: e.target.value, id: e.target.value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || r.id }),
              }),
              h('input', {
                className: 'dmb-input dmb-agent-kw',
                defaultValue: kwValue(r.keywords),
                key: `rkw-${r.id ?? i}`,
                placeholder: T.agentsRouteKeywords,
                'aria-label': T.agentsRouteKeywords,
                onBlur: (e) => patchRoute(i, { keywords: parseKw(e.target.value) }),
              }),
              h(
                'select',
                { className: 'dmb-input', value: r.preferred ?? '', 'aria-label': T.agentsRoutePreferred, onChange: (e) => patchRoute(i, { preferred: e.target.value }) },
                ...agentOptions(r.preferred),
              ),
              h(
                'select',
                { className: 'dmb-input', value: r.fallback ?? '', 'aria-label': T.agentsRouteFallback, onChange: (e) => patchRoute(i, { fallback: e.target.value }) },
                ...agentOptions(r.fallback),
              ),
              r.default === true ? h('span', { className: 'dmb-muted' }, T.agentsRouteDefault) : h('button', { type: 'button', className: 'dmb-btn', disabled: busy, 'aria-label': T.agentsRemove + ' ' + r.label, onClick: () => removeRoute(i) }, '×'),
            ),
          ),
        ),
        h('div', { className: 'dmb-muted' }, T.agentsTrySaved),
        h(
          'div',
          { className: 'dmb-learn-head' },
          h('input', {
            className: 'dmb-input dmb-agent-try',
            value: tryTask,
            placeholder: T.agentsTryTask,
            'aria-label': T.agentsTryTask,
            onChange: (e) => setTryTask(e.target.value),
          }),
          h('button', { type: 'button', className: 'dmb-btn', disabled: busy || tryTask.trim() === '', onClick: tryRoute }, T.agentsTry),
        ),
        tryNote ? h('div', { className: 'dmb-muted', role: 'status' }, tryNote) : null,
        note ? h('div', { className: 'dmb-muted', role: 'status' }, note) : null,
      )
    }

    /**
     * 配置页顶部的常驻条：要 Star + 提 issue。
     *
     * 为什么不是弹窗：用户已经关了欢迎卡之后，这里是他「想起来了想支持一下」的唯一入口；
     * 弹窗式的挽留会变成骚扰。所以做成一条可折叠的常驻条，放在面板最上方、
     * 所有 <details> 分组之外（不随分组收起而消失）。
     * 「不再显示」写 localStorage：这是纯展示偏好，不涉及跨端口/跨设备语义，
     * 与欢迎卡的落盘节奏（lib/star-cadence.js）是两件事。
     */
    const STAR_BAR_HIDDEN_KEY = 'dsh-mobile-bridge:star-bar-hidden'

    function starBarHidden() {
      try {
        return window.localStorage.getItem(STAR_BAR_HIDDEN_KEY) === '1'
      } catch {
        return false
      }
    }

    function StarBar() {
      const [hidden, setHidden] = react.useState(() => starBarHidden())
      react.useEffect(() => {
        // A-7：SettingsPanel 里的恢复开关写掉同一个键后广播一次，本条立即重新出现。
        const onRestore = () => setHidden(false)
        window.addEventListener('dmb-starbar-restore', onRestore)
        return () => window.removeEventListener('dmb-starbar-restore', onRestore)
      }, [])
      if (hidden) return null
      const hide = () => {
        try {
          window.localStorage.setItem(STAR_BAR_HIDDEN_KEY, '1')
        } catch { /* 隐私模式：本次隐藏，刷新后再出现 */ }
        setHidden(true)
        showPhoneModeToast(T.starCardHiddenToast)
      }
      return h(
        'div',
        { className: 'dmb-starbar' },
        h(
          'div',
          { className: 'dmb-starbar-text' },
          h('b', null, T.starCardTitle),
          h('span', null, T.starCardBody),
        ),
        h(
          'div',
          { className: 'dmb-starbar-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'dmb-btn dmb-starbar-star',
              onClick: () => {
                const result = openExternal(REPO_URL)
                if (!result.started) showPhoneModeToast(REPO_URL)
                void copyText(REPO_URL)
              },
            },
            T.starCardStar,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dmb-btn',
              onClick: () => {
                const result = openExternal(ISSUE_URL)
                if (!result.started) showPhoneModeToast(ISSUE_URL)
              },
            },
            T.starCardIssue,
          ),
          h('button', { type: 'button', className: 'dmb-btn dmb-starbar-hide', onClick: hide }, T.starCardHide),
        ),
      )
    }

    /** A-7：StarBar「不再显示」的恢复入口 —— 读写 STAR_BAR_HIDDEN_KEY，与 StarBar 同一持久化键。 */
    function StarBarRestore() {
      const [hidden, setHidden] = react.useState(() => starBarHidden())
      return h(
        'div',
        null,
        h('div', { className: 'dmb-muted' }, T.starBarRestoreHint),
        hidden
          ? h(
              'button',
              {
                type: 'button',
                className: 'dmb-btn',
                onClick: () => {
                  try {
                    window.localStorage.removeItem(STAR_BAR_HIDDEN_KEY)
                  } catch { /* 隐私模式：本次会话内恢复 */ }
                  setHidden(false)
                  showPhoneModeToast(T.starBarRestoreDone)
                  try {
                    window.dispatchEvent(new CustomEvent('dmb-starbar-restore'))
                  } catch { /* ignore */ }
                },
              },
              T.starBarRestoreTitle,
            )
          : null,
      )
    }

    /** C2 契约：网关日志入口 —— GET <routePrefix>/logs/tail.json（loopback-only），失败显示错误提示。 */
    function LogsCard() {
      const [state, setState] = react.useState(null) // null=未加载；{lines}|{error}
      const view = () => {
        fetch(BASE + '/logs/tail.json', { credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : null))
          .then((json) => {
            const lines = Array.isArray(json?.lines) ? json.lines : Array.isArray(json) ? json : null
            setState(lines !== null ? { lines } : { error: true })
          })
          .catch(() => setState({ error: true }))
      }
      return h(
        'div',
        null,
        h('button', { type: 'button', className: 'dmb-btn', onClick: view }, T.logsView),
        state?.error === true
          ? h('div', { className: 'dmb-muted' }, T.logsLoadError)
          : state?.lines
            ? h(
                'div',
                null,
                h('div', { className: 'dmb-muted' }, T.logsHint),
                h(
                  'div',
                  { className: 'dmb-logs' },
                  state.lines.length === 0 ? T.logsEmpty : state.lines.map((line) => String(line)).join('\n'),
                ),
              )
            : null,
      )
    }

    /* ---------------- Personal Agent 控制台 ---------------- */

    /**
     * 控制台数据源：规则、决策留痕、正文白名单。
     * 三条路由都是 loopback-only，因此只在桌面端拉取；手机端不请求，避免无意义的 401。
     */
    function usePersonalAgent(enabled) {
      const [state, setState] = react.useState(undefined) // undefined=加载中, null=失败
      const reload = react.useCallback(() => {
        if (enabled !== true) return
        fetch(BASE + '/personal-agent/state.json', { credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((json) => setState(json ?? null))
          .catch(() => setState(null))
      }, [enabled])
      react.useEffect(reload, [reload])
      return [state, reload]
    }

    /** 控制台某一组崩溃时不连坐整个设置页（规则文件被手改成畸形结构也能降级显示）。 */
    class PaBoundary extends react.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        console.warn('[mobile-agent] personal agent panel failed:', error)
      }

      render() {
        return this.state.failed === true ? h('div', { className: 'dmb-pa-empty' }, T.paLoadError) : this.props.children
      }
    }

    function PaNote(props) {      return h(
        'div',
        { className: 'dmb-pa-note' },
        h(
          'svg',
          {
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: '1.7',
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          h('circle', { cx: '12', cy: '12', r: '9' }),
          h('path', { d: 'M12 11v5M12 8h.01' }),
        ),
        h('span', null, props.children),
      )
    }

    function CooldownTag(props) {
      const ms = Number(props.ms)
      const text = Number.isFinite(ms) && ms > 0 ? `${Math.round(ms / 1000)}s` : '—'
      return h('span', { className: 'dmb-tag' }, `cooldown ${text}`)
    }

    /** 事件规则：只做「启用/停用/删除」，规则内容仍以文件为准，避免两套编辑器。 */
    function PersonalRulesCard(props) {
      const [busy, setBusy] = react.useState(false)
      const state = props.state
      const rules = Array.isArray(state?.rules) ? state.rules : null

      const patch = (rule, nextEnabled) => {
        if (busy) return
        setBusy(true)
        fetch(BASE + '/personal-agent/rules', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ rule: { ...rule, enabled: nextEnabled } }),
        })
          .then(() => props.reload())
          .catch(() => undefined)
          .finally(() => setBusy(false))
      }

      const drop = (rule) => {
        if (busy) return
        if (window.confirm(`${T.paRuleDelete}：${rule.id}？`) !== true) return
        setBusy(true)
        fetch(BASE + '/personal-agent/rules/delete', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: rule.id }),
        })
          .then(() => props.reload())
          .catch(() => undefined)
          .finally(() => setBusy(false))
      }

      return h(
        'div',
        null,
        state === null ? h('div', { className: 'dmb-muted' }, T.paLoadError) : null,
        state === undefined ? h('div', { className: 'dmb-muted' }, T.paLoading) : null,
        rules !== null && rules.length === 0
          ? h('div', { className: 'dmb-pa-empty' }, `${T.paRulesEmpty}${state?.rulesPath ?? ''}`)
          : null,
        rules !== null
          ? rules.map((rule) =>
              h(
                'div',
                { className: 'dmb-pa-row', key: rule.id },
                h(
                  'div',
                  null,
                  h('div', { className: 'dmb-pa-name' }, rule.id),
                  h(
                    'div',
                    { className: 'dmb-pa-meta' },
                    h('span', { className: `dmb-tag${rule.enabled ? ' ok' : ''}` }, rule.enabled ? 'ON' : 'OFF'),
                    h('span', { className: 'dmb-tag' }, rule.trigger?.event ?? '—'),
                    rule.trigger?.packageName
                      ? h('span', { className: 'dmb-tag' }, rule.trigger.packageName)
                      : null,
                    h('span', { className: 'dmb-tag' }, rule.mode ?? 'shadow'),
                    rule.action?.type === 'plan'
                      ? h('span', { className: 'dmb-tag' }, `${rule.action.steps?.length ?? 0} steps`)
                      : null,
                    h(CooldownTag, { ms: rule.cooldownMs }),
                  ),
                ),
                h(
                  'div',
                  { className: 'dmb-pa-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dmb-btn small',
                      disabled: busy,
                      onClick: () => patch(rule, rule.enabled !== true),
                    },
                    rule.enabled ? T.paRuleOn : T.paRuleOff,
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dmb-btn small danger', disabled: busy, onClick: () => drop(rule) },
                    T.paRuleDelete,
                  ),
                ),
              ),
            )
          : null,
        h(PaNote, null, T.paRulesHelp),
      )
    }

    /** Skill 库：只列与「验证」，重放仍由事件触发；不在 UI 上伪造一次没有上下文的运行。 */
    function PersonalSkillsCard() {
      const [payload, setPayload] = react.useState(undefined)
      const [busyId, setBusyId] = react.useState(undefined)

      const reload = react.useCallback(() => {
        fetch(BASE + '/skills.json', { credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((json) => setPayload(json ?? null))
          .catch(() => setPayload(null))
      }, [])
      react.useEffect(reload, [reload])

      const promote = (skill) => {
        if (busyId !== undefined) return
        if (window.confirm(`${T.paSkillVerify}：${skill.id} v${skill.version}？`) !== true) return
        setBusyId(skill.id)
        fetch(BASE + '/skills/promote', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: skill.id, status: 'verified' }),
        })
          .then(() => reload())
          .catch(() => undefined)
          .finally(() => setBusyId(undefined))
      }

      const skills = Array.isArray(payload?.skills) ? payload.skills : null
      return h(
        'div',
        null,
        payload === null ? h('div', { className: 'dmb-muted' }, T.paLoadError) : null,
        payload === undefined ? h('div', { className: 'dmb-muted' }, T.paLoading) : null,
        skills !== null && skills.length === 0 ? h('div', { className: 'dmb-pa-empty' }, T.paSkillsEmpty) : null,
        skills !== null
          ? skills.map((skill) =>
              h(
                'div',
                { className: 'dmb-pa-row', key: `${skill.id}@${skill.version}` },
                h(
                  'div',
                  null,
                  h('div', { className: 'dmb-pa-name' }, skill.description || skill.id),
                  h(
                    'div',
                    { className: 'dmb-pa-meta' },
                    h(
                      'span',
                      { className: `dmb-tag${skill.status === 'verified' ? ' ok' : ' warn'}` },
                      skill.status,
                    ),
                    h('span', { className: 'dmb-tag' }, `id ${skill.id}`),
                    h('span', { className: 'dmb-tag' }, `v${skill.version}`),
                    h('span', { className: 'dmb-tag' }, skill.package ?? '—'),
                    h('span', { className: 'dmb-tag' }, `${skill.plan?.steps?.length ?? 0} steps`),
                  ),
                ),
                h(
                  'div',
                  { className: 'dmb-pa-actions' },
                  skill.status === 'verified'
                    ? null
                    : h(
                        'button',
                        {
                          type: 'button',
                          className: 'dmb-btn small',
                          disabled: busyId !== undefined,
                          onClick: () => promote(skill),
                        },
                        T.paSkillVerify,
                      ),
                ),
              ),
            )
          : null,
        h(PaNote, null, T.paSkillReplayNote),
      )
    }

    /** 正文白名单：只读。采集白名单在手机端 Kotlin 常量里，改这里不会生效，必须双端同步。 */
    function PersonalWhitelistCard(props) {
      const list = Array.isArray(props.state?.whitelist) ? props.state.whitelist : null
      return h(
        'div',
        null,
        props.state === undefined ? h('div', { className: 'dmb-muted' }, T.paLoading) : null,
        props.state === null ? h('div', { className: 'dmb-muted' }, T.paLoadError) : null,
        list === null || list.length === 0
          ? h('div', { className: 'dmb-pa-empty' }, T.paWhitelistEmpty)
          : h(
              'div',
              { className: 'dmb-pa-meta' },
              list.map((pkg) => h('span', { className: 'dmb-tag ok', key: pkg }, pkg)),
            ),
        h(PaNote, null, T.paWhitelistHelp),
      )
    }

    const PA_OUTCOME_TEXT = {
      matched: ZH ? '事件已匹配' : 'Matched',
      executing: ZH ? '进入执行' : 'Executing',
      released: ZH ? '步骤已释放' : 'Released',
      'shadow-released': ZH ? '影子放行' : 'Shadow released',
      shadow: ZH ? '影子模式' : 'Shadow',
      blocked: ZH ? '已拦截' : 'Blocked',
      'skipped-cooldown': ZH ? '冷却跳过' : 'Cooldown skip',
      'skipped-screen-state': ZH ? '屏幕状态不符' : 'Screen state skip',
      'deferred-screen-off': ZH ? '熄屏排队' : 'Deferred (screen off)',
      'deferred-expired': ZH ? '排队超时' : 'Deferred expired',
      'deferred-skipped-screen-state': ZH ? '排队作废' : 'Deferred dropped',
    }
    const PA_EXECUTED = new Set(['matched', 'executing', 'released', 'shadow', 'shadow-released'])
    const PA_FILTERS = [
      ['all', () => true],
      ['executed', (outcome) => PA_EXECUTED.has(outcome)],
      ['blocked', (outcome) => outcome === 'blocked'],
      ['skipped', (outcome) => !PA_EXECUTED.has(outcome) && outcome !== 'blocked'],
    ]

    /** 最近决策：只读留痕 + 按结果筛选 + 导出 JSON（回答「为什么触发/为什么没触发」）。 */
    function PersonalDecisionsCard(props) {
      const [filter, setFilter] = react.useState('all')
      const all = Array.isArray(props.state?.decisions) ? props.state.decisions : null
      const rows = all === null ? null : all.filter((entry) => PA_FILTERS.find(([id]) => id === filter)[1](entry.outcome))
      const label = (outcome) => PA_OUTCOME_TEXT[outcome] ?? outcome

      const exportJson = () => {
        try {
          const blob = new Blob([JSON.stringify(all ?? [], null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = `personal-agent-decisions-${Date.now()}.json`
          anchor.click()
          setTimeout(() => URL.revokeObjectURL(url), 2000)
        } catch {
          /* 导出是增强，失败不打断面板 */
        }
      }

      return h(
        'div',
        null,
        h(
          'div',
          { className: 'dmb-filter' },
          PA_FILTERS.map(([id]) => {
            const count = all === null ? 0 : all.filter((entry) => PA_FILTERS.find(([key]) => key === id)[1](entry.outcome)).length
            return h(
              'button',
              {
                type: 'button',
                key: id,
                'aria-pressed': filter === id ? 'true' : 'false',
                onClick: () => setFilter(id),
              },
              `${id === 'all' ? T.paFilterAll : id === 'executed' ? T.paFilterExecuted : id === 'blocked' ? T.paFilterBlocked : T.paFilterSkipped} ${count}`,
            )
          }),
          h(
            'button',
            { type: 'button', style: { marginLeft: 'auto' }, disabled: all === null, onClick: exportJson },
            T.paExport,
          ),
        ),
        props.state === null ? h('div', { className: 'dmb-muted' }, T.paLoadError) : null,
        rows !== null && rows.length === 0 ? h('div', { className: 'dmb-pa-empty' }, T.paDecisionsEmpty) : null,
        rows !== null
          ? rows.map((entry, index) =>
              h(
                'div',
                { className: 'dmb-decision', key: `${entry.ruleId ?? 'rule'}-${entry.at ?? index}-${index}` },
                h(
                  'div',
                  { className: 'dmb-decision-top' },
                  h('span', { className: 'dmb-decision-time' }, shortTime(entry.at)),
                  h(
                    'span',
                    { className: `dmb-decision-kind${entry.outcome === 'blocked' ? ' blocked' : ''}` },
                    label(entry.outcome),
                  ),
                  entry.waitedMs !== undefined
                    ? h('span', { className: 'dmb-tag' }, `${Math.round(entry.waitedMs / 1000)}s`)
                    : null,
                ),
                h(
                  'div',
                  { className: 'dmb-decision-rule' },
                  [entry.ruleId, entry.reason, entry.phase ? `phase=${entry.phase}` : undefined]
                    .filter((part) => typeof part === 'string' && part !== '')
                    .join(' · ') || '—',
                ),
              ),
            )
          : null,
        h(PaNote, null, T.paDecisionsHelp),
      )
    }

    function SettingsPanel() {
      ensureStyle()
      const data = useOverview()
      const deviceStats = useDevices(data?.loopback === true)
      // 旧版 /overview（宿主进程未重启）不返回 devices.app/web；
      // 桌面端用 devices.json 兜底，手机端没有该接口就保持「—」，不再显示 undefined。
      const fallbackDevices = deviceStats.devices ?? []
      const fallbackOnline = new Set(deviceStats.online ?? [])
      const channelCounts = data?.devices?.app !== undefined
        ? { app: data.devices.app, web: data.devices.web }
        : data?.loopback === true
          ? {
              app: fallbackDevices.filter((entry) => fallbackOnline.has(entry.deviceId) && entry.kind === 'app').length,
              web: fallbackDevices.filter((entry) => fallbackOnline.has(entry.deviceId) && entry.kind !== 'app').length,
            }
          : { app: undefined, web: undefined }
      const countText = (value) => (value === undefined ? '—' : String(value))
      // C-2/C-9：edge 启动失败与隧道重建失败的不可行动结构状态，在基础组里给可行动出口。
      // 这两个字段来自 /overview 的 edge 段（getEdgeStatus）；成功启动为 null。
      const edgeStartError = data?.edge?.startError
      const tunnelRebuild = data?.edge?.tunnelRebuild
      const edgeWarnings = []
      if (edgeStartError && typeof edgeStartError === 'object') {
        const hint = ZH ? edgeStartError.hint?.zh : edgeStartError.hint?.en
        edgeWarnings.push(
          h(
            'div',
            { className: 'dmb-edge-warn', role: 'alert', key: 'edge' },
            typeof hint === 'string' && hint !== ''
              ? hint
              : ZH
                ? `edge 启动失败（${edgeStartError.error ?? 'unknown'}），请检查端口/防火墙后重启`
                : `edge failed to start (${edgeStartError.error ?? 'unknown'}); check the port/firewall and restart`,
          ),
        )
      }
      if (tunnelRebuild && typeof tunnelRebuild === 'object' && tunnelRebuild.ok === false) {
        edgeWarnings.push(
          h(
            'div',
            { className: 'dmb-edge-warn', role: 'alert', key: 'tunnel' },
            ZH
              ? `隧道重建失败（${tunnelRebuild.error ?? 'unknown'}）。请检查隧道配置后重试。`
              : `Tunnel rebuild failed (${tunnelRebuild.error ?? 'unknown'}). Check the tunnel settings and retry.`,
          ),
        )
      }

      const desktop = data?.loopback === true
      // Personal Agent 控制台与连接状态共用一次轮询：桌面端才拉，手机端跳过。
      const [agentState, reloadAgent] = usePersonalAgent(desktop)
      // 面板按「用户要完成的事」分组，而不是按实现模块：状态 → 连接 → 权限 → 网络 → 学习 → 通知。
      const group = (title, open, ...children) => h(
        'details',
        { className: 'dmb-group', open: open === true ? true : undefined },
        h('summary', { className: 'dmb-group-title' }, title),
        h('div', { className: 'dmb-group-body' }, ...children),
      )
      return h(
        'div',
        { className: 'dmb-settings' },
        h(StarBar, null),
        h(
          'details',
          { className: 'dmb-group', open: true },
          h(
            'summary',
            { className: 'dmb-group-title' },
            T.groupBasic,
            h(HelpTip, { text: `${T.addressFixed}\n\n${T.addressTemporary}` }),
          ),
          h(
            'div',
            { className: 'dmb-group-body' },
            h('div', { className: 'dmb-muted' }, T.address),
            h('div', { className: 'dmb-addr' }, data?.publicBase ?? '—'),
            edgeWarnings.length > 0 ? h('div', null, ...edgeWarnings) : null,
            data?.tunnel?.enabled === true
              ? h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'dmb-muted' },
                    `${T.tunnel} · ${
                      data.tunnel.running === true ? data.tunnel.url || T.tunnelStarting : T.tunnelDown
                    }`,
                  ),
                )
              : null,
            h(
              'div',
              { className: 'dmb-grid' },
              h(Cell, { label: T.paired, value: data === undefined ? '—' : `${data.devices?.total}/${data.maxDevices}` }),
              h(Cell, { label: T.online, value: data === undefined ? '—' : String(data.devices?.online) }),
              h(Cell, { label: T.pending, value: data === undefined ? '—' : String(data.pendingApprovals) }),
              h(Cell, { label: T.rules, value: data === undefined ? '—' : String(data.alwaysRules) }),
              h(Cell, { label: T.appOnline, value: countText(channelCounts.app) }),
              h(Cell, { label: T.webOnline, value: countText(channelCounts.web) }),
            ),
          ),
        ),
        desktop
          ? h(
              'div',
              null,
              group(T.groupConnect, true, h(BindingCard, null)),
              group(T.groupAccess, false, h(DeviceManager, null), h(RulesCard, null)),
              group(T.groupNetwork, false, h(TailscaleCard, null), h(CloudflareCard, null), h(SakuraCard, null), h(ChannelSwitchCard, null)),
              group(T.groupAgents, false, h(AgentRouteCard, null)),
              group(T.groupLearn, false, h(AppLearningCard, null)),
              // A-7：兑现 StarBar「不再显示后可在插件功能恢复」的承诺；C2：网关日志入口（loopback-only）。
              group(T.groupFeature, false, h(StarBarRestore, null), h(LogsCard, null)),
              group(T.paRulesTitle, false, h(PaBoundary, null, h(PersonalRulesCard, { state: agentState, reload: reloadAgent }))),
              group(T.paSkillsTitle, false, h(PaBoundary, null, h(PersonalSkillsCard, null))),
              group(T.paWhitelistTitle, false, h(PaBoundary, null, h(PersonalWhitelistCard, { state: agentState }))),
              group(T.paDecisionsTitle, false, h(PaBoundary, null, h(PersonalDecisionsCard, { state: agentState }))),
            )
          : h(
              'div',
              null,
              h('div', { className: 'dmb-muted' }, T.desktopOnly),
              h('div', { className: 'dmb-muted' }, T.deviceDesktopOnly),
              h(UnbindSelf, null),
              // A-7：手机面同样提供 StarBar 恢复入口（StarBar 在两端都可能出现并隐藏）。
              group(T.groupFeature, false, h(StarBarRestore, null)),
            ),
      )
    }

    /**
     * 窄屏设置抽屉的两级导航。
     *
     * 宿主设置抽屉是「左导航 + 右内容」双栏固定布局；360dp 手机上导航吃掉约 60%
     * 宽度，内容只剩 ~124px（实测），所有文字挤成一列互相重叠 —— 这是「设置页卡死」
     * 的真正观感来源，而且它影响宿主自己的分区（账号与余额等），不只是本插件。
     *
     * 这里在窄屏下把它改成两级导航：
     *   列表态：只显示导航，导航占满抽屉；
     *   详情态：抽屉铺满视口、内容占满宽度、导航隐藏，左上角出现返回箭头。
     * 定位全部用 CSS-module 语义后缀（_options/_panel/_nav/_content）匹配，
     * 宿主换 hash 前缀不影响；换语义名则规则自动失效，不会误伤其他面板。
     */
    function installSettingsNav() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      if (typeof document.body === 'undefined') return
      // 真机实测：华为浏览器开「桌面版网站」时 UA 为桌面、viewport meta 被忽略，
      // 布局宽度固定 980 再缩放，media query 判不出来。改用 screen.width 判设备宽度。
      const isNarrow = () => {
        // A-4：横屏时 screen.width 是长边，窄屏会漏判；统一取短边判定。
        const screenShort = typeof window.screen === 'object'
          ? Math.min(Number(window.screen.width) || 0, Number(window.screen.height) || 0)
          : 0
        return screenShort > 0 && screenShort <= 600 ? true : window.innerWidth <= 520
      }
      let root
      let back
      let frame = 0

      const tokensOf = (el) => {
        const cls = el === null || el === undefined ? undefined : el.className
        return typeof cls === 'string' && cls.trim() !== '' ? cls.trim().split(/\s+/) : []
      }
      const hasSuffix = (el, suffix) =>
        tokensOf(el).some((token) => token.length > suffix.length && token.slice(-suffix.length) === suffix)
      const climb = (el, suffix, depth) => {
        let node = el
        for (let index = 0; index < depth && node !== null && node !== undefined; index += 1) {
          if (hasSuffix(node, suffix)) return node
          node = node.parentElement
        }
        return undefined
      }
      const childWith = (parent, suffix) => {
        if (parent === null || parent === undefined) return undefined
        return [...parent.children].find((child) => hasSuffix(child, suffix))
      }

      function placeBack() {
        if (root === undefined || back === undefined) return
        const content = root.querySelector('[data-dmb-content]')
        const rect = (content ?? root).getBoundingClientRect()
        back.style.top = `${Math.max(8, Math.round(rect.top + 8))}px`
        back.style.left = `${Math.max(8, Math.round(rect.left + 8))}px`
        back.style.display = root.getAttribute('data-dmb-mode') === 'detail' ? 'flex' : 'none'
      }

      function setMode(mode) {
        if (root === undefined) return
        root.setAttribute('data-dmb-mode', mode)
        placeBack()
      }

      function cleanup() {
        if (root !== undefined) {
          const nav = childWith(root, '_nav')
          const content = childWith(root, '_content')
          root.removeAttribute('data-dmb-settings')
          root.removeAttribute('data-dmb-narrow')
          root.removeAttribute('data-dmb-mode')
          if (nav !== undefined) nav.removeAttribute('data-dmb-nav')
          if (content !== undefined) content.removeAttribute('data-dmb-content')
        }
        root = undefined
        if (back !== undefined) back.style.display = 'none'
      }

      function bind() {
        if (!isNarrow()) {
          cleanup()
          return
        }
        const options = [...document.querySelectorAll('[class*="_options"]')].find((el) => hasSuffix(el, '_options'))
        if (options === undefined) {
          cleanup()
          return
        }
        const panel = climb(options, '_panel', 6)
        if (panel === undefined) {
          cleanup()
          return
        }
        const nav = childWith(panel, '_nav')
        // 宿主两代设置抽屉结构，content 的取法不同（DMB-019）：
        // ① 旧版：panel 直接子元素含语义后缀 _content（nav + content 双栏）。
        // ② 新版：panel 子元素为 navTitle/nav/header/options —— _content 没了，
        //    内容区就是 _options 本身；且 navList 改为横向 grid 一排 navCell，
        //    360px 下整排溢出视口（「Mobile Agent」被排到 x≈600，点不到）。
        //    新版把 content 绑到 _options，CSS 侧再对 navList 做纵向化。
        const legacyContent = childWith(panel, '_content')
        const content = legacyContent !== undefined ? legacyContent : options
        if (nav === undefined || content === undefined) {
          cleanup()
          return
        }
        if (root === panel) {
          placeBack()
          return
        }
        cleanup()
        root = panel
        root.setAttribute('data-dmb-settings', '')
        root.setAttribute('data-dmb-narrow', '1')
        root.setAttribute('data-dmb-mode', 'list')
        nav.setAttribute('data-dmb-nav', '')
        content.setAttribute('data-dmb-content', '')
        // 设置抽屉打开时自动收起侧栏浮层：不做 z-index 硬压，直接关掉侧栏，
        // 让抽屉右侧只剩主会话窗口、不残留全屏 scrim。抽屉关闭时不重新展开。
        if (document.documentElement.getAttribute('data-dmb-sidebar-open') === '1') {
          const sidebarRoot = document.querySelector('[data-dmb-overlay]')
          const toggle =
            (sidebarRoot && sidebarRoot.querySelector('[class*="_iconButton"][class*="_toggle"]')) ||
            (sidebarRoot && sidebarRoot.querySelector('button[aria-label*="收起"]'))
          if (toggle) toggle.click()
        }
        if (back === undefined) {
          back = document.createElement('button')
          back.type = 'button'
          back.className = 'dmb-nav-back'
          back.setAttribute('aria-label', T.back)
          back.textContent = '\u2039'
          back.addEventListener(
            'click',
            (event) => {
              event.preventDefault()
              event.stopPropagation()
              setMode('list')
            },
            true,
          )
          document.body.appendChild(back)
        }
        placeBack()
      }

      function schedule() {
        if (frame !== 0) return
        frame = window.requestAnimationFrame(() => {
          frame = 0
          bind()
        })
      }

      // 点导航项 → 进详情态。用捕获阶段，保证在宿主自己的选中逻辑之前/之后都能生效。
      document.addEventListener(
        'click',
        (event) => {
          if (root === undefined) return
          const target = event.target
          if (target === null || target === undefined || typeof target.closest !== 'function') return
          if (target.closest('.dmb-nav-back') !== null) return
          const nav = root.querySelector('[data-dmb-nav]')
          if (nav !== null && nav.contains(target)) setMode('detail')
        },
        true,
      )
      window.addEventListener('resize', schedule, { passive: true })
      window.addEventListener('orientationchange', schedule, { passive: true })
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true })
      bind()
    }

    /**
     * 窄屏提问卡片全屏化。
     *
     * 宿主把 ask_user_question 卡片塞在 composer 座位里，窄屏上只有半屏高，
     * 标题/选项还被 scroll-timeline 裁剪动画压行。CSS 侧已把提问卡片
     * （旧结构 [data-question-key]，现网结构 [class*="wnLwla_frame"]）
     * 改成全屏页；这里补一个「‹ 返回」按钮，并监听 React 重渲染把按钮补回来。
     * 返回复用宿主 header 里最后一个关闭/取消按钮，不改变原有提交/取消语义。
     */
    function installQuestionFullscreen() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      if (typeof document.body === 'undefined') return
      const isNarrow = () => {
        const screenWidth = typeof window.screen === 'object' ? Number(window.screen.width) || 0 : 0
        return screenWidth > 0 && screenWidth <= 600 ? true : window.innerWidth <= 520
      }
      let frame = 0
      const childByTag = (parent, tag) => {
        if (parent === null || parent === undefined) return undefined
        return [...parent.children].find((child) => child.tagName === tag)
      }
      const byClass = (root, fragment) => {
        if (root === null || root === undefined) return null
        return root.querySelector('[class*="' + fragment + '"]')
      }
      // 旧宿主：[data-question-key] > section > header/[data-question-scroll]/footer
      // 现网宿主：[class*="wnLwla_frame"] > [class*="wnLwla_card"] > header/body/footer
      // 同时兼容两套，返回 { root, card, header, scroll }；任何一套缺失即回退另一套。
      const questionDom = () => {
        const wrap = (root, card) => {
          const header = childByTag(card, 'HEADER')
          const scroll = byClass(card, '_question-scroll') ??
            [...card.children].find((child) => child.tagName !== 'HEADER' && child.tagName !== 'FOOTER')
          return { root, card, header, scroll }
        }
        // DMB-025：只有「真的装着 section」的根才算卡片。dsh-claude-style 的
        // 重绘提问卡片会把 section 搬进 .dsh-claude-question-flow-item，原 frame
        // 变成空壳但仍带 data-question-key；旧写法拿第一个 [data-question-key]
        // 当 root，就会对着空壳写状态、CSS 再把它铺成一整屏白底。
        const frames = document.querySelectorAll('[data-question-key]')
        for (let n = 0; n < frames.length; n++) {
          const card = childByTag(frames[n], 'SECTION')
          if (card !== undefined) return wrap(frames[n], card)
        }
        const flowItem = document.querySelector('.dsh-claude-question-flow-item')
        if (flowItem !== null) {
          const card = childByTag(flowItem, 'SECTION')
          if (card !== undefined) return wrap(flowItem, card)
        }
        const modernRoot = document.querySelector('[class*="wnLwla_frame"]')
        if (modernRoot !== null) {
          const card = byClass(modernRoot, 'wnLwla_card')
          if (card !== null) {
            // querySelector 按文档序返回，父 .wnLwla_header 先于其中的 .wnLwla_headerActions。
          const header = byClass(card, 'wnLwla_header')
          const scroll = byClass(card, 'wnLwla_body')
            return { root: modernRoot, card, header, scroll }
          }
        }
        return null
      }
      const closeButtonOf = (dom) => {
        if (dom === null) return undefined
        const { header } = dom
        // 现网：header 内 [class*="wnLwla_headerActions"] 里的按钮；旧宿主：header 的最后一个含 button 的 div。
        const actions = (header && byClass(header, 'wnLwla_headerActions')) ||
          (header && [...header.children].reverse().find((child) =>
            child.tagName === 'DIV' && child.querySelector('button') !== null))
        if (actions === undefined || actions === null) return undefined
        const buttons = [...actions.querySelectorAll('button')].reverse()
        const labelled = buttons.find((button) => {
          const label = button.getAttribute('aria-label') ?? ''
          return /关闭|取消|close|cancel/i.test(label)
        })
        return labelled ?? buttons[0]
      }
      // 卡片从「对话区上沿」开始铺，而不是从视口 0 开始：宿主顶部还有 tab 条 +
      // 会话头（合计约 51px），卡片若盖住它们，标题会被 tab 条压住。
      function writeTopInset() {
        const scroller = document.querySelector('[class*="_scrollBody"]')
        const top = scroller === null ? 0 : Math.max(0, Math.round(scroller.getBoundingClientRect().top))
        document.documentElement.style.setProperty('--dmb-q-top', `${top}px`)
      }
      function cleanup() {
        document.documentElement.removeAttribute('data-dmb-question')
        document.documentElement.style.removeProperty('--dmb-q-top')
        document.querySelectorAll('[data-question-key],[class*="wnLwla_frame"],.dsh-claude-question-flow-item').forEach((node) => {
          node.removeAttribute('data-dmb-question-minimized')
        })
        document.querySelectorAll('.dmb-question-back').forEach((button) => button.remove())
      }
      function sync() {
        if (!isNarrow()) {
          cleanup()
          return
        }
        const dom = questionDom()
        if (dom === null) {
          cleanup()
          return
        }
        const { root, card, header } = dom
        if (header === undefined || header === null) return
        document.documentElement.setAttribute('data-dmb-question', '1')
        writeTopInset()
        root.setAttribute(
          'data-dmb-question-minimized',
          typeof card.className === 'string' && card.className.indexOf('cardMinimized') !== -1 ? '1' : '0',
        )
        if (header.querySelector('.dmb-question-back') !== null) return
        const back = document.createElement('button')
        back.type = 'button'
        back.className = 'dmb-question-back'
        back.setAttribute('aria-label', T.qcardBack)
        back.title = T.qcardBack
        back.textContent = '\u2039'
        back.addEventListener(
          'click',
          (event) => {
            event.preventDefault()
            event.stopPropagation()
            const current = questionDom()
            const close = closeButtonOf(current)
            if (close !== undefined) close.click()
          },
          true,
        )
        header.insertBefore(back, header.firstChild)
      }
      function schedule() {
        if (frame !== 0) return
        frame = window.requestAnimationFrame(() => {
          frame = 0
          sync()
        })
      }
      window.addEventListener('resize', schedule, { passive: true })
      window.addEventListener('orientationchange', schedule, { passive: true })
      // childList 覆盖卡片出现/React 重渲染；class 覆盖宿主自带的收起/展开；
      // data-dmb-narrow 覆盖横竖屏切换。
      new MutationObserver(schedule).observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-dmb-narrow', 'class'],
      })
      sync()
    }

    /**
     * 图标按钮保圆。
     *
     * 注入的 `button{min-height:40px}` 本意是保证触控高度，但它会命中宿主的
     * 图标按钮（原生 36x36 / 28x28），把高度撑到 40 → 变成椭圆或被拉长。
     * 这里运行期给「小尺寸 + 含 svg + 无可见文字」的按钮打标记，CSS 只对它们
     * 取消 min-height 并强制 aspect-ratio:1；带文字的设置行选择器即使带下拉 svg
     * 也保留正常宽度，避免已选文字被压成竖排。
     */
    function installIconButtonFix() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      // 同 installSettingsNav：桌面版网站模式下列局宽 980，media query 不可靠。
      const isNarrow = () => {
        // A-4：横屏时 screen.width 是长边，窄屏会漏判；统一取短边判定。
        const screenShort = typeof window.screen === 'object'
          ? Math.min(Number(window.screen.width) || 0, Number(window.screen.height) || 0)
          : 0
        return screenShort > 0 && screenShort <= 600 ? true : window.innerWidth <= 900
      }
      let frame = 0
      // 分裂按钮组的半边（如插件页「添加插件」的下拉触发钮）：宿主给一侧
      // 圆角置 0（如 12px 0 0 12px / 0 12px 12px 0），与另一半拼成一个整体，
      // 高度必须跟主按钮走（40px）。这类按钮即使小而含 svg 也不能强制
      // aspect-ratio:1 —— 否则缩成 32×32 小黑块，与主按钮高度错位。
      const isSplitSegment = (button) => {
        const corners = getComputedStyle(button).borderRadius.split(/\s+/).filter((token) => token !== '')
        // 四角既有直角又有圆角 → 这是分裂按钮组的半边（与另一半拼成完整圆角）
        const hasSquare = corners.some((token) => parseFloat(token) === 0)
        const hasRound = corners.some((token) => parseFloat(token) > 0)
        return hasSquare && hasRound
      }
      // 设置行右侧选择器带下拉 svg，布局稳定前宿主 40px 按钮基线会让它显得很窄；
      // 若把它当纯图标压成正方形，已选文字会逐字竖排。innerText 只看实际渲染文本，
      // 不会把 svg <title> 或隐藏的无障碍文案误判成可见文字。
      const hasVisibleText = (button) => {
        if (typeof button.innerText === 'string') return button.innerText.trim() !== ''
        return (button.textContent || '').trim() !== ''
      }
      const mark = () => {
        // 双向再评估：已打标的按钮宽度变化（如收起 rail 36px 的按钮被展开的
        // 侧栏撑到 252px）后必须撤销标记，否则 aspect-ratio:1 把文字按钮
        // 撑成正方形巨块、把会话列表挤出视口。
        for (const button of document.querySelectorAll('button[data-dmb-icon]')) {
          const rect = button.getBoundingClientRect()
          if (rect.width > 48 || isSplitSegment(button) || hasVisibleText(button)) {
            button.removeAttribute('data-dmb-icon')
            button.removeAttribute('data-dmb-tiny')
          } else if (rect.width >= 24 && button.hasAttribute('data-dmb-tiny')) {
            button.removeAttribute('data-dmb-tiny')
          }
        }
        if (!isNarrow()) return
        const candidates = document.querySelectorAll('button:not([data-dmb-icon])')
        for (const button of candidates) {
          const rect = button.getBoundingClientRect()
          // 图标按钮：小尺寸 + 含 svg；超窄按钮（如 toast 关闭）即使没 svg 也要保方。
          const iconLike = button.querySelector('svg') !== null && rect.width <= 48
          const tiny = rect.width > 0 && rect.width < 24
          if ((!iconLike && !tiny) || isSplitSegment(button) || hasVisibleText(button)) continue
          button.setAttribute('data-dmb-icon', '')
          if (tiny) button.setAttribute('data-dmb-tiny', '')
        }
      }
      const schedule = () => {
        if (frame !== 0) return
        frame = window.requestAnimationFrame(() => {
          frame = 0
          mark()
        })
      }
      // 侧栏展开/收起是 CSS 过渡，MutationObserver 只能看到 DOM 变更，
      // 点击后再补两次延迟复查，确保最终宽度对应的标记被写入/撤销。
      const scheduleSettled = () => {
        schedule()
        window.setTimeout(mark, 120)
        window.setTimeout(mark, 520)
      }
      document.addEventListener('click', scheduleSettled, true)
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true })
      schedule()
    }

    /**
     * 移动网络 / 隧道抖动兜底。
     *
     * 真机实测：cloudflared quick tunnel 重启后地址会变，已经打开的手机页面还在用旧域名，
     * 所有 API 调用都被 Cloudflare 边缘回 530（gateway/internal，回源不可达），表现为
     * 「消息发不出去」。这里做两件事：
     *   1. 对 /api/ 的 502/503/504/529/530 做有限重试（body 可重放的请求才重试）；
     *   2. 重试耗尽后保持静默：按用户要求移除隧道断开提示条，不再弹任何 banner。
     */
    function installTransportResilience() {
      if (typeof window === 'undefined' || typeof window.fetch !== 'function') return
      if (window.__dmbTransportPatched === true) return
      const original = window.fetch.bind(window)
      window.__dmbTransportPatched = true
      const RETRY_STATUS = [502, 503, 504, 529, 530]
      const MAX_RETRY = 2

      const replayable = (init) => {
        if (init === undefined || init === null) return true
        const body = init.body
        if (body === undefined || body === null) return true
        return typeof body === 'string' || body instanceof ArrayBuffer || (typeof Blob !== 'undefined' && body instanceof Blob)
      }

      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input !== null && input !== undefined ? String(input.url ?? '') : ''
        const method = String((init !== undefined && init !== null && init.method) || (input !== null && input !== undefined && input.method) || 'GET').toUpperCase()
        const watched = url.indexOf('/api/') !== -1 || url.indexOf(BASE) !== -1
        if (!watched || (method !== 'GET' && !replayable(init))) return original(input, init)
        let attempt = 0
        for (;;) {
          try {
            const response = await original(input, init)
            if (RETRY_STATUS.indexOf(response.status) === -1) return response
            if (attempt >= MAX_RETRY) return response
          } catch (error) {
            if (attempt >= MAX_RETRY) throw error
          }
          attempt += 1
          await new Promise((resolve) => setTimeout(resolve, 350 * attempt))
        }
      }
    }

    /**
     * 窄屏标记。
     *
     * 真机实测：华为浏览器开「桌面版网站」时 UA 是桌面、viewport meta 被忽略，
     * 布局宽度固定 980 再缩放，media query 判不出来；改用 screen.width 判设备宽度。
     * 结果写到 <html data-dmb-narrow="1">，CSS 用它切换窄屏布局补丁
     * （设置抽屉两级导航、侧栏浮层、图标按钮保圆）。
     */
    function installNarrowFlag() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      const isNarrow = () => {
        const screenWidth = typeof window.screen === 'object' ? Number(window.screen.width) || 0 : 0
        return screenWidth > 0 && screenWidth <= 600 ? true : window.innerWidth <= 520
      }
      let frame = 0
      const apply = () => {
        const html = document.documentElement
        if (html === null) return
        if (isNarrow()) html.setAttribute('data-dmb-narrow', '1')
        else html.removeAttribute('data-dmb-narrow')
        // 侧栏是否展开：宿主用 grid 的第一列给侧栏留宽，展开时手机上会挤掉主内容。
        const sidebar = document.querySelector('[class*="_root"][class*="_quietBars"]')
        const expanded = sidebar !== null && sidebar.getBoundingClientRect().width > 150
        if (expanded) html.setAttribute('data-dmb-sidebar', 'expanded')
        else html.removeAttribute('data-dmb-sidebar')
      }
      const schedule = () => {
        if (frame !== 0) return
        frame = window.requestAnimationFrame(() => {
          frame = 0
          apply()
        })
      }
      // 侧栏展开/收起有动画，MutationObserver 可能只捕捉到中间态；
      // 点击后再补两次延迟测量，确保最终状态被正确写入。
      const scheduleSettled = () => {
        schedule()
        window.setTimeout(apply, 120)
        window.setTimeout(apply, 520)
      }
      document.addEventListener('click', scheduleSettled, true)
      window.addEventListener('resize', schedule, { passive: true })
      window.addEventListener('orientationchange', schedule, { passive: true })
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true })
      apply()
    }

    /**
     * 座位高度探针（报障 3）。
     *
     * 宿主的 composerSeat 是 sticky 且挂在 _scrollBody 内部，对话滚动容器因此
     * 一直延伸到视口底部，把 composer 的高度也算进滚动区，滑块行程就按「对话 +
     * composer」算。手机是覆盖式滚动条，改 track margin 无效，所以 CSS 侧改成
     * 结构性方案：座位 fixed 到视口底部，滚动容器高度减掉座位高度。
     * 内缩量必须等于座位实时高度，否则草稿变高 / 输入法弹出时又会对不上。
     * 这里用 ResizeObserver 量 [class*="_composerSeat"]，把高度写进
     * html 上的 --dmb-seat-h；CSS 侧由 DMB-023 的规则消费（见 STYLE 里的注释）。
     * 座位节点会被宿主整体换掉，所以同时用 MutationObserver 重新挂观察器。
     */
    function installSeatHeightProbe() {
      if (typeof document === 'undefined') return
      if (typeof ResizeObserver === 'undefined') return
      const root = document.documentElement
      if (root === null) return
      let seat
      let observer
      let last = -1
      const write = () => {
        if (seat === undefined || seat === null || seat.isConnected !== true) {
          if (last !== 0) {
            last = 0
            root.style.removeProperty('--dmb-seat-h')
          }
          return
        }
        const height = Math.round(seat.getBoundingClientRect().height)
        // 对话流式输出时 DOM 每秒变动很多次，这里必须只在真正变化时才写，
        // 否则每次写入都会让浏览器重算整条滚动容器的布局。
        if (height === last) return
        last = height
        if (height > 0) root.style.setProperty('--dmb-seat-h', `${height}px`)
        else root.style.removeProperty('--dmb-seat-h')
      }
      const attach = () => {
        // 座位还在就不必重新查 DOM：MutationObserver 订阅的是整棵子树，
        // 流式输出期间每秒会触发很多次，这里必须廉价地提前返回。
        if (seat !== undefined && seat !== null && seat.isConnected === true) return
        const next = document.querySelector('[class*="_composerSeat"], [data-dsh-claude-part="composer-seat"]')
        if (next === seat) return
        if (observer !== undefined) observer.disconnect()
        seat = next
        if (seat !== null && seat !== undefined) {
          observer = new ResizeObserver(write)
          observer.observe(seat)
        }
        last = -1
        write()
      }
      attach()
      window.addEventListener('resize', write, { passive: true })
      window.addEventListener('orientationchange', write, { passive: true })
      if (window.visualViewport) window.visualViewport.addEventListener('resize', write, { passive: true })
      if (typeof MutationObserver !== 'undefined') {
        new MutationObserver(attach).observe(root, { childList: true, subtree: true })
      }
    }

    /**
     * 侧栏展开态信号。
     *
     * 宿主新版在展开态把侧栏根上的 _quietBars/_collapsed 类都摘掉，只剩 _root，
     * installNarrowFlag 的「_quietBars 根宽度 > 150」判定因此永远看不到展开态。
     * 这里独立维护同一份信号：html[data-dmb-sidebar-open] 供 CSS 使用，
     * 展开根上的 data-dmb-overlay 让浮层/scrim 规则精确命中展开根。
     * 不改 installNarrowFlag 的判定逻辑，两边互不干扰。
     */
    function installSidebarState() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      let frame = 0
      let scrim
      // 触发宿主自己的折叠按钮（收起侧边栏），让收起走宿主状态机。
      const collapseSidebar = () => {
        const logo = document.querySelector('[class*="_logoRow"]')
        const local = logo === null || logo === undefined ? null : logo.querySelector('button[class*="_toggle"]')
        const toggle =
          local !== null
            ? local
            : [...document.querySelectorAll('button[aria-label]')].find((button) => {
                const label = button.getAttribute('aria-label') ?? ''
                return /收起侧边栏|收起侧栏|collapse sidebar/i.test(label) === true && /右侧/.test(label) === false
              })
        if (toggle !== null && toggle !== undefined) toggle.click()
      }
      // 灰色区域点击层：懒建、复用一个；点它只收起侧栏，不把点击穿透给被遮住的内容。
      const ensureScrim = () => {
        if (scrim !== undefined && scrim.isConnected === true) return scrim
        scrim = document.createElement('div')
        scrim.className = 'dmb-scrim'
        scrim.setAttribute('aria-hidden', 'true')
        scrim.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          collapseSidebar()
        })
        document.body.appendChild(scrim)
        return scrim
      }
      const apply = () => {
        const html = document.documentElement
        if (html === null) return
        const column = document.querySelector('[class*="_sidebarCol"]')
        const roots = column === null ? [] : [...column.querySelectorAll('[class*="_root"]')]
        // 侧栏面板内部还有嵌套的 _root，取不被其他 _root 包含的最外层那个。
        const outer = roots.find((node) => !roots.some((other) => other !== node && other.contains(node)))
        // 宿主两代侧栏布局，展开判定必须分开：
        // ① 旧 grid 布局：收起态 _root 宽 56px，展开态 >150px → 用宽度判定。
        // ② 新 drawer 布局（_frame[data-sidebar-drawer]）：收起态 _root 仍占 280px，
        //    只是 sidebarCol translate(-100%) 移出视口 —— 宽度判定恒为「展开」，
        //    曾导致窄屏下 scrim 常驻、点任意位置都在开/关侧栏。
        //    这里改看 _frame 的 data-sidebar-collapsed 属性（无该属性 = 展开），
        //    并兜底要求侧栏根确实在视口内（x ≥ -10）。
        const frame = document.querySelector('[class*="_frame"]')
        const drawer = frame !== null && frame.hasAttribute('data-sidebar-drawer')
        const width = outer === undefined ? 0 : outer.getBoundingClientRect().width
        const onScreen = outer !== undefined && outer.getBoundingClientRect().x >= -10
        const expanded = drawer
          ? frame.hasAttribute('data-sidebar-collapsed') !== true && onScreen
          : width > 150
        if (expanded && outer !== undefined) {
          outer.setAttribute('data-dmb-overlay', '')
          html.setAttribute('data-dmb-sidebar-open', '1')
        } else {
          document.querySelectorAll('[data-dmb-overlay]').forEach((node) => node.removeAttribute('data-dmb-overlay'))
          html.removeAttribute('data-dmb-sidebar-open')
        }
        // 只有「窄屏 + 展开」才显示可点击的灰色遮罩层。
        const narrow = html.getAttribute('data-dmb-narrow') === '1'
        const mask = ensureScrim()
        if (mask !== undefined) mask.style.display = expanded && narrow ? 'block' : 'none'
      }
      const schedule = () => {
        if (frame !== 0) return
        frame = window.requestAnimationFrame(() => {
          frame = 0
          apply()
        })
      }
      // 展开/收起是 CSS 过渡，点击后补两次延迟复查，覆盖 MutationObserver
      // 只看到中间态的情况（同 installNarrowFlag 的做法）。
      const scheduleSettled = () => {
        schedule()
        window.setTimeout(apply, 120)
        window.setTimeout(apply, 520)
      }
      document.addEventListener('click', scheduleSettled, true)
      window.addEventListener('resize', schedule, { passive: true })
      window.addEventListener('orientationchange', schedule, { passive: true })
      // drawer 模式下宿主切换 data-sidebar-collapsed 是属性变化，childList observer
      // 看不到，必须显式监听（否则 scrim 的显隐会慢一拍）。
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true })
      if (typeof MutationObserver !== 'undefined') {
        const frameEl = document.querySelector('[class*="_frame"]')
        if (frameEl !== null) {
          new MutationObserver(schedule).observe(frameEl, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] })
        }
      }
      apply()
    }

    /**
     * 窄屏点会话后自动收起左侧功能栏。
     *
     * 窄屏（data-dmb-narrow=1）下侧栏展开时是覆盖层；点某个会话进入对话后宿主
     * 不会收起侧栏，280px 的列表一直盖着主会话窗口，用户必须再点一次才能看到
     * 会话全景。这里在文档捕获阶段识别「点在会话行上」，短延迟后触发宿主自己的
     * 折叠按钮 —— 收起交给宿主状态机，而不是用样式硬顶，行为与手动点击一致。
     * 仅窄屏生效：桌面宽屏侧栏是常驻列，收起反而碍事。
     */
    function installAutoCollapseOnSessionPick() {
      if (typeof document === 'undefined') return
      let timer
      const toggleOf = () => {
        const logo = document.querySelector('[class*="_logoRow"]')
        const local = logo === null || logo === undefined ? null : logo.querySelector('button[class*="_toggle"]')
        if (local !== null) return local
        // 宿主改类名时的兜底：按 aria-label 找左侧栏开关（避开「右侧边栏」）。
        return [...document.querySelectorAll('button[aria-label]')].find((button) => {
          const label = button.getAttribute('aria-label') ?? ''
          return /收起侧边栏|收起侧栏|collapse sidebar/i.test(label) === true && /右侧/.test(label) === false
        })
      }
      document.addEventListener(
        'click',
        (event) => {
          if (timer !== undefined) return
          const html = document.documentElement
          if (html.getAttribute('data-dmb-narrow') !== '1') return
          // DMB-018：宿主 drawer 模式（_frame[data-sidebar-drawer]）下，点会话行后
          // 宿主自己就会收起抽屉（实测 collapsed 置位）。这里若再补一次 toggle.click()
          // 会把刚收起的抽屉重新打开 —— 表现为「点会话后侧栏不消失」。drawer 模式直接交给宿主。
          const frame = document.querySelector('[class*="_frame"]')
          if (frame !== null && frame.hasAttribute('data-sidebar-drawer')) return
          const target = event.target instanceof Element ? event.target : null
          if (target === null || typeof target.closest !== 'function') return
          const row = target.closest('[class*="_sessionRow"]')
          if (row === null) return
          // 侧栏尚未展开（或刚收起）就不必动作；sessionRow 只在展开态存在，可作兜底信号。
          const expanded =
            html.getAttribute('data-dmb-sidebar-open') === '1' ||
            document.querySelector('[class*="_sidebarCol"] [class*="_sessionRow"]') !== null
          if (expanded !== true) return
          // 点在行内次级控件（「会话操作」/重命名等）上时不抢收起，把点击还给控件；
          // 点在行主体（标题/时间）上才收起。注意每行常驻一个图标按钮，不能按
          // 「行里有没有 button」判断，必须看点击落点。
          const control = target.closest('button, a, input, [role="menuitem"], [role="checkbox"]')
          if (control !== null && row.contains(control)) return
          // 略等宿主完成会话切换再收起，避免动画期间布局抖动。
          timer = window.setTimeout(() => {
            timer = undefined
            const toggle = toggleOf()
            if (toggle !== undefined) toggle.click()
          }, 160)
        },
        true,
      )
    }

    /**
     * DMB-015③：composer 软键盘回车键显示「发送」而非「换行」。
     * 宿主 composer 是运行时渲染的 contenteditable，无法从注入层改模板，
     * 这里用 MutationObserver 在它出现时补 enterkeyhint/autocapitalize 属性。
     */
    function installComposerEnterKeyHint() {
      if (typeof document === 'undefined') return
      const COMPOSER = '[data-composer-input="true"]'
      const update = () => {
        const el = document.querySelector(COMPOSER)
        // 每次 DOM 变动都幂等检查：React 重建 composer 后属性会丢失，这里能自动补回。
        if (el === null || el.getAttribute('enterkeyhint') === 'send') return
        el.setAttribute('enterkeyhint', 'send')
        el.setAttribute('autocapitalize', 'sentences')
      }
      new MutationObserver(update).observe(document.documentElement, { childList: true, subtree: true })
      update()
    }

    /**
     * 输入框工具行的「手机模式」开关。
     *
     * 注册到 `conversation.input.left` slot —— 与 Windows-MCP「AI 控制电脑」是同一栏、
     * 同一套宿主 slot 机制，不再用 DOM MutationObserver 往 composer 容器硬塞按钮
     * （那样会落在输入框内左下角，而不是插件工具行）。
     *
     * 点击切换一个「本次操作在手机上执行」的模式状态并弹提醒；模式写入后端
     * /phone-control/mode。后端会同时：① 更新 systemPrompt 的硬约束；
     * ② 通过 per-agent restrict + dispatch guard 实时隐藏电脑工具、恢复手机工具。
     * 手机模式开启时，后端审批桥对非 C3 动作自动放行；C3 高危动作永久禁止。
     */
    const showPhoneModeToast = (message) => {
      try {
        const old = document.querySelector('.dmb-phone-toast')
        if (old !== null) old.remove()
        const el = document.createElement('div')
        el.className = 'dmb-phone-toast'
        el.setAttribute('role', 'status')
        el.textContent = message
        document.body.appendChild(el)
        setTimeout(() => { if (el.parentNode !== null) el.remove() }, 2600)
      } catch { /* toast 是提醒增强，失败不影响模式切换 */ }
    }

    /** 黑白线性手机图标，与 Windows-MCP 的 screenIcon() 同一套 16×16 描边风格。 */
    function phoneIcon() {
      return h(
        'svg',
        {
          className: 'dmb-phone-icon',
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('rect', { x: '4', y: '1.5', width: '8', height: '13', rx: '1.4' }),
        h('path', { d: 'M6.8 3.2h2.4' }),
        h('path', { d: 'M7.3 12.6h1.4' }),
      )
    }

    function PhoneModeToggle(props) {
      ensureStyle()
      // 会话级开关：`conversation.input.left` 是 session 作用域的 slot，宿主的
      // scoped-slots 在解析 inject 时把会话 id 作为第一个实参传入
      // （dsh-client-ui-renderer/src/client/scoped-slots.tsx:182 `args.push(binding.key)`），
      // 所以这里的 sessionId 由宿主给定，不是我们自己猜的。
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const [enabled, setEnabled] = react.useState(false)
      // A-5：切换请求进行中的 busy 位 —— 请求期间按钮不可再点，快速连点只发一次。
      const [busy, setBusy] = react.useState(false)

      // 同一会话可以同时开在桌面页和手机上：两端各持一份 React state，
      // 谁拨动开关都要让另一端看见。三条通道一起用——
      // ① SSE `phone-mode` 广播：对端拨动后立刻同步；
      // ② 挂载/切会话时拉一次：拿到当前真值；
      // ③ 定时兜底轮询：SSE 断开或服务端未重载时仍能收敛。
      const readMode = react.useCallback((live) => {
        if (sessionId === '') return
        try {
          void fetch(BASE + '/phone-control/mode?sessionId=' + encodeURIComponent(sessionId), { credentials: 'same-origin' })
            .then((response) => (response.ok ? response.json() : null))
            .then((data) => {
              if (live() && data !== null && typeof data === 'object' && typeof data.enabled === 'boolean') {
                setEnabled(data.enabled)
              }
            })
            .catch(() => {})
        } catch { /* 后端未重载则保持默认关闭 */ }
      }, [sessionId])

      react.useEffect(() => {
        let live = true
        const isLive = () => live
        setEnabled(false) // 切会话先归零，避免把上一个会话的开启状态闪给这个会话
        if (sessionId === '') return () => { live = false }
        readMode(isLive)
        let source
        let retry
        // A-2：与审批流同款指数退避 3s→6s→12s→24s（上限 30s），onopen 重置。
        let retryDelay = 3000
        let opened = false
        const connect = () => {
          if (!live || typeof EventSource === 'undefined') return
          try {
            source = new EventSource(BASE + '/events', { withCredentials: true })
          } catch {
            retry = setTimeout(connect, retryDelay)
            retryDelay = Math.min(retryDelay * 2, 30000)
            return
          }
          source.onopen = () => {
            opened = true
            retryDelay = 3000
            connbar.onOpen('phone-mode')
          }
          source.onmessage = (event) => {
            let message
            try {
              message = JSON.parse(event.data)
            } catch {
              return
            }
            // 只认本会话的模式广播；别的会话的开关与这里无关。
            if (message?.type === 'phone-mode' && message.sessionId === sessionId
              && typeof message.enabled === 'boolean' && live) {
              setEnabled(message.enabled)
            }
          }
          source.onerror = () => {
            try {
              source.close()
            } catch { /* ignore */ }
            if (opened) {
              opened = false
              connbar.onLost('phone-mode')
            }
            if (live) {
              // A-9：SSE 断流立即恢复一轮轮询对齐。
              readMode(isLive)
              retry = setTimeout(connect, retryDelay)
              retryDelay = Math.min(retryDelay * 2, 30000)
            }
          }
        }
        connect()
        // SSE 是即时通道；轮询是兜底通道。A-9：本流健康时暂停 5s 轮询，断流立即恢复
        // 并持续；保底每 60s 全量对齐一次，防热重载丢广播造成漂移（本流断没断只看
        // 自己的 opened 标志，不受审批流影响）。
        let timer = null
        let lastAlign = Date.now()
        const pollTick = () => {
          if (!live) return
          if (!opened || Date.now() - lastAlign >= 60000) {
            lastAlign = Date.now()
            readMode(isLive)
          }
          timer = setTimeout(pollTick, 5000)
        }
        pollTick()
        // 手机切回前台、桌面切回标签页时立刻对齐一次，避免看到过期状态。
        const onVisible = () => {
          if (live && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) readMode(isLive)
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisible)
          window.addEventListener?.('focus', onVisible)
        }
        return () => {
          live = false
          if (timer !== null) clearTimeout(timer)
          if (opened) connbar.onLost('phone-mode')
          if (retry !== undefined) clearTimeout(retry)
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisible)
            window.removeEventListener?.('focus', onVisible)
          }
          try {
            source?.close()
          } catch { /* ignore */ }
        }
      }, [sessionId, readMode])

      const toggle = () => {
        // A-5：请求期间按钮禁点，快速连点只发一次。
        if (busy) return
        const next = !enabled
        if (sessionId === '') {
          // 无会话上下文（宿主未传 sessionId）：维持本地开关 + 提示的旧行为。
          setEnabled(next)
          showPhoneModeToast(next ? T.phoneModeOnToast : T.phoneModeOffToast)
          return
        }
        setBusy(true)
        setEnabled(next) // 乐观更新；失败在响应后回滚。
        try {
          void fetch(BASE + '/phone-control/mode', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, enabled: next }),
          })
            .then((response) => (response.ok ? response.json() : null))
            .then((data) => {
              if (data !== null && typeof data.enabled === 'boolean') {
                // A-5：成功响应后再提示，避免「提示已弹、实际没切成」。
                setEnabled(data.enabled)
                showPhoneModeToast(data.enabled ? T.phoneModeOnToast : T.phoneModeOffToast)
              } else {
                setEnabled(!next)
                showPhoneModeToast(T.phoneModeSwitchFail)
              }
            })
            .catch(() => {
              // A-5：失败回滚开关状态并如实提示，不再静默。
              setEnabled(!next)
              showPhoneModeToast(T.phoneModeSwitchFail)
            })
            .finally(() => setBusy(false))
        } catch {
          setBusy(false)
          setEnabled(!next)
          showPhoneModeToast(T.phoneModeSwitchFail)
        }
      }

      return h(
        'button',
        {
          type: 'button',
          className: 'dmb-phone-mode',
          'data-on': enabled ? '1' : '0',
          'data-busy': busy ? '1' : '0',
          disabled: busy,
          role: 'switch',
          'aria-checked': enabled ? 'true' : 'false',
          // A-3：aria-label / title 双语化（原先硬编码中文）。
          'aria-label': T.phoneModeBtn + (enabled ? T.phoneModeStateOn : T.phoneModeStateOff),
          title: enabled ? T.phoneModeTitleOn : T.phoneModeTitleOff,
          onClick: toggle,
        },
        h('span', { className: 'dmb-phone-dot', 'aria-hidden': 'true' }),
        phoneIcon(),
        h('span', { className: 'dmb-phone-label' }, T.phoneModeBtn),
      )
    }

    /**
     * 窄屏时不让宿主的 programmatic composer 聚焦唤起输入法。
     *
     * 宿主会在多个时机自动聚焦 composer（contenteditable 的 [data-composer-input]）：
     * 刚点开会话时、流式输出期间 phase 切换 / DOM 重渲染 re-mount 时、流结束后准备下一轮时。
     * 移动端浏览器随之弹出软键盘，遮住会话内容，流式期间还会反复弹出。
     * 这里把「非用户主动产生的 composer 聚焦」立即失焦，规则（仅窄屏 data-dmb-narrow="1" 生效）：
     *  1) 刚点开会话的 2s 抑制窗内失焦（原行为，保留）；
     *  2) 宿主处于流式输出（[data-phase="active"] / [data-content-phase="active"] 命中）时，
     *     即使在 2s 窗外也失焦 —— 覆盖流式期间 re-mount 反复重聚焦弹键盘的场景；
     *  3) 用户主动点输入框（指针 1500ms 内落在 composer 上）照常放行 —— 想打字时键盘即到；
     *  4) 用户正在 composer 里打字（keydown/input/beforeinput 后 5s 内）时绝不失焦，
     *     防止 re-mount 重聚焦把用户正在使用的键盘强行收起。
     *  5) 「用户主动点过输入框」的判定改为指针是否落在 composer 卡片上（布尔量），
     *     不再按节点身份比较 —— 宿主流式期会整卡 re-mount，节点身份比较在替换后
     *     必然失配（旧节点已脱离文档），把用户刚点出来的键盘又收回去（报障：
     *     输入法拉起后马上关闭，重复几次才能唤起）。
     * 判定抽为纯函数 shouldBlurComposerFocus（零 DOM 依赖），node:test 从本文件源码抽出直测；
     * 桌面宽屏不受影响。
     */
    function installNoAutoKeyboardOnOpen() {
      if (typeof document === 'undefined') return
      const COMPOSER = '[data-composer-input="true"]'
      const STREAMING = '[data-phase="active"], [data-content-phase="active"]'
      const TYPING_WINDOW_MS = 5000
      let suppressUntil = 0
      let userTypingUntil = 0
      let pointerOnComposerCard = false
      let pointerAt = 0
      /**
       * 纯判定：一次 composer focusin 是否应立即失焦。入参全为基本类型、零 DOM 依赖；
       * test/ime-suppression.test.mjs 按花括号配对从本文件源码抽出该函数做决策表单测。
       */
      function shouldBlurComposerFocus(input) {
        if (input.narrow !== true) return false
        if (input.isComposer !== true) return false
        if (input.userTypingActive === true) return false // 用户正在打字：任何情况都不抢键盘
        if (input.fromComposer === true) return false // 指针刚点过 composer：用户主动聚焦放行
        if (input.now < input.suppressUntil) return true // 刚点开会话的 2s 抑制窗（原行为保留）
        if (input.streamingActive === true) return true // 流式期宿主 re-mount 的 programmatic 重聚焦
        return false
      }
      const markPointer = (event) => {
        pointerAt = Date.now()
        const target = event.target instanceof Element ? event.target : null
        // 以「落在 composer 卡片上」判定用户主动：composer DOM 会被宿主 re-mount
        // 整体替换，按节点身份比较在替换后必然失配（旧节点已脱离文档）。
        pointerOnComposerCard = target !== null && target.closest('[data-composer-card]') !== null
        if (target !== null && target.closest(COMPOSER) !== null) suppressUntil = 0 // 用户主动点输入框，撤销抑制
      }
      const markUserTyping = (event) => {
        const target = event.target instanceof Element ? event.target : null
        if (target === null || target.closest(COMPOSER) === null) return // 只认 composer 内的打字
        userTypingUntil = Date.now() + TYPING_WINDOW_MS
      }
      const blurComposer = () => {
        const el = document.activeElement
        if (el instanceof Element && el.matches(COMPOSER)) {
          try {
            el.blur()
          } catch {
            /* ignore */
          }
        }
      }
      document.addEventListener('pointerdown', markPointer, true)
      document.addEventListener('touchstart', markPointer, true)
      document.addEventListener('mousedown', markPointer, true)
      document.addEventListener('keydown', markUserTyping, true)
      document.addEventListener('input', markUserTyping, true)
      document.addEventListener('beforeinput', markUserTyping, true)
      document.addEventListener(
        'focusin',
        (event) => {
          // 窄屏先短路：宽屏不做任何新增工作（行为与老版本完全一致）。
          const narrow = document.documentElement.getAttribute('data-dmb-narrow') === '1'
          if (!narrow) return
          const el = event.target instanceof Element ? event.target : null
          if (el === null) return
          const now = Date.now()
          const isComposer = el.matches(COMPOSER)
          const fromComposer = pointerOnComposerCard === true && now - pointerAt < 1500
          // 只有真正聚焦到 composer 才做一次现场流式检测（focusin 低频，开销可忽略）。
          const streamingActive = isComposer ? document.querySelector(STREAMING) !== null : false
          if (
            !shouldBlurComposerFocus({
              narrow,
              isComposer,
              userTypingActive: now < userTypingUntil,
              fromComposer,
              now,
              suppressUntil,
              streamingActive,
            })
          ) {
            return
          }
          try {
            el.blur()
          } catch {
            /* ignore */
          }
        },
        true,
      )
      document.addEventListener(
        'click',
        (event) => {
          if (document.documentElement.getAttribute('data-dmb-narrow') !== '1') return
          const target = event.target instanceof Element ? event.target : null
          if (target === null || typeof target.closest !== 'function') return
          const row = target.closest('[class*="_sessionRow"]')
          if (row === null) return
          const control = target.closest('button, a, input, [role="menuitem"], [role="checkbox"]')
          if (control !== null && row.contains(control)) return
          // 打开会话这段时间宿主会自动聚焦 composer，在若干时间点逐个清掉。
          suppressUntil = Date.now() + 2000
          window.setTimeout(blurComposer, 0)
          window.setTimeout(blurComposer, 120)
          window.setTimeout(blurComposer, 350)
          window.setTimeout(blurComposer, 800)
        },
        true,
      )
    }

    /**
     * DMB-028：报障「新对话页点输入框却拉起工作空间选择列表」。这是宿主的刻意设计
     * （InputBar.tsx 的 workspaceTrigger：hero 态整卡 onClick=onRequestWorkspace，
     * "no editor is bound" 不可打字，且移动端宿主不自动聚焦），但用户预期是
     * 「点输入框就能打字」。宿主没有给插件暴露 startSession API，这里做 DOM 自动化：
     * 用户点 hero 卡的非控件区域 → 程序化点工作空间 chip 打开菜单 → 点「当前工作空间」
     * 项（宿主 onPick 直接开空白活跃会话）→ 轮询等活跃编辑器挂载后 focus() 唤起输入法。
     * 代价：工作空间菜单会闪现 ~260ms —— 没有宿主 API 时这是唯一能复用其 onPick 的路径。
     * 占位 chip（从未选过工作空间，folder-close 图标）放行原生 picker，首次使用不受影响。
     */
    function installHeroComposerStart() {
      if (typeof document === 'undefined') return
      const CARD = '[data-composer-card]'
      const CHIP = '[class*="heroWorkspaceRow"] button[aria-haspopup="menu"]'
      let lastRun = 0
      const chipIsPlaceholder = (chip) => {
        if (chip.querySelector('[data-icon*="folder-close"]') !== null) return true
        // data-icon 缺失时退化为文本比对：占位态的 label 文本与 aria-label 相同（都是
        // 「选择工作空间」），选定态是具体工作空间名，二者不等。
        const label = chip.querySelector('[class*="workspaceLabel"]')
        const text = label === null ? '' : (label.textContent ?? '').trim()
        return text !== '' && text === (chip.getAttribute('aria-label') ?? '').trim()
      }
      const findMenuItem = (label) => {
        const nodes = document.querySelectorAll('[role="menu"] [role="menuitem"], [role="listbox"] [role="option"]')
        for (const item of nodes) {
          if ((item.textContent ?? '').trim() === label) return item
        }
        for (const item of nodes) {
          const text = (item.textContent ?? '').trim()
          if (text !== '' && (text.startsWith(label) || text.includes(label))) return item
        }
        // 兜底：菜单没挂 role 语义时在菜单容器里找按钮。
        const menu = document.querySelector('[data-dsh-menu], [class*="_menu"]')
        if (menu !== null) {
          for (const btn of menu.querySelectorAll('button')) {
            const text = (btn.textContent ?? '').trim()
            if (text === label || text.startsWith(label)) return btn
          }
        }
        return null
      }
      const focusComposer = (deadline) => {
        const card = document.querySelector(`${CARD}[data-composer-session]`)
        const editor = card === null ? null : card.querySelector('[data-composer-input="true"]')
        if (editor !== null) {
          try {
            editor.focus()
          } catch { /* ignore */ }
          return
        }
        if (Date.now() >= deadline) return
        window.setTimeout(() => focusComposer(deadline), 120)
      }
      document.addEventListener(
        'click',
        (event) => {
          if (document.documentElement.getAttribute('data-dmb-narrow') !== '1') return
          const now = Date.now()
          if (now - lastRun < 1500) return // 重入冷却：260ms 自动化窗口内重复点击不叠加
          // 已有菜单打开时不拦：用户可能只是想点外面关掉菜单（也避免自动化被
          // 人为取消后下一次点击又自动重启的死循环）。
          if (document.querySelector('[role="menu"], [role="listbox"]') !== null) return
          const target = event.target instanceof Element ? event.target : null
          if (target === null || typeof target.closest !== 'function') return
          const card = target.closest(CARD)
          // hero 卡没有 data-composer-session；活跃会话卡有 → 完全不干预。
          if (card === null || card.hasAttribute('data-composer-session')) return
          if (target.closest('button, a, input, select, textarea, [role="button"], [aria-haspopup]') !== null) return
          const chip = card.querySelector(CHIP) ?? document.querySelector(CHIP)
          if (chip === null) return
          const label = (chip.querySelector('[class*="workspaceLabel"]')?.textContent ?? chip.textContent ?? '').trim()
          if (label === '' || chipIsPlaceholder(chip)) return // 首次使用：放行原生工作空间 picker
          event.preventDefault()
          event.stopPropagation() // 压掉宿主整卡的 onClick=onRequestWorkspace（原生 picker）
          lastRun = now
          try {
            chip.click() // 打开工作空间菜单（闪现一下，宿主菜单是唯一 onPick 入口）
          } catch { /* ignore */ }
          window.setTimeout(() => {
            const item = findMenuItem(label)
            if (item === null) return
            try {
              item.click() // 宿主 onPick → 开当前工作空间的空白活跃会话
            } catch { /* ignore */ }
            focusComposer(now + 4000)
          }, 260)
        },
        true,
      )
    }

    /**
     * 窄屏快捷展开左侧功能栏。
     * 收起态是 56px 图标 rail，空白区域（regionArea 等）原本点不动，只能点顶部鲸鱼开关。
     * 这里让 rail 的空白区域可点即展开（真实按钮/会话项保持各自行为），并在空白处显示
     * 一个「› 展开」提示，降低发现成本。
     */
    function installRailOpenShortcut() {
      if (typeof document === 'undefined') return
      let hint
      const ensureHint = () => {
        if (hint !== undefined && hint.isConnected === true) return hint
        hint = document.createElement('div')
        hint.className = 'dmb-rail-hint'
        hint.setAttribute('aria-hidden', 'true')
        hint.innerHTML = '<span class="chev">\u203a</span><span>\u5c55\u5f00</span>'
        document.body.appendChild(hint)
        return hint
      }
      const current = () => {
        const html = document.documentElement
        if (html.getAttribute('data-dmb-narrow') !== '1') return { show: false }
        const col = document.querySelector('[class*="_sidebarCol"]')
        if (col === null) return { show: false }
        const roots = [...col.querySelectorAll('[class*="_root"]')]
        const outer = roots.find((node) => !roots.some((other) => other !== node && other.contains(node)))
        const width = outer === undefined ? 0 : outer.getBoundingClientRect().width
        return { show: width > 0 && width <= 90, col }
      }
      // 软键盘/输入法半屏升起判定。
      // iOS：布局视口不变，可视视口被顶起 → offsetTop>0 或 vv.height < innerHeight*0.75。
      // Android Chrome：布局视口本身随键盘缩小，innerHeight 与 vv.height 一起变小，
      // 上式永远不成立 → 必须与「屏幕高」比（screen.height 不随键盘变）。
      // 判定结果写入 html[data-dmb-ime]，CSS 据此藏提示/头像（见样式表注释）。
      let imeState = false
      const keyboardUp = () => {
        const vv = window.visualViewport
        if (!vv) return false
        const screenH = (typeof window.screen === 'object' ? Number(window.screen.height) : 0) || window.innerHeight
        if (vv.offsetTop > 8) return true
        // iOS 特征：可视视口比布局视口小一大截（>120px）且未铺满
        if (window.innerHeight - vv.height > 120) return true
        // Android 特征：可视视口不足屏幕高 55%（手机竖屏键盘至少占 40%+）
        return vv.height < screenH * 0.55
      }
      const syncIme = () => {
        const html = document.documentElement
        const up = keyboardUp()
        if (up === imeState) return
        imeState = up
        if (up) html.setAttribute('data-dmb-ime', '1')
        else html.removeAttribute('data-dmb-ime')
      }
      // 提示固定在 (28, 视口底部上方 ~91px)。只有该位置的最顶层元素仍属于 rail 列时才显示：
      // 设置抽屉/提问卡/全屏弹层等盖住 rail 时自动隐藏（z-index 低于提示的浮层曾把提示透出来）。
      const hintX = 28
      const hintY = () => window.innerHeight - 91
      const covered = () => {
        const probe = document.elementFromPoint(hintX, hintY())
        if (probe === null) return true
        const col = document.querySelector('[class*="_sidebarCol"]')
        if (col === null) return true
        return col.contains(probe) !== true
      }
      const update = () => {
        syncIme()
        const state = current()
        const node = ensureHint()
        // data-dmb-sidebar-open 属性变化不触发 childList observer，必须显式判展开态：
        // 侧栏全屏抽屉打开时提示绝不能显示（截图问题 1）。
        const sidebarOpen = document.documentElement.getAttribute('data-dmb-sidebar-open') === '1'
        const show =
          state.show === true &&
          sidebarOpen === false &&
          imeState === false &&
          covered() === false
        node.style.display = show ? 'flex' : 'none'
      }
      const openSidebar = () => {
        const logo = document.querySelector('[class*="_logoRow"]')
        const local = logo === null || logo === undefined ? null : logo.querySelector('button[class*="_toggle"]')
        const toggle =
          local !== null
            ? local
            : [...document.querySelectorAll('button[aria-label]')].find((button) =>
                /打开侧边栏|open sidebar/i.test(button.getAttribute('aria-label') ?? ''),
              )
        if (toggle !== null && toggle !== undefined) toggle.click()
      }
      document.addEventListener(
        'click',
        (event) => {
          const state = current()
          if (state.show !== true) return
          const target = event.target instanceof Element ? event.target : null
          if (target === null || state.col === undefined || state.col.contains(target) !== true) return
          // 真实控件（图标按钮 / 会话项 / 输入等）保持各自行为，不抢点击。
          if (
            target.closest('button, a, input, [role="button"], [role="treeitem"], [role="menuitem"], [tabindex]') !==
            null
          ) {
            return
          }
          event.preventDefault()
          event.stopPropagation()
          openSidebar()
        },
        true,
      )
      window.addEventListener('resize', update, { passive: true })
      // 浮层开合/页面滚动都可能改变提示位置的最顶层元素，一并监听。
      document.addEventListener('scroll', update, { passive: true, capture: true })
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', update, { passive: true })
        window.visualViewport.addEventListener('scroll', update, { passive: true })
      }
      // attributes 必须监听：data-dmb-sidebar-open / data-dmb-narrow 都是属性信号，
      // 只监 childList 时侧栏展开（问题 1）与窄屏切换都不会触发 update。
      new MutationObserver(update).observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-dmb-sidebar-open', 'data-dmb-narrow', 'data-dmb-ime', 'class', 'style'],
      })
      update()
    }

    function apply(ctx) {
      if (typeof document === 'undefined') return
      ensureStyle()
      // C3 契约：注册网关提供的 service worker（GET <routePrefix>/sw.js）。
      // C-34：脚本在插件前缀下，不显式给 scope 时默认只能管到该前缀，根页面永远不受控
      // （离线兜底形同虚设）。服务端已回 Service-Worker-Allowed: /，这里显式申请根 scope。
      // try/catch + promise catch 双重静默失败，不影响主流程；SW 仅 https/localhost
      // 下生效是浏览器天性，无需特判。
      try {
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
          void navigator.serviceWorker.register(BASE + '/sw.js', { scope: '/' }).catch(() => undefined)
        }
      } catch { /* ignore */ }
      installNarrowFlag()
      installSidebarState()
      installSeatHeightProbe()
      installRailOpenShortcut()
      installAutoCollapseOnSessionPick()
      installNoAutoKeyboardOnOpen()
      installHeroComposerStart()
      installTransportResilience()
      installComposerEnterKeyHint()
      installSettingsNav()
      installQuestionFullscreen()
      installIconButtonFix()
      installTitleFix()
      // 先回执再注册：这样即使 slot 注册失败，宿主也能观测到「半身确实执行到了哪一步」。
      const slots = ctx?.slots ?? (typeof ctx?.get === 'function' ? ctx.get('slots') : undefined)
      if (slots === undefined || slots === null) {
        sendHello('no-slots-service')
        return
      }
      // 压掉桌面插件那张欢迎卡，再挂自己的卡：顺序反了会先闪一下那张卡。
      // PC 和手机都要压 —— 两边都只留这一张卡，避免「两个欢迎弹窗」同时出现。
      suppressDesktopWelcome()
      installWelcomeSuppressor()
      const registrations = [
        ['shell.overlay', { name: 'shell.overlay', id: 'dsh-mobile-bridge-approval', order: 900, label: () => T.title }, ApprovalOverlay],
        ['settings.section', { name: 'settings.section', id: 'dsh-mobile-agent', order: 120, label: () => T.settingsTitle }, SettingsPanel],
        // 输入框工具行左侧（与 Windows-MCP「AI 控制电脑」同栏），slot 机制而非 DOM 硬塞。
        ['conversation.input.left', { name: 'conversation.input.left', id: 'dsh-mobile-bridge-phone-mode', order: 26, label: () => T.phoneModeBtn }, PhoneModeToggle],
        // 首屏欢迎卡：PC 与手机都弹（内容按设备切），桌面插件那张已被上面的压制逻辑拦掉。
        ['shell.overlay', { name: 'shell.overlay', id: 'dsh-mobile-bridge-welcome', order: 950, label: () => T.welcomeTitle }, WelcomeOverlay],
      ]
      const failed = []
      for (const [slotName, options, Component] of registrations) {
        try {
          slots.inject(slotName, () => slots.register(options, Component))
        } catch (error) {
          failed.push(`${slotName}:${String(error?.message ?? error).slice(0, 60)}`)
        }
      }
      installDirectoryFlow(slots)
      sendHello(failed.length === 0 ? 'registered' : `partial:${failed.join(';')}`)
    }

    exports.apply = apply
    // 模块级 inject 是**服务键**（不是包名）：loader 据此在 activate 前把服务准备好。
    // 缺了它会表现为「entry did not activate」并阻塞整页 —— 这是实测踩过的坑。
    exports.inject = ['slots']
    exports.name = 'dsh-mobile-agent'
    return module.exports
  },
})
