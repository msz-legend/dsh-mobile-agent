# DSH Phone Mirror

<p align="center">
  <img src="icon.svg" width="72" alt="DSH Phone Mirror logo" />
</p>

<p align="center">
  <img alt="MIT License" src="https://img.shields.io/badge/license-MIT%20%2B%20attribution-green" />
  <img alt="Node >= 22" src="https://img.shields.io/badge/node-%E2%89%A522-blue" />
  <img alt="DSH >= 0.1.0" src="https://img.shields.io/badge/dsh-%E2%89%A50.1.0-blue" />
</p>

> Reach your local **DSH Desktop** securely from a phone: reuse the exact same desktop Web UI, no second frontend.
> An Android thin client is also included, letting the DSH Agent operate the phone (tap / type / UI tree / screenshot) under **manual approval**.
>
> English | [中文](./README.md) | [日本語](./README.ja.md)

---

## 1. What it is

DSH Desktop's Web UI listens on `127.0.0.1` only, so a phone cannot reach it directly. This plugin inserts an **edge gateway**: the phone still loads the desktop Web UI (same-origin WebSocket / RPC, streaming output untouched), so there is no crippled mobile build and no second frontend. On top of it the plugin provides:

- **Phone browser / PWA access**: bind by entering a password, long-lived sessions; tool approval cards move to the phone (once / always / reject).
- **Android thin client** (`android/`): a lightweight APK receives device-control instructions from the PC-side DSH over WebSocket and executes them via an AccessibilityService; every instruction requires manual approval, with a two-layer blocklist for high-risk actions.
- **AI-control-phone mode**: flipping the 📱 switch in settings makes the Agent prompt route every task through the phone-control channel and shortens the approval countdown to 5 seconds.
- **On-device learning by demonstration**: record → recipe → VerifyLoop → verified recipe, then reuse; visual grounding uses the **model referenced by the current session** — no external recognition gateway.
- **Dual public channels**: Cloudflare named tunnel + Tailscale can both be configured, switched manually in the settings panel, with automatic failover; Wi-Fi ↔ cellular switches trigger immediate reconnect.

## 2. Screenshots

<p align="center">
  <img src="docs/screenshots/cover.png" width="600" alt="Main flow: bind · reuse desktop Web UI · tool approval" />
</p>

<p align="center">
  <sub><b>Phone</b></sub><br/>
  <img src="docs/screenshots/06-m-pairing.png" width="180" alt="Binding password" />
  <img src="docs/screenshots/07-m-streaming.png" width="180" alt="Streaming output" />
  <img src="docs/screenshots/08-m-approval.png" width="180" alt="Tool approval card" />
  <img src="docs/screenshots/mobile-new.png" width="180" alt="Session view" />
</p>

<p align="center">
  <sub><b>Desktop</b></sub><br/>
  <img src="docs/screenshots/09-desktop-bridge-settings.png" width="380" alt="Phone Mirror settings" />
  <img src="docs/screenshots/10-desktop-device-management.png" width="380" alt="Device management" />
</p>

## 3. Installation (out of the box)

### 3.1 Requirements

| Item | Requirement | Purpose |
|---|---|---|
| Node.js | **>= 22** | plugin host runtime |
| DSH Desktop | **>= 0.1.0** | plugin host |
| npm / pnpm | either | dependency install (auto-detected) |
| cloudflared (optional) | any recent version | quick / named public tunnel |
| frpc (optional) | >= 0.51.0-sakura-14 | SakuraFrp free tunnel |
| Tailscale (optional) | official client | private / Funnel channel |
| JDK 21 + Android SDK 35 (optional) | only to build the Android APK | `./gradlew assembleDebug` |

### 3.2 Install dependencies (fallback script)

Only two npm packages are needed at runtime: `ws` and `qrcode`. **From the repository root**, run:

```sh
node scripts/install-deps.mjs
# Windows: scripts\install-deps.bat
```

The script checks the Node version and whether `ws`/`qrcode` are installed, and installs missing ones with the detected package manager. `--check-only` checks without changing files. cloudflared / frpc / Tailscale are only reported, never installed silently. Manual equivalent: `npm install ws qrcode`.

### 3.3 Install the plugin

```
plugin_manager action=install_bundle target=<absolute path to this directory>
```

