<p align="center">
  <a href="README.md">简体中文</a> · <b>English</b> · <a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <img src="logo.png" alt="DSH Mobile Agent logo" width="96">
</p>

<p align="center">
  <b>DSH Mobile Agent</b>: let your AI Agent truly take over your Android phone — teach it once and it runs on its own.
</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases/latest"><img alt="Android 10+" src="https://img.shields.io/badge/Android-10%2B-4B67B4?style=flat-square&logo=android&logoColor=white&labelColor=2B3245"></a>
  <a href="https://nodejs.org"><img alt="Node v22+" src="https://img.shields.io/badge/Node-v22%2B-4B67B4?style=flat-square&logo=node.js&logoColor=white&labelColor=2B3245"></a>
  <a href="./LICENSE"><img alt="License Apache-2.0" src="https://img.shields.io/badge/License-Apache--2.0-4B67B4?style=flat-square&labelColor=2B3245"></a>
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases"><img alt="Version" src="https://img.shields.io/github/v/release/msz-legend/dsh-mobile-agent?style=flat-square&color=4B67B4&labelColor=2B3245"></a>
</p>

<p align="center">
  <sub>This project is a <b>plugin for DSH Desktop</b>, not a standalone App: the DSH Desktop web UI only listens on <code>127.0.0.1</code>, which a phone cannot reach. The plugin builds an <b>edge gateway</b> between the PC and the phone — the phone still loads the very same desktop web UI (same-origin WebSocket, same-origin RPC, streaming output reused verbatim), zero feature gap, no second frontend to maintain. On top of that, the Agent gains the ability to operate the phone.</sub>
</p>

<br>

<a id="download"></a>
<h3 align="center">Download the Android APP</h3>

<p align="center">Get the latest APK from GitHub Releases (Android 10+).</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases/latest"><img alt="Download from GitHub Releases" src="https://img.shields.io/badge/GitHub%20Releases-Download%20APK-4B67B4?style=for-the-badge&logo=github&logoColor=white&labelColor=2B3245"></a>
</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/msz-legend/dsh-mobile-agent?style=flat-square&logo=github&label=Star&color=4B67B4&labelColor=2B3245"></a>
</p>

<p align="center">
  <sub>The APK is signed with this project's own key and is not a Google Play listing; older versions live in <a href="https://github.com/msz-legend/dsh-mobile-agent/releases">Releases</a>. The plugin (npm) and the APP (GitHub Releases) are released independently — their version numbers do not need to match.</sub>
</p>

<br>

## What it can do

DSH Mobile Agent has two parts: the edge-gateway plugin on the PC (this repo) and the Android APP. What runs on the phone is the APP's accessibility service and foreground connection service; model requests are still served by the model provider you configure in DSH Desktop.

- **Agent operates the phone**: 17 atomic capabilities (tap / input text / swipe / launch app / back / home / recents / wait for UI / read UI tree / screenshot / observe / device state / brightness / volume / call / SMS / list collection) run through the Android accessibility service. On the PC side the Agent gets 15 first-class atomic tools (`phone_tap` … `phone_show_notification`), plus `phone_flow` / `phone_profile` / `phone_learn` / `app_memory` / `skill_run` / `vision_locate` and the compatibility aliases `phone_control` / `run_plan`; `agent_route` picks a worker before delegation.
- **One approval, many steps**: `phone_flow` takes a plan containing only `intent` / `steps` / `on_failure` / `max_steps` (no control flow) and runs it end to end under a single approval — 32 steps by default, hard cap 64; high-risk capabilities never enter any flow.
- **App self-learning (AppMemory)**: record a demonstration → VerifyLoop verifies each step with host-side evidence (UI tree, system state, screenshot) → the verified recipe replays deterministically for the same App and page (dispatched straight via `skill_run`, without the model). Custom-drawn UIs / games / WebViews fall back to visual grounding, recognized by the vision model referenced by the current session; screen perception supports local OCR and Set-of-Marks annotation (optional).
- **Agent routing table**: before delegating a subtask, `agent_route` picks the worker by task keywords. Factory roster: DSH built-in subagent · Claude Code · Codex · OpenCode · pi · Hermes; edited visually on the desktop settings page and persisted to `<storeDir>/agent-router.json`. The table only stores "how to reach" notes — no credentials, and the plugin never runs the CLI itself.
- **Session-level phone mode**: the switch beside the composer affects only the current session — phone tools are appended and the approval countdown drops to 15 seconds. State persists to `<storeDir>/phone-mode.json`, both ends sync over SSE, and subagents do not inherit it.
- **Personal agent**: a persistent event-driven automation layer separate from session-level phone mode. Android notification / screen / battery and network events go through a durable on-device Outbox into a local SQLite event store, where rules v2 trigger notifications, single-turn model tasks, deterministic workflows or controlled tool actions; new rules default to shadow mode, automation grants are explicit, write actions are fail-closed behind approval, and every step leaves an audit trail and memory. See "Personal agent" below.
- **Reach it anywhere**: main public (Cloudflare quick / named tunnel), backup public (SakuraFrp TCP + automatic HTTPS), Tailscale and LAN fail over in order; Wi-Fi ↔ cellular handover completes in seconds, and the PC broadcasts address changes proactively; QUIC throttling degrades to http2 automatically, and a wedged health monitor restarts itself.
- **Notifications, delivered**: approval requests, session completion and clarification needs are pushed straight to the paired APP's system notification bar over the control channel; tapping a notification opens the matching session. No third-party push service to configure.

