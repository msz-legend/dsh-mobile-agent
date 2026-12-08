# Reddit · r/selfhosted（备选 r/LocalLLaMA / r/androidapps）

Title：I built a self-hosted bridge that lets my AI agent operate my Android phone, with hard approval gates

Body：

I'm the author. I wanted my local AI agent to be able to do things on my phone without giving it a blank check, so I built this as a plugin for DSH Desktop rather than another cloud service.

How it works: the phone can't reach a desktop-only Web UI on 127.0.0.1, so a small edge gateway on the PC exposes the same UI (same WebSocket/RPC, same streaming). The Android side uses an accessibility service to expose 17 atomic actions – tap, type, swipe, launch app, back/home/recents, wait-for-UI, UI tree, screenshot, observe, device state, brightness, volume, call, SMS, bounded list collection.

What makes it usable day to day:

- Teach once, replay deterministically: record a demo, VerifyLoop checks it against UI tree + system state + screenshots, then the verified recipe replays without the model. Vision locating covers custom-drawn UIs / games / WebViews.
- Multi-step flows need one approval: the plan DSL only has intent/steps/on_failure/max_steps, no control flow, 32 steps default / 64 hard cap. Call and SMS are excluded from flows entirely.
- Networking stays yours: Cloudflare quick or named tunnel, SakuraFrp TCP with automatic HTTPS, Tailscale, or LAN with automatic failover. QUIC hijacked? It falls back to http2.
- Approvals/completions/clarifications go to the paired phone's notification tray over the control channel. No third-party push service involved.

Limits, since these matter here: it's a DSH Desktop plugin, not standalone; Android 10+; call/SMS only exist on the app side with no separate PC tool; payment/password/contact pages are no-learn and never screenshotted; phone mode is per-session and subagents don't inherit it.

Repo: https://github.com/msz-legend/dsh-mobile-agent
APK: https://github.com/msz-legend/dsh-mobile-agent/releases/download/v0.8.5/dsh-mobile-agent-v0.8.5.apk

Screenshots（Reddit 正文支持 Markdown 图片，本地路径要先上传换成外链；也可只发一张 Image post）:

![Approval card for a multi-step plan: risk level, what it will do, countdown, allow-once / deny](docs/screenshots/promo-v08/08-m-approval.png)

![The phone's browser on the binding page - QR, tunnel domain and LAN IP redacted](docs/screenshots/promo-v08/06-m-pairing.png)

![Real capture sequence: card appears, countdown ticks, auto-allow, agent lands on the Settings page](docs/screenshots/promo-v08/demo.gif)

Apache-2.0. Ask me anything about the approval model or self-hosting setup.

操作步骤：
1. 打开 https://www.reddit.com/r/selfhosted/submit/ ，先读版规（self-promo 规则各 sub 不同）。
2. 选合适的 flair（通常 Discussion 或 Project，以版规为准），标题填上面英文标题，正文填 Body。
3. 首条评论补 demo.gif + 08-m-approval.png；Reddit 会把上传后的图片换成 i.redd.it 外链，正文里的相对路径记得替换。
4. 停点：Reddit 需要登录；若跳登录/验证页，请人工完成。新号容易被自动删除，建议用已有账号。
5. 备选：r/LocalLLaMA 侧重「本地模型 + 视觉兜底」，r/androidapps 侧重「无障碍服务 + 审批」，发之前把开头一句换成对应角度。