Then restart Desktop. The edge gateway starts automatically; `tunnelEnabled` defaults to `false`, so LAN / tunnel can be configured next.

### 3.4 Bind a phone

1. Desktop **Settings → Phone Mirror** shows the binding password (copy / regenerate / customize). It is stored only in local `binding.json` (0600), never uploaded or committed.
2. Open the access address on the phone (the desktop shows an address-only QR), enter the binding password — bound immediately, no further login.
3. Android APK: tap "Scan to connect" in settings, scan the `dshmobile://pair/` QR; first use requires accepting the consent text and manually enabling the Accessibility service (the OS forbids programmatic enabling).

## 4. Features

- **Sessions & approvals**: session list, send, streaming, stop, model selection, file preview — all reused from desktop; approvals offer once / always / reject, with fail-closed on timeout and offline.
- **Device management**: `kind` distinguishes app / web; default max 1 APP + 3 Web (global cap 5); revoke one / all, purge history.
- **Multiple access lanes**: SakuraFrp (recommended in mainland China), cloudflared quick / named tunnel, Tailscale (private / Serve / Funnel, overseas users only), LAN direct; two channels can be configured together with manual switching and automatic failover.
- **Mobile data**: Wi-Fi ↔ 4G/5G changes trigger immediate WS + SSE reconnect via `NetworkMonitor`; heartbeat 20s. Works over cellular on HTTPS/WSS.
- **External push for approvals**: ntfy / Bark / WeCom / Feishu / DingTalk / Telegram / generic Webhook, plus task-end notifications.
- **On-device capabilities**: atomic Capabilities + device profile + PlanRouter; screenshots use the system API on API>=30 and MediaProjection authorization on API29.
- **Visual grounding**: `vision_locate` uses the **model referenced by the current session** (via DSH `ctx.llm` / `ctx.attachments`); screenshots are stored as DSH attachments. If the model lacks image input, a clear error asks you to switch models.

## 5. Configuration

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-bridge'
  config:
    enabled: true
    edgeHost: '127.0.0.1'   # 'auto' picks LAN + loopback
    edgePort: 8787
    publicBase: ''          # public address; empty = auto-detect
    tunnelEnabled: false
    tunnelMode: 'quick'     # quick | token | sakura
    enableLan: true
    maxDevices: 5
    maxAppDevices: 1
    maxWebDevices: 3
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true  # drops to 5s when phone mode is on
    taskNotifyEnabled: true
    storeDir: ''            # default ~/.dsh/dsh-mobile-bridge
```

## 6. Security

- A bound device has **owner-level power**; exposing it publicly ≈ a remote shell — bind only your own devices.
- Layers: device-token gate → binding password → per-IP rate limit / circuit breaker → mandatory approval (fail-closed).
- High-risk actions (unlock / shutdown / factory reset / wipe / payment / deletion, etc.) are blocked by a two-layer denylist and never auto-allowed.
- Tokens, passwords and tunnel tokens live only in local 0600 files, never in git. SakuraFrp plaintext HTTP has MITM risk; use an HTTPS/WSS lane for sensitive use.

## 7. FAQ

- **Cloudflare error after restart**: the quick-tunnel address changed; use a fixed entry (named tunnel / Tailscale / SakuraFrp).
- **Cannot connect**: check edge 8787 reachability, the channel address, binding, and whether the Accessibility service is on.
- **APK build fails**: ensure JDK 21 + SDK 35 and `ANDROID_HOME`, then `cd android && ./gradlew assembleDebug`.
- **"Model does not support images"**: switch to a model with image input in the session.

## 8. Layout

```
index.js / client.js        host entry / browser half
lib/                        edge, control plane, approval, pairing, learning, vision bridge
locale/{en,zh}.json         UI text
android/                    Android thin client (Gradle wrapper + Kotlin)
scripts/install-deps.mjs    dependency install / check
test/                       Node unit tests
docs/screenshots/           README screenshots
```

## 9. License

This project uses the **MIT License** (with an additional attribution clause, see [LICENSE](./LICENSE)): any use of this project's code must state, strictly in the referencing party's README, that the code of this library was referenced, together with the project URL; otherwise the project author may demand that the repository be deleted.

---

Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-bridge>
