<div align="center">

<img src="logo.png" width="88" alt="DSH Mobile Agent logo" />

# DSH Mobile Agent

**Let your AI Agent actually drive your Android phone — teach it once, it does it itself.**

<img alt="Apache License 2.0" src="https://img.shields.io/badge/license-Apache%202.0-blue" />
<img alt="Node 22+" src="https://img.shields.io/badge/node-v22-blue" />
<img alt="DSH 0.1.0+" src="https://img.shields.io/badge/dsh-v0.1.0-blue" />
<img alt="Android" src="https://img.shields.io/badge/Android-10-blue" />

中文 · [English](./README.en.md) · [日本語](./README.ja.md)

</div>

---

## 📥 Download the Android APP (v0.8.4, officially signed)

**[⬇️ Download APK](https://github.com/msz-legend/dsh-mobile-agent/releases/download/v0.8.4/dsh-mobile-agent-v0.8.4.apk)** (Android 10+, 14 MB)

Install steps:
1. Download the APK on your phone and tap to install. When prompted about "unknown sources", choose **Allow** (first-time install requires enabling "install unknown apps" in settings).
2. Open the APP, accept the notice, and **manually enable the Accessibility service** (the system does not allow apps to enable it programmatically).
3. In DSH Desktop → Settings → DSH Mobile Agent, get the pairing password or scan the QR code to finish pairing.

> All versions and checksums are in [Releases](https://github.com/msz-legend/dsh-mobile-agent/releases). The APK is signed with this project's own key and is not a Google Play listing.

---

> 🤖 **Agent drives your phone**: 16 atomic capabilities plus plan execution behind a mandatory human-approval gate.
> 🧠 **Teach once, reuse forever**: record a demonstration → verify → reuse the learned App recipe.
> 🔐 **Safe by design**: every action needs your confirmation; high-risk actions are never auto-approved.
> 🆕 **v0.8.4**: configurable agent routing table with an `agent_route` tool, plus a dedicated drawable for the loading logo. **v0.8.3**: second-level reconnect on network switches (0.7s LAN fail-back measured on device), cloudflared auto-degrades to http2 when QUIC is throttled, PC pushes `channels_changed` proactively, approval/task notifications now go straight to the APP system notification (external push channels removed), and a redesigned waiting experience (breathing logo + progress bar + session-card fallback page).

If this project helps you, please drop a ⭐ [Star](https://github.com/msz-legend/dsh-mobile-agent) — it is what keeps this maintained.

---


## ✨ Why DSH Mobile Agent

DSH Desktop's Web UI only listens on `127.0.0.1`. This plugin puts an **edge gateway** in front of it: the phone loads the very same desktop Web UI (same-origin WebSocket, same-origin RPC, streaming all reused verbatim) — **zero feature gap, no second frontend to maintain**. On top of that, it upgrades the DSH Agent from "can only type" to "can operate your phone":

### 🤖 Agent drives the phone
- **16 atomic capabilities + plan execution**: tap / input / swipe / launch app / back / home / recents / wait-for-UI / UI-tree read / screenshot / device state / brightness / volume / call / SMS / system notification … executed by the Android accessibility service; `run_plan` orchestrates multi-step flows.
- **6 Agent tools**: `phone_profile` (capability profile) / `phone_control` (atomic actions + planning) / `run_plan` / `app_memory` (recipe store) / `phone_learn` (record & verify) / `vision_locate` (visual grounding), all registered as MCP tools for the DSH Agent.
- **Mandatory approval gate**: every action first pops an approval card on the PC (purpose / risk / options at a glance) — "once / always / reject"; timeouts and offline are fail-closed.
- **AI-control-phone mode (per-session)**: one switch beside the composer flips **only the current session** — the Agent's prompt becomes "route everything through the phone control channel", and the approval countdown drops to 5 seconds. Every other session keeps its own independent switch; subagents/forks do not inherit.
- **Persisted & live-synced**: the switch is saved to `~/.dsh/dsh-mobile-bridge/phone-mode.json` and survives host restarts; desktop and APP sync status lamps in real time via the `phone-mode` SSE event on `/events`, with a 15-second polling fallback.
- **Session identity from the host**: both the switch and approvals use the host `agent.id` as session ID; model-supplied `sessionId` is no longer accepted, closing cross-session escalation.

### 🧠 App self-learning (AppMemory)
- **Record a demonstration**: you operate once, the Agent records each step (target widget / action / page fingerprint).
- **VerifyLoop**: host-side evidence (UI tree, system state, screenshot) verifies the action really happened — no "the model thinks it succeeded".
- **Recipe reuse**: once verified it becomes a "verified recipe"; next time the same App + same page hits it directly — **teach once, it always knows**.
- **Vision fallback**: semantic-less custom views / games / WebViews use visual grounding with normalized coordinates; recognition goes through the **model referenced by the current session**, no external OCR gateway.

> This "host evidence + hybrid perception + recipe memory" design is isomorphic to the 2026 Coati paper (86.5% on 116 AndroidWorld tasks).

### 📱 Android APP top bar
- **Two-dimensional status lamp**: the dot plus text express "connection × operability" together, e.g. "Connected · Phone controllable" / "Connected · Accessibility off" / "Reconnecting…", instead of a single vague "Connected".
- **Accessibility notice**: when accessibility is off, a yellow banner offers a direct "Turn it on here" entry; the top-right overflow menu has been removed, and Star / issue links live permanently in settings.

### 💬 Star & feedback entry points
- **Welcome-card cadence**: shown once after first install; if Star was not tapped, one more reminder on day 3, then never again. Tapping Star or "Don't remind me" stops it immediately.
- **Persistent settings entry**: the Mobile Agent settings page keeps "★ Star the repo" and "Open an issue" links at the top (via DmbNative / system browser, with visible fallback), collapsible to hide.

### 🌐 Reach it anywhere
- **Dual public channels**: Cloudflare named tunnel + Tailscale configured side by side, manual switch with automatic failover.
- **Mobile network**: Wi-Fi ↔ 4G/5G handover triggers immediate WS + SSE reconnect via `NetworkMonitor`; 20s heartbeat; cellular-only works.
- **Multi-client**: phone browser / PWA with a binding password; Android APP via QR pairing; 1 APP + 3 Web device quota.
- **Approval push**: ntfy / Bark / WeCom self-built app / WeCom message push / Feishu bot / DingTalk bot / generic Webhook — approval cards and task-end notices visible on the lock screen.

---

## 🚀 Quick start (out of the box)

### 1. Requirements

| Item | Requirement | Purpose |
|---|---|---|
| Node.js | **≥ 22** | plugin host runtime |
| DSH Desktop | **≥ 0.1.0** | plugin host |
| npm / pnpm | either | install dependencies (auto-detected) |
| cloudflared / frpc / Tailscale | optional | public tunnel (as needed) |
| JDK 21 + Android SDK 35 | optional | only to build the Android APP |

### 2. Install dependencies (script covers gaps)

Only two npm packages are needed: `ws` and `qrcode`. In the repo root:

```sh
node scripts/install-deps.mjs        # on Windows you can double-click scripts\install-deps.bat
node scripts/install-deps.mjs --check-only   # check only, no changes
```

The script checks the Node version and dependencies and installs missing ones with the detected package manager; cloudflared / frpc / Tailscale are only hinted, never force-installed. Manual equivalent: `npm install ws qrcode`.

### 3. Install the plugin

```
plugin_manager action=install_bundle target=<absolute path of this directory>
```

Restart Desktop; the edge gateway starts automatically (default `tunnelEnabled: false`, LAN first).

### 4. Pair your phone

1. Desktop **Settings → DSH Mobile Agent** shows the binding password (copy / regenerate).
2. Open the access URL on the phone browser and enter the password — paired for the long term.
3. Android APP: tap "Scan to connect" in settings, scan the PC's `dshmobile://pair/` QR; first run needs consent + manually enabling the accessibility service (the OS forbids programmatic enabling).

---

## ⚙️ Configuration

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-bridge'
  config:
    enabled: true
    edgeHost: '127.0.0.1'        # 'auto' picks LAN + loopback
    edgePort: 8787
    publicBase: ''               # public URL; empty = auto-detect
    tunnelEnabled: false
    tunnelMode: 'quick'          # quick | token | sakura
    enableLan: true
    maxDevices: 5
    maxAppDevices: 1
    maxWebDevices: 3
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true   # drops to 5s in phone mode
    # per-session switch persists to <storeDir>/phone-mode.json; Star cadence to <storeDir>/onboarding.json
    taskNotifyEnabled: true
    storeDir: ''                 # default ~/.dsh/dsh-mobile-bridge
```

### Choosing `publicBase`

`publicBase` is the entry point to **your own** computer, not a shared relay. Pick a pattern below; example domains only illustrate the format — replace them with your own address.

| Scenario | `tunnelMode` | Example `publicBase` | Notes |
| --- | --- | --- | --- |
| Same Wi-Fi / local | `quick` (tunnel optional) | `''` | Empty = auto-detect LAN/loopback |
| Temporary public access | `quick` | `''` | Read the random `*.trycloudflare.com` URL from Desktop → DSH Mobile Agent after start |
| Fixed domain | `token` | `https://dsh.example.com` | Your own Cloudflare named-tunnel Public Hostname; `tunnelToken` stays local only |
| Tailscale private network | — | `https://<machine>.<tailnet>.ts.net` | Your own tailnet fixed address |
| SakuraFrp | `sakura` | `''` or your own domain | Empty = auto-detect the node address |

- Never use someone else's domain as a default or sample: pointing at their instance either fails to pair (you lack their binding password) or, if they share it, hands you owner-level control over their machine — and the reverse applies to your users.
- The real address is whatever Desktop **Settings → DSH Mobile Agent** shows; `dsh.example.com` is a placeholder, not a live service.
- `tunnelToken`, the binding password, and device tokens live only in local `0600` files — keep them out of the repository.

### Choosing an approval-notification channel

Configure under Desktop **Settings → DSH Mobile Agent → External push channels**; each channel expands to step-by-step backfill instructions from the vendor console.

- First choices: ntfy (use a random topic; public server offers no privacy), Bark (iOS only), WeCom self-built app (WeChat service notifications; needs trusted IP + visible scope).
- Group bots: Feishu / DingTalk / WeCom message push (the new name for WeCom group robots). If you enable signature or keyword security, fill the secret/keyword in the matching field — the plugin generates the official HMAC signature and prefixes the keyword to every message.
- Advanced escape hatch: generic Webhook — you provide the HTTPS receiver and Bearer auth; it is not a turnkey push service.
- Removed: Telegram (Bot API blocked in mainland China; community workarounds require a proxy/VPS) and WeCom AI bot long connection (BotID/Secret + chatid backfill + persistent WebSocket state, too high a configuration/ops barrier).

---

## 🔐 Security

- A paired device has **owner-equivalent rights**; public exposure ≈ a remote shell — only pair your own devices.
- Four layers: device-token gate → binding password → per-IP rate-limit breaker → mandatory approval (fail-closed).
- **High-risk actions** (unlock / shutdown / factory reset / wipe / payment / deletion …) are on a two-layer blacklist and never auto-approved — not even in the 5-second auto-allow phone mode.
- Tokens, passwords and tunnel tokens live only in local `0600` files, never in the repo.
- Vision screenshots are admitted as DSH attachments on disk; never concatenated into prompt text over stdio.

---

## ❓ FAQ

- **Cloudflare error after restart**: the quick-tunnel address changed; use a fixed entry (named tunnel / Tailscale).
- **Cannot connect**: check edge 8787 is reachable, the channel address is correct, and you are paired; on the phone check the accessibility service.
- **APP build fails**: confirm JDK 21 + SDK 35 and `ANDROID_HOME`, then `cd android && ./gradlew assembleDebug`.
- **Vision says "model does not support images"**: switch to a model with image input in the session.
- **Can't teach an App**: sensitive pages (payment / password / contacts …) are deliberately excluded from learning — expected behavior.
- **Desktop/APP switch out of sync**: make sure both point at the same DSH instance and session; SSE pushes immediately and a 15-second poll aligns them anyway.
- **Does the switch survive restart?** Yes — per-session switches are persisted; a different session has its own independent switch.
- **"App auto-learning" does nothing**: open the sidebar first; on narrow screens the settings entry is folded into the sidebar.

---

## 📂 Structure

```
index.js / client.js        host entry / browser half
lib/                        edge gateway, control plane, approval, per-session switch (phone-mode-store), Star cadence (star-cadence), learning, vision bridge
locale/{en,zh}.json         locale strings
android/                    Android thin client (Gradle wrapper + Kotlin)
scripts/install-deps.mjs    dependency install / check script
test/                       Node unit tests
```

---

## 📄 License

This project is licensed under the **Apache License 2.0** (SPDX: `Apache-2.0`; see [LICENSE](./LICENSE) and [NOTICE](./NOTICE)). You may use, modify and distribute it, including commercially. Redistributions must retain the license and NOTICE, and modified files must carry change notices. Patent grants and trademark limits follow the LICENSE text.

---

<div align="center">

**Teach your AI to operate your phone — not just to chat.** ⭐ [Star it](https://github.com/msz-legend/dsh-mobile-agent)

Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-agent>

</div>
