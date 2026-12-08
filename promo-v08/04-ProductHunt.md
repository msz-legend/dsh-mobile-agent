# Product Hunt

Tagline（58 字符）：Teach an AI agent your phone workflow once — it replays it

Description（详情页首段）：

DSH Mobile Agent is a DSH Desktop plugin that gives AI agents real, gated control of an Android phone. Teach a workflow once with a recorded demo; VerifyLoop verifies it against the UI tree, system state and screenshots, then replays it deterministically without a model in the loop. 17 atomic actions, multi-step flows with a single approval, and hard bans on call/SMS, payments and sensitive pages.

First comment（发布后自己置顶）：

Hi Product Hunt – I'm the builder.

A quick note on why this exists: DSH Desktop's Web UI only listens on 127.0.0.1, so a phone can't connect directly. The plugin runs an edge gateway on the PC; the phone loads the same Web UI through it, and the agent gets phone capabilities on top. Nothing is re-implemented twice.

What to look at:
- AppMemory: record → verify → deterministic replay, with vision locating as fallback for custom UIs.
- One approval for a whole multi-step flow (DSL: intent/steps/on_failure/max_steps, 32 default / 64 hard cap).
- Safety: call/SMS permanently banned from flows; payment/password/contact pages never learned or screenshotted; phone mode is session-scoped, subagents don't inherit.
- Self-hosted: Cloudflare / SakuraFrp with automatic HTTPS / Tailscale / LAN failover. No third-party push service.

Android 10+, Node 22+, Apache-2.0. I'd love feedback on the approval UX and which other capabilities should be permanently banned.

Repo: https://github.com/msz-legend/dsh-mobile-agent

Gallery（按顺序上传，PH 首图决定列表页观感）：

1. docs/screenshots/cover.png — 1200×630 封面
2. docs/screenshots/promo-v08/08-m-approval.png — 审批卡（1256×2760）
3. docs/screenshots/promo-v08/demo.gif — 实拍序列：审批 → 自动放行 → 执行
4. docs/screenshots/promo-v08/06-m-pairing.png — 绑定页（二维码/域名/IP 已打码）
5. docs/screenshots/promo-v08/17-notification.png — 审批横幅直推通知栏
6. docs/screenshots/promo-v08/19-observe-som.png — Set-of-Marks 屏幕感知标注

操作步骤：
1. 打开 https://www.producthunt.com/submit ，logo 用 logo.png，封面用 docs/screenshots/cover.png，Gallery 按上面 6 张顺序上传。
2. Tagline 填上面 58 字符版本（上限 60）。
3. Description 填上面首段；Gallery 第 3 位必须是 demo.gif（PH 支持 GIF，动图转化率明显更高）。
4. 选 Topics 时优先：Artificial Intelligence, Developer Tools, Open Source, Productivity, Android。
5. 发布后立刻用作者身份发首条评论（First comment）。
6. 停点：需要登录；PH 对新品有排名与冷却规则，若账号不符合条件请改由你本人发布。
