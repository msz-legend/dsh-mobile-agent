# X / Twitter · 英文线程（6 条）

> 每条独立 ≤280 字符，按顺序作为 thread 发布。

1/ [配图：docs/screenshots/promo-v08/demo.gif — 实拍序列：审批卡出现到自动放行再到 Agent 打开设置页]

I built a way for an AI agent to actually operate an Android phone – with the rule that it must ask before anything risky. It's a DSH Desktop plugin: the phone loads the same Web UI through an edge gateway, and the agent gets 17 atomic actions over the accessibility service.

2/ The interesting part is AppMemory. You demonstrate a workflow once. VerifyLoop checks it against the UI tree, system state and screenshots. Then the verified recipe replays deterministically – no model in the loop. Custom-drawn UIs fall back to vision locating.

3/ [配图：docs/screenshots/promo-v08/18-runplan-flow.png — 审批卡特写]

Multi-step flows need one approval: the plan DSL only has intent / steps / on_failure / max_steps. 32 steps default, 64 hard cap. Call and SMS are excluded from flows entirely.

4/ Hard bans: payment, password and contact pages are no-learn, no-screenshot, never on disk. Phone mode is per-session; subagents don't inherit it. Approvals go straight to the phone's notification tray over the control channel – no third-party push.

5/ [配图：docs/screenshots/promo-v08/06-m-pairing.png — 绑定页，二维码/域名/IP 已打码]

Self-hosted networking: Cloudflare quick/named, SakuraFrp TCP with automatic HTTPS, Tailscale, or LAN with auto-failover. QUIC hijacked? Falls back to http2. Apache-2.0, Android 10+, Node 22+.

6/ v0.8.5 is out. Repo: https://github.com/msz-legend/dsh-mobile-agent APK: https://github.com/msz-legend/dsh-mobile-agent/releases/download/v0.8.5/dsh-mobile-agent-v0.8.5.apk I'm the author – feedback welcome.

中文短版（可选，单条）：

教 AI Agent 操作安卓手机一次，之后它自己来 📱 DSH Mobile Agent v0.8.5：17 项原子能力、一次审批多步、AppMemory 确定性重放、视觉兜底、C3 永久禁拨号/付款等危险操作、通知直推手机、Cloudflare/SakuraFrp/Tailscale/局域网四通道。Apache-2.0：https://github.com/msz-legend/dsh-mobile-agent

操作步骤：
1. 打开 https://x.com/compose/post ，逐条粘贴；用「+ 添加帖子」串成 thread。
2. 第 1 条附 demo.gif，第 3 条附 18-runplan-flow.png，第 5 条附 06-m-pairing.png（X 会把 GIF 转成循环视频）。
3. 话题标签建议 #AIAgent #Android #OpenSource #buildinpublic（英文线程）；中文版可加 #AI #安卓。
4. 停点：X 需要登录；twitter CLI 在本机未配置 token，所以必须走浏览器人工登录。