Current boundaries: calling and SMS exist only on the APP side — there are no PC tools for them, and they never enter auto-allow or flow execution; sensitive pages (payment / password / contacts) are excluded from learning — no screenshots, no disk writes, no AppMemory; phone mode applies to the current session only, and subagents do not inherit it.

## Screenshots

<p align="center">
  <img src="docs/screenshots/01-home.png" width="170" alt="Mobile home">
  <img src="docs/screenshots/06-m-pairing.png" width="170" alt="Scan-to-pair">
  <img src="docs/screenshots/07-m-streaming.png" width="170" alt="Streaming on the phone">
  <img src="docs/screenshots/08-m-approval.png" width="170" alt="Approval card on the phone">
</p>

<p align="center">
  <img src="docs/screenshots/09-desktop-bridge-settings.png" width="480" alt="Desktop settings: pairing code and device management">
</p>

## Connection reliability (current state)

Connectivity is where this project keeps investing: the phone must stay reachable, and it must heal itself. Below is the current state of the connection layer, measured on real devices (OPPO / Huawei, 2026-12; full matrix in [docs/reconnect-test-matrix.md](./docs/reconnect-test-matrix.md)).

- **Four channels, auto-selected**: LAN, primary public (Cloudflare named / quick tunnel), backup public (SakuraFrp), Tailscale. The phone scans and ranks by reachability on connect and on failure — no manual intervention.
- **Accounted failover**: within one fault episode every tried channel is recorded and skipped, so reachable ones (LAN / Tailscale IP) can no longer be starved by ping-pong between unreachable ones; after recovery the current channel is kept — no flip-flop.
- **Network changes handled in seconds**: Wi-Fi ↔ cellular, VPN up/down and similar system events trigger immediate reconnects instead of waiting for a heartbeat timeout.
- **Hot resume stays put**: background freezes, screen-off network blips and channel failovers no longer force a full page reload on resume — the page keeps its session. Only a truly dead socket triggers an immediate foreground probe that reconnects in one shot; the WebView renderer is pinned to the host process priority (Android 11+), eliminating "process alive, page reclaimed".
- **Tunnel watchdog**: a stopped cloudflared service is restarted within ≤60s; failure/recovery notifications go through a reliable queue — buffered while offline, flushed on reconnect, deduplicated by notification id.
- **Inbound firewall guard**: the settings page detects and removes silently-added inbound block rules on the service port (a regression scenario from a real incident).
- **Measured reconnect times**: LAN 1–2s; cellular cold start to public 3.2s; tunnel service killed → reachable channel in 7.6s, reliable notification delivered within 20s; inbound block → public migration in 44s with a single switch and no storm; phone-side Tailscale down/up 1–2s.
- **Known limits**: aggressive Chinese ROMs kill the APP and Tailscale (signal 9 observed on ColorOS) — add both to the battery whitelist, the APP ships a guidance banner; Tailscale MagicDNS names do not resolve on cellular (IP direct-connect covers it); the status-bar text can lag briefly after process death — trust the server-side state.

## Install

