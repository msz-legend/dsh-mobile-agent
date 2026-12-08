# dev.to · 英文文章

Frontmatter：

    ---
    title: "Teaching an AI Agent to Operate an Android Phone, Safely"
    description: "How DSH Mobile Agent combines a PC edge gateway, Android accessibility, one-approval multi-step flows and verified deterministic replay."
    tags: ai, android, agents, opensource, selfhosted
    ---

正文：

## The problem

DSH Desktop's Web UI listens on 127.0.0.1 only. A phone can't reach it directly, and the agent's tool surface stops at the computer. I wanted the agent to act on the phone without giving it a blank check – so I built a plugin rather than another cloud service.

## Architecture in one paragraph

A small edge gateway runs on the PC. The phone loads the same Web UI through it – same-origin WebSocket, same RPC, same streaming output, no second frontend to maintain. On the phone, an Android accessibility service exposes 17 atomic capabilities: tap, input_text, swipe, launch_app, back, home, recents, wait_ui, get_ui_tree, screenshot, observe, get_state, set_brightness, set_volume, make_call, send_sms and collect_list.

On the PC side the agent gets 15 first-class atomic tools plus phone_flow, phone_profile, phone_learn, app_memory, skill_run, vision_locate and agent_route. Two important limits: make_call and send_sms have no separate PC tool and never enter auto-approval or flows; payment/password/contact pages are no-learn and never screenshotted.

## Teach once, replay deterministically

The workflow is: record a demonstration → VerifyLoop verifies against the UI tree, system state and screenshots → a verified recipe replays deterministically via skill_run, without a model in the loop. Vision locating covers self-drawn UIs, games and WebViews, using the vision model referenced by the current session. Optional local OCR and Set-of-Marks improve observation.

![Set-of-Marks observation: numbered boxes land on the elements the agent can act on (QR, tunnel domain and LAN IP redacted)](docs/screenshots/promo-v08/19-observe-som.png)

## Approval model

phone_flow takes a plan with only intent, steps, on_failure and max_steps – no control flow, no riskLevel field. One approval covers the whole flow; default cap is 32 steps, hard cap 64. C3-capabilities (delete, payment, shutdown, lock screen, factory reset, call, SMS) are permanently banned and never reach approval. Phone mode is session-scoped, the approval countdown drops to 5 seconds, and subagents do not inherit it.

![Approval card for a multi-step plan: purpose, risk, options, the run_plan action, a countdown, allow-once and deny](docs/screenshots/promo-v08/08-m-approval.png)

![After the countdown the plan really ran — the agent opened the system Settings page](docs/screenshots/promo-v08/21-agent-executed.png)

## Networking and notifications

Cloudflare quick/named tunnel, SakuraFrp TCP with automatic HTTPS (*.nyat.app), Tailscale, and LAN with automatic failover. QUIC hijacking falls back to http2; channels_changed broadcasts PC address changes. Approvals, completions and clarification requests go straight to the paired app's notification tray over the control channel – no ntfy/Bark/webhook needed.

![Binding page on the phone's browser — QR code, tunnel domain and LAN IP redacted](docs/screenshots/promo-v08/06-m-pairing.png)

## Getting started

    node scripts/install-deps.mjs
    # then in DSH Desktop:
    # plugin_manager action=install_bundle target=<absolute path to this repo>

Restart, grab the binding password from Settings → DSH Mobile Agent, install the APK (Android 10+), scan the QR or enter the password, and enable the accessibility service manually. Node 22+, DSH Desktop ≥ 0.1.0, Apache-2.0.

Repo: https://github.com/msz-legend/dsh-mobile-agent

操作步骤：
1. 打开 https://dev.to/new ，粘贴 Frontmatter 和正文。
2. 标签按上面 5 个填（dev.to 最多 4 个，删掉一个最不相关的）。
3. Cover image 用 docs/screenshots/cover.png；正文三处图片先上传到 dev.to 图床（或把素材推到 main 后用 raw.githubusercontent.com 链接），再把 `![](docs/screenshots/promo-v08/…)` 换成外链。
4. 停点：dev.to 需要登录；若跳登录页请人工完成。
