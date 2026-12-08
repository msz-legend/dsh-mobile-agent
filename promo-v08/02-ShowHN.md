# Hacker News · Show HN

Title：Show HN: DSH Mobile Agent – teach an AI agent a phone workflow once, then it replays it

Body：

I built a plugin that lets an AI agent actually operate an Android phone, with the hard rule that it must ask before doing anything risky.

The phone doesn't get a second UI: DSH Desktop only listens on 127.0.0.1, so the plugin runs an edge gateway on the PC and the phone loads the exact same Web UI through it (same-origin WebSocket/RPC, same streaming output). On top of that, the agent gets 17 atomic capabilities via Android's accessibility service – tap, input, swipe, launch app, back/home/recents, UI tree, screenshot, observe, device state, brightness, volume, list collection, plus call and SMS on the app side.

The part I care most about is AppMemory: you demonstrate a workflow once, VerifyLoop verifies it with the UI tree, system state and screenshots, and the verified recipe replays deterministically without a model in the loop. Self-drawn UIs, games and WebViews fall back to vision locating using the vision model referenced by the current session.

Safety boundaries are explicit: call/SMS never enter auto-approval or multi-step flows; payment/password/contact pages are no-learn, no-screenshot, no-disk; phone mode is per-session and subagents don't inherit it. Notifications go straight to the paired app's system tray over the control channel – no ntfy/Bark/webhook setup.

Self-hosted networking: Cloudflare quick/named tunnel, SakuraFrp TCP with automatic HTTPS, Tailscale, or LAN with automatic failover. QUIC gets hijacked? It falls back to http2. Apache-2.0, Android 10+, Node 22+.

Repo: https://github.com/msz-legend/dsh-mobile-agent
APK: https://github.com/msz-legend/dsh-mobile-agent/releases/download/v0.8.5/dsh-mobile-agent-v0.8.5.apk

Screenshots (raw links, work once docs/screenshots/promo-v08/ is pushed to main):
https://raw.githubusercontent.com/msz-legend/dsh-mobile-agent/main/docs/screenshots/promo-v08/08-m-approval.png
https://raw.githubusercontent.com/msz-legend/dsh-mobile-agent/main/docs/screenshots/promo-v08/06-m-pairing.png
https://raw.githubusercontent.com/msz-legend/dsh-mobile-agent/main/docs/screenshots/promo-v08/demo.gif

I'm the author. Happy to answer anything about the approval model, the replay verification, or why some capabilities are permanently banned.

操作步骤：
1. 打开 https://news.ycombinator.com/submit 。
2. Title 填上面的英文标题；URL 填仓库地址 https://github.com/msz-legend/dsh-mobile-agent （Show HN 请直接贴 repo，不要贴落地页）。
3. 不需要正文——Show HN 的正文放在首条评论里。HN 评论不渲染图片，所以把 Body 末尾三条 raw 链接原样贴出来即可（demo.gif 那条最抓人）；前提：素材目录已提交并推到 main。
4. 时间建议：美东周二~周四 08:00–10:00。
5. 停点：HN 需要账号登录；若跳登录页，请登录后回到提交页。新账号可能被 flag，需先养号。