Requirements: Node.js ≥ 22 and DSH Desktop ≥ 0.2.3 on the PC; Android 10 or newer on the phone. The public-tunnel tools (cloudflared / frpc / Tailscale) and the Android build toolchain (JDK 21 + Android SDK 35) are optional — prepare them as needed.

1. **Install the plugin**: pick one route, then restart DSH Desktop —

   From npm (prebuilt, no build approval needed — recommended):

   ```sh
   dsh plugin --profile desktop add dsh-mobile-agent
   ```

   pnpm's `minimumReleaseAge` skips a version younger than 24 hours; to install one right away add `minimumReleaseAgeExclude: dsh-mobile-agent@<version>` to the profile's `pnpm-workspace.yaml`.

   From source: install the runtime dependencies first, then register the plugin directory —

   ```sh
   node scripts/install-deps.mjs              # on Windows you can double-click scripts\install-deps.bat
   node scripts/install-deps.mjs --check-only # check only, no changes
   ```

   ```text
   plugin_manager action=install_bundle target=<absolute path of this repo>
   ```

   The `plugin_manager` line above is a tool call you ask the Agent to run inside a DSH Desktop conversation — not a terminal command.

   Runtime needs only `ws`, `qrcode` and `yaml`; the plugin hooks into the host by appending one line via `cordis.patch.yml` and never overwrites existing config. After the restart the edge gateway starts automatically (default `tunnelEnabled: false`, LAN first).

2. **Get the binding password**: desktop **Settings → DSH Mobile Agent**, where you can copy or regenerate it.
3. **Connect the phone**: open the access URL in the phone browser and enter the binding password — paired for the long term, no repeated login; or install the APP above and tap "Scan to connect" in its settings to scan the `dshmobile://pair/` QR generated by the desktop. On first run the APP asks for informed consent, and you must **manually enable the accessibility service** (the system does not allow apps to enable it programmatically).

## Configuration

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-agent'
  config:
    enabled: true
    edgeHost: '127.0.0.1'        # 'auto' picks LAN + loopback
    edgePort: 8787
    publicBase: ''               # main public URL; empty = auto-detect
    backupPublicBase: ''         # backup public URL (SakuraFrp / TCP + auto HTTPS)
    tunnelEnabled: false
    tunnelMode: 'quick'          # quick | token | sakura
    enableLan: true
    maxDevices: 5                # 1 APP + 3 Web
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true   # drops to 5s in phone-mode sessions
    storeDir: ''                 # default ~/.dsh/dsh-mobile-bridge
```

`id` is the plugin identity (route prefix and state directory follow it) — do not change it on upgrade. `name` is the package that gets loaded: `dsh-mobile-agent` when installed from npm.

### Choosing `publicBase`

`publicBase` is the entry point to **your own** computer, not a public relay. Example domains only illustrate the format — always replace them with your own.

| Scenario | `tunnelMode` | Example `publicBase` | Notes |
| --- | --- | --- | --- |
| Same Wi-Fi / local | `quick` (tunnel optional) | `''` | Empty = auto-detect LAN/loopback |
| Temporary public access | `quick` | `''` | Read the random `*.trycloudflare.com` address from the settings page |
| Fixed domain | `token` | `https://dsh.example.com` | Your own Cloudflare named tunnel; `tunnelToken` stays local |
| Tailscale private network | — | `https://<machine>.<tailnet>.ts.net` | Fixed address on your own tailnet |
| SakuraFrp main channel (legacy) | `sakura` | `''` or your own domain | Empty = auto-detect the node address |
| Standalone frpc backup channel (recommended) | — | `https://<your-subdomain>:<remote-port>` | Put it in `backupPublicBase`; frpc runs on its own |

### Backup public channel (SakuraFrp + frpc + automatic HTTPS)

A fallback for when the main public channel is unreachable. Recommended: **TCP tunnel + automatic HTTPS + free `*.nyat.app` subdomain** — no ICP filing required, and the phone gets standard HTTPS/WSS.

1. **Create the tunnel**: on https://www.natfrp.com/tunnel/ create a TCP tunnel (do not pick an HTTP website tunnel), local address `127.0.0.1`, port `8787`, leave the remote port blank so the system assigns one, and set automatic HTTPS to "Auto".
2. **Bind the subdomain**: apply for a hash prefix at https://www.natfrp.com/tunnel/domain/ and bind it to that tunnel; you get an address like `https://api.<your-hash-prefix>.nyat.app:<remote-port>`.
3. **Run frpc locally**: download it from https://www.natfrp.com/tunnel/download and run it with your panel access key:

   ```powershell
   & "C:\path\to\frpc.exe" -f "<your access key>:<your tunnel ID>" --disable_log_color -n
   ```

   frpc is a standalone process and does not start with Desktop; start it again after a reboot.

4. **Publish the address**: set `backupPublicBase` in the config, or call it from a DSH-web same-origin signed-in environment:

   ```sh
   POST /plugins/dsh-mobile-bridge/backup-public/pin
   Content-Type: application/json

   {"backupPublicBase":"https://<your-subdomain>:<remote-port>"}
   ```

5. **Verify**: `GET /plugins/dsh-mobile-bridge/backup-public.json` should report `reachable: true`; `GET /plugins/dsh-mobile-bridge/channels.json` should list `public-backup`; the APP top bar lets you switch to "Backup public" manually.

> Never configure someone else's domain as your default: pointing at their instance means the phone cannot pair (you don't have their binding password); if they share the password, you are handing over owner-level control.

### Agent routing table

Edit it visually on the desktop under **Settings → DSH Mobile Agent → Agent routing table (pick a worker before delegation)**; it persists to `<storeDir>/agent-router.json`. Before delegating, the session Agent queries `agent_route`: rules pick the first choice by task keywords, fall back to the backup when the first is disabled, and unmatched tasks go to the default.

- **Factory roster**: DSH built-in subagent · Claude Code · Codex · OpenCode · pi · Hermes · Cospan (one dispatch entry across harnesses via `cospan ask --to <target>`).
- **Extend**: add an Agent with a name, how to reach it (`builtin` / `cli` / `custom`), notes and keywords; then configure keyword → first/backup rules. Supports enable/disable, deletion, test routing and factory reset.
- **Effect**: once saved, the next `agent_route` query reads the new table. The table only stores "how to reach" notes (e.g. `claude -p "{task}"`), no credentials; the plugin only advises and never runs the CLI itself.

### Approval notifications

Approval requests / session completion / clarification needs are pushed **straight to the Android APP**'s system notification bar over the control channel; tap a notification to open the matching session. No third-party service involved.

> Since v0.8.2 the external push integrations (ntfy / Bark / WeCom / Feishu / DingTalk / Webhook) have been removed.

## Personal agent

The personal agent is a local always-on pipeline that starts with the plugin (event -> persistence -> rules -> authorization -> model / tools -> audit -> memory), independent of in-session operations under phone mode. New rules default to shadow mode: they record decisions without side effects. Real automation requires an explicit automation grant for the tool and risk level, and write actions always fail closed behind approval.

- **On the phone**: enable "Notification access" and the accessibility service in system settings, and add the APP to the battery whitelist. Notification bodies are metadata-only by default; full bodies are kept only for allowlisted packages (default `com.coloros.alarmclock,com.dsh.mobilebridge`). The APP's native "Personal agent" page shows notification access and WebSocket status and lets you approve or cancel runs. Events are queued in a durable Outbox, cleared on ACK and re-sent after reconnect.
- **Admin console**: on the PC open `http://127.0.0.1:<DSH Web port>/plugins/dsh-mobile-bridge/personal-agent/` (loopback only; neither the page nor the `/personal-agent/*` JSON endpoints are exposed externally). It manages rules and version rollback, dry-run previews and event replay, pending approvals and inbox, memory, skills, the run timeline, cost and diagnostics exports, and the kill switch.
- **Data and retention**: events, decisions, runs and memory live in `<storeDir>/personal-agent.sqlite`; oversized model outputs are written to `<storeDir>/artifacts`. Events and finished runs are kept for 14 days by default, Episode memory for 90 days, and the event table is capped at 50000 rows. Connector credentials can use an AES-256-GCM encrypted vault (scrypt-derived key, passphrase injected via environment variable).
- **Connectors**: inbound webhook (HMAC verified, loopback-only route), outbound public HTTPS webhook, read-only HTTPS GET polling, ICS calendar polling, read-only IMAP email (headers only; bodies and attachments never hit disk), Telegram read-only inbound (outbound off by default), and MCP stdio servers when configured.
- **Safety boundary**: untrusted body text in rule templates and model context is escaped; a global rate limit and event debounce suppress storms; high-risk actions still follow the existing approval blacklist and are never auto-approved. Rule-driven automation is separate from session-level phone mode, and subtasks do not inherit session permissions.

Common environment variables (full list in [docs/design/IMPLEMENTATION-STATUS-PERSONAL-AGENT.md](./docs/design/IMPLEMENTATION-STATUS-PERSONAL-AGENT.md)):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DSH_PERSONAL_AGENT_CONTENT_PACKAGES` | `com.coloros.alarmclock,com.dsh.mobilebridge` | Package allowlist for retaining notification bodies |
| `DSH_PERSONAL_AGENT_WEBHOOK_SECRET` | empty | HMAC secret for the inbound webhook; empty disables it |
| `DSH_PERSONAL_AGENT_SECRETS_VAULT` | empty | AES-256-GCM credential vault path; passphrase in `DSH_PERSONAL_AGENT_SECRETS_PASSPHRASE` |
| `DSH_PERSONAL_AGENT_RATE_LIMIT_PER_MINUTE` | 60 | Global rate limit for rule actions (0 disables) |
| `DSH_PERSONAL_AGENT_DEBOUNCE_WINDOW_MS` | 0 | Debounce window for burst events (ms) |
| `DSH_PERSONAL_AGENT_QUIET_HOURS` | empty | Quiet hours `HH:MM-HH:MM`, mutes phone pushes only |

## Data & permissions

- **Sent to the model**: with phone mode on, the on-screen text and screenshots the task needs go to the model referenced by the current session; visual grounding uses the session's vision model, with no external image-recognition gateway.
- **Kept local**: tokens, the binding password and tunnel tokens live only in local `0600` files, never in the repo; visual-grounding screenshots are stored as DSH attachments, never concatenated into prompt text; sensitive pages (payment / password / contacts) are never screenshotted, written to disk, or fed into AppMemory.
- **Device quota**: 1 APP + 3 Web devices, 5 in total; revoke old devices on the desktop first when exceeded.
- **Host route admission**: every HTTP route the plugin registers declares its admission tier per path (DSH ≥ 0.2.3 `webServer.register({ auth })`) — only the pairing entry `/pair*` and the PWA manifest / icons may be reached anonymously, everything else is `required`; the finer device-token and loopback checks stay in the gateway and the router.

## Risks & disclaimer

- **A paired device has owner-equivalent rights**: public exposure ≈ a remote shell — pair only your own devices.
- **Protections**: device-token gate → binding password → per-IP rate-limit breaker → mandatory approval (fail-closed). These confirmations and blocks cannot guarantee the elimination of every risk.
- **High-risk actions are never auto-approved**: unlock / shutdown / factory reset / wipe / payment / delete / call / SMS sit on a two-layer blacklist — not even the 15-second auto-allow phone mode crosses it, and they never enter flows or learning.
- **Mind the entry point**: never point the default entry at someone else's domain; never configure a plaintext `http://` public address, or device tokens may leak.
- **Protect yourself first**: back up important data and don't leave the Agent unattended on irreversible tasks. This software is provided "as is", with no warranty; liability limits are in [LICENSE](./LICENSE).

## FAQ

<details>
<summary><b>Cloudflare error after a restart?</b></summary>
<br>

The quick-tunnel address changed — trycloudflare quick-tunnel addresses are re-assigned on every restart. For a fixed entry, switch to a Cloudflare named tunnel or Tailscale.

</details>

<details>
<summary><b>SakuraFrp asks for an ICP filing for HTTP tunnels?</b></summary>
<br>

Use a TCP tunnel + automatic HTTPS + a free <code>*.nyat.app</code> subdomain — no filing needed. See the backup-channel steps above.

</details>

<details>
<summary><b>Backup public reports reachable=false?</b></summary>
<br>

Confirm the frpc process is alive and its log shows the tunnel started; the public domain should return the DSH page or a 401. Then re-publish <code>backupPublicBase</code>.

</details>

<details>
<summary><b>Cannot connect?</b></summary>
<br>

Check edge 8787 is reachable, the channel address is correct, and pairing is done; on the phone, check the accessibility service is on. If it still fails, run [scripts/repair-connection.ps1](./scripts/repair-connection.ps1) (usage in [docs/repair-connection.md](./docs/repair-connection.md)); the full troubleshooting matrix is in [docs/reconnect-test-matrix.md](./docs/reconnect-test-matrix.md).

</details>

<details>
<summary><b>Blocked by a firewall / third-party security software?</b></summary>
<br>

Some security tools silently add inbound block rules on the service port, which suddenly breaks the phone connection. The settings page's "inbound firewall guard" detects and removes such rules in one click (see Connection reliability above); if no such rule is found, continue with the "Cannot connect?" steps.

</details>

<details>
<summary><b>APP build fails?</b></summary>
<br>

Confirm JDK 21 + Android SDK 35 and <code>ANDROID_HOME</code>, then <code>cd android && ./gradlew assembleDebug</code>.

</details>

<details>
<summary><b>Vision grounding reports "model does not support images"?</b></summary>
<br>

Switch the session to a model with image input.

</details>

<details>
<summary><b>Can't teach an app?</b></summary>
<br>

Sensitive pages (payment / password / contacts) are deliberately excluded from learning — expected behavior, not bypassable via configuration.

</details>

<details>
<summary><b>Desktop and APP phone-mode switch out of sync?</b></summary>
<br>

Make sure both ends are on the same DSH instance and session; state is pushed via SSE immediately, with 15-second polling as a fallback.

</details>

<details>
<summary><b>Does the switch survive a restart?</b></summary>
<br>

Yes. The session switch is persisted; a different session gets its own independent switch, and subagents don't inherit.

</details>

<details>
<summary><b>Tapping "App auto-learning" does nothing?</b></summary>
<br>

Expand the settings panel in the sidebar first; on narrow screens the settings entry is folded into the sidebar.

</details>

<details>
<summary><b>Why are personal-agent notification bodies missing?</b></summary>
<br>

Only metadata is reported by default. Add the package to the <code>DSH_PERSONAL_AGENT_CONTENT_PACKAGES</code> allowlist if a rule needs the body; sensitive pages (payment / password / contacts) are still never written to disk or injected into model context.

</details>

<details>
<summary><b>Can't open the personal-agent admin console?</b></summary>
<br>

It listens on <code>127.0.0.1</code> only. Open <code>http://127.0.0.1:&lt;DSH Web port&gt;/plugins/dsh-mobile-bridge/personal-agent/</code> in a browser on the PC; on the phone use the APP's native "Personal agent" page instead.

</details>

## Build from source

The minimal developer guide lives in [DEVELOPMENT.md](./DEVELOPMENT.md): environment & dependencies, plugin loading & debugging, running tests, directory layout and commit checks.

Building the Android APP needs JDK 21 and Android SDK 35:

```sh
cd android && ./gradlew assembleDebug
```

## Layout

| Path | Contents |
| --- | --- |
| `index.js` | plugin entry: edge gateway, phone mode, tool registration and default config |
| `lib/` | channel failover, approval bridge, perception (UI tree / OCR / Set-of-Marks), AppMemory, the agent routing table, personal agent (rules / scheduler / executor / connectors) and more |
| `android/` | Android APP (Kotlin): accessibility service, foreground connection service, notification event service, native personal-agent page and reliable Outbox |
| `locale/` | phone binding page strings |
| `scripts/` | helper scripts: dependency install, connection repair, … |
| `test/` | unit & integration tests |
| `docs/` | design docs, the personal-agent MVP and implementation status, release materials and screenshots |

## Contributing

File issues and improvement suggestions in [Issues](https://github.com/msz-legend/dsh-mobile-agent/issues); before changing code, read [DEVELOPMENT.md](./DEVELOPMENT.md) and [NOTICE](./NOTICE).

## License

This project is licensed under the **Apache License 2.0** (SPDX: `Apache-2.0`; see [LICENSE](./LICENSE) and [NOTICE](./NOTICE)). You may use, modify and distribute it, including commercially; redistributions must retain the license and NOTICE, and modified files must carry change notices.

<br>

<p align="center">
  <b>Teach your AI to operate your phone — not just to chat.</b> ⭐ <a href="https://github.com/msz-legend/dsh-mobile-agent">Give it a Star</a>
</p>

<p align="center">
  <sub>Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-agent></sub>
</p>
