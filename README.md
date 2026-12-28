# nod-no-apikey — Drive Nod with Muse, Instinct, or any External AI Agent (No API Key)

**Original [n8n-io/nod](https://github.com/n8n-io/nod) requires a pay-per-use LLM API key. `nod-no-apikey` turns Nod into a local execution engine that you can control directly with your existing subscription AI agents (such as Muse or Instinct) over MCP and HTTP — with zero API keys inside Nod.**

> [!NOTE]
> Unofficial community fork of [n8n-io/nod](https://github.com/n8n-io/nod) (Apache-2.0). Not affiliated with, endorsed by, or sponsored by n8n, Meta, Instinct, Apple, Google, Anthropic, OpenAI, or Microsoft. **Nod +MCP collects zero telemetry or user data** (100% local). Any external agent you connect operates under its own privacy policy and terms of service — we are not responsible for how third-party agents handle your data.

🇪🇸 [Leer en español (`README.es.md`)](./README.es.md)

![30-second demo: Nod with the floating Muse HUD](docs/assets/nod-demo.gif)

---

## Why this fork? (Cost Comparison)

Why I built it: in some places in Mexico, Muse Desktop doesn't work / isn't available, so I needed another way to connect my subscription agent to my Mac. I also use Instinct because, in my experience, it's unlimited and free.

Running an autonomous computer-use agent with screenshots, UI snapshots, and multi-step loops consumes tokens rapidly on pay-per-use APIs. If you already pay for a flat-rate subscription agent, `nod-no-apikey` lets you plug your cloud agent directly into your local machine through Nod.

| Dimension                         | Pay-per-use API Key (upstream Nod)                                     | External Subscription Agent (`nod-no-apikey`)                       |
| --------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| **Billing model**                 | Metered per input/output token (vision + retries add up fast)          | Flat monthly subscription you already pay                           |
| **Typical heavy automation cost** | Variable and can scale quickly with screenshots & loops (illustrative) | Predictable fixed subscription                                      |
| **LLM API key inside Nod**        | Required                                                               | **Not required (`llmReady: false` works natively)**                 |
| **Multi-agent switching**         | Single configured model                                                | **Live Floating HUD switcher** between Muse, Instinct, Claude, etc. |
| **Regional availability**         | Depends on API billing                                                 | Works anywhere your cloud agent supports MCP or HTTP                |

---

## One-Command Install (macOS, Linux & Windows)

Everything in **one command** — ensures Node.js 24+ and pnpm 10+, clones/updates the repo, installs dependencies, creates `.env` with a fresh 256-bit `NOD_MCP_TOKEN`, builds the UI, prepares PostgreSQL, and launches **Nod +MCP** directly in **native browser mode** (no 1.7 GB Linux VM!):

**macOS & Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/Erik755/nod-no-apikey/main/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Erik755/nod-no-apikey/main/scripts/install.ps1 | iex
```

If you already cloned the repo locally, run `./scripts/install.sh` (macOS/Linux) or `.\scripts\install.ps1` (Windows). To build a standalone `Nod.app` + `nod-arm64.dmg` without overwriting `/Applications/Nod.app`, run `NOD_BUILD_ONLY=1 ./scripts/install.sh` (also built & verified on macOS + Windows in [`.github/workflows/package-macos.yml`](./.github/workflows/package-macos.yml)).

### First-Time Setup on macOS (Unsigned App & Permissions Order)

Because community builds are ad-hoc signed (not notarized with a paid Apple Developer ID), macOS may warn you on first launch:

1. **If macOS blocks the app ("cannot be opened" / "damaged" / "unverified developer"):**
   - Run once in Terminal:
     ```bash
     xattr -cr /Applications/Nod.app
     ```
   - Or go to **System Settings → Privacy & Security**, scroll to **Security**, and click **Open Anyway** next to **Nod**.
2. **Grant macOS permissions in this exact order on first launch:**
   1. **Keychain (`Nod Safe Storage`):** When macOS prompts _"Nod wants to use your confidential information stored in 'Nod Safe Storage'"_, click **Always Allow** (Nod waits for this click before listening on port `4310`).
   2. **Accessibility:** Open **System Settings → Privacy & Security → Accessibility** and turn **Nod** ON (needed for clicks, keyboard shortcuts, and UI snapshots).
   3. **Screen & System Audio Recording:** Open **System Settings → Privacy & Security → Screen & System Audio Recording** and turn **Nod** ON (needed for window screenshots). macOS may ask to restart Nod — allow it.
   4. **Enable Computer Use inside Nod:** Open **Settings → Computer use** in Nod and turn ON **"Let Nod use apps on this Mac"**.
   5. **Automation (optional Instinct alerts):** If you use Instinct with Mac notifications, click **Send test** once in **Settings → MCP Agent** and click **Allow** for Messages / Mail.
   6. **Preserve permissions across future rebuilds (optional, one-time):** Create a self-signed Code Signing certificate named `Nod Local Dev` in **Keychain Access → Certificate Assistant → Create a Certificate…** (Certificate Type: **Code Signing**). `build-app.mjs` detects it automatically so future rebuilds keep Keychain, Accessibility, and Screen Recording intact. (Without a stable certificate, `install.sh` cleanly resets stale ad-hoc TCC entries on update so you can simply toggle Nod back ON without manually deleting/re-adding it.)

### Connect your agent (Muse, Instinct, Gemini CLI, or Claude Code)

Inside Nod (**Settings → MCP Agent**), pick your agent tab — everything is split into **User Instructions** and a one-click **Copy-paste Agent Prompt** (which also tells your agent to read `macos-navigation` on Mac or `windows-navigation` on Windows before acting):

1. Expose port `4310` over a **private fixed HTTPS URL** with Tailscale. Install Tailscale, sign in, then run (the macOS app does not put `tailscale` on your PATH, so use the full path):
   ```bash
   /Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg 4310
   ```
   The command prints the `https://<machine>.<tailnet>.ts.net` address; paste it in the **Fixed public URL** field. If you lose it, `/Applications/Tailscale.app/Contents/MacOS/Tailscale funnel status` prints it again.
2. **Muse / Gemini CLI / Claude Code (direct MCP — no email or iMessage needed):**
   - Connect directly to `https://your-tailscale-host/api/mcp` (**Streamable HTTP**, `Authorization: Bearer <token>`, `X-Agent-Name: Muse|Gemini|Claude`).
   - **Never put tokens in URL paths** (`/api/instinct/{token}/*` is rejected with `token_in_path_deprecated`).
3. **Instinct (HTTP + wake alerts):**
   - **On macOS:** Nod wakes Instinct via **iMessage** (recommended so your Mail Sent folder stays clean) and/or **Mail**. You **must** enter your iMessage phone/handle and/or email in **Settings → MCP Agent** and click **Send test** — otherwise Instinct won't receive wake alerts.
   - **On Windows:** Apple iMessage and Mail do not exist on Windows. Set optional background Gmail SMTP in `.env` (`NOD_SMTP_USER`, `NOD_SMTP_PASS`, `NOD_SMTP_HOST=smtp.gmail.com`, `NOD_SMTP_PORT=465`) using a dedicated Gmail App Password, or let Instinct poll HTTP `/next` directly.
4. **Activate the agent:** open the floating HUD, pick your agent and press **Activar**. A connected agent that is not activated can read the status but not your messages, so this is the step that turns the chat on. The main window shows **connected** once the agent is live; the first reply can take a minute while the agent reads its instructions and sets itself up.

5. **How the wake notice works:** Nod emails the address you save (on macOS it uses Mail) whenever a message arrives. The generated agent prompt includes an **ALERT RULE**: a message whose subject starts with `[Nod]` means the user is writing in Nod, so the agent should start listening on `/api/instinct/next` right away instead of waiting to be told. Press **Save and send test** once to confirm the notice actually reaches the agent's inbox.

6. **Floating HUD & Mini-Chat:** Click the **💬** button on the always-on-top HUD (visible even over full-screen apps) to read agent questions and reply without switching windows. While you are typing, Nod automatically holds focus-stealing desktop actions so the agent never interrupts you.

---

## Architecture

```mermaid
flowchart LR
  U["Owner (Nod Desktop Chat + Floating HUD)"] --> S["Nod Local Server (:4310)"]
  M["Muse / MCP Client"] -- "POST /api/mcp (Bearer)" --> S
  I["Instinct / HTTP Client"] -- "POST/GET /api/instinct/* (Bearer)" --> S
  S --> L["Exclusive activeController Lock + Atomic Claims"]
  L --> C["Computer Use & Native Browser"]
  L --> B["Chromium Browser Container"]
  L --> F["Safe Local Files + Chunked Uploads"]
  L --> A["Pending Approval Gate"]
```

- **MCP Streamable HTTP + HTTP JSON API:** 19 MCP tools on `/api/mcp` (including built-in skills `nod_list_skills` / `nod_get_skill` with `macos-navigation` for MacBook desktop navigation) and JSON endpoints on `/api/instinct/*` (`POST` with JSON body for mutations; legacy `GET` kept for compatibility with `Deprecation: true` header and flagged in `/log`).
- **Server-side exclusive `activeController` lock:** Only the single agent currently selected in Nod's Floating HUD (`connected: true`) can post replies or execute desktop, browser, or file operations. Calls from any inactive agent return `{ "ok": false, "error": "controller_not_active", "message": "..." }` with zero side effects.
- **Anti-duplicate & real-time long-poll:**
  - `nod_post_reply` / `POST /reply` are idempotent by `(agentId, replyToMessageId)`: newly published replies return `published: true`, while duplicates keep `ok: true` and return `{ "ok": true, "deduplicated": true, "published": false, "alreadyAnswered": true, "reason": "already_answered", "textDiscarded": true|false, "messageId": "..." }` without creating a second message. Clients must check `deduplicated` / `published` (not only `ok`) to know whether their text was newly posted or deduplicated.
  - `nod_wait_message` / `GET /next` perform **atomic server-side message claiming** with **monotonic `seq` / `afterSeq` cursors** and isolated `threadId` per `agentId`.
  - Switching or pausing the active controller immediately terminates open long-polls with the new `activeController` and invalidates prior claims.
- **Presence & heartbeat:** Active controllers report activity via `nod_heartbeat` / `POST /heartbeat` (or any authenticated request). `/status` and `/controller` (authenticated) expose `alive` (`online` / `stale` / `offline`) and controller `history`. Set `NOD_MCP_HEARTBEAT_AUTO_DISCONNECT=true` if you want automatic disconnection after 60 seconds of inactivity.
- **Real-time WebSocket, dual streaming, interruption & media:** One persistent WebSocket per session (`/api/instinct/ws` for agents, `/api/chat/ws` for UI/HUD) with 20 s heartbeat and exponential backoff reconnect. Supports live streaming deltas (`"Escribiendo…"` via WS `delta` or `POST /stream/delta`) and non-streaming agents (`"Pensando…"` until full `reply`), instant interruption (< 1 s) when the owner sends a new message, `user_typing` + `typing_window` (`nod_window` / `floating_hud`, auto-resets to `false` after 2 s), message origin (`origin`, `windowLabel`, `fromFloatingHud`) across all agents, and photo/file/microphone-audio attachments saved locally (`localPath`) + downloadable at `GET /api/instinct/attachment/:id`.
- **Browser audio & native fallback:** `/status` (authenticated) reports `browserAudioToSystemSpeakers: false` for Nod's containerized Chromium browser and provide `open_native_browser(url)` to open URLs in the host's native browser with system speaker audio.

---

## Key Endpoints & MCP Tools

| Capability                         | MCP Tool (`/api/mcp`)                        | HTTP Endpoint (`/api/instinct/*`, Bearer auth)                 |
| ---------------------------------- | -------------------------------------------- | -------------------------------------------------------------- |
| Health (minimal: `ok` + version)   | —                                            | `GET /health`                                                  |
| Status & capabilities              | `nod_status`                                 | `GET /status`                                                  |
| Controller & history               | `nod_status`                                 | `GET /controller`                                              |
| Heartbeat                          | `nod_heartbeat`                              | `POST /heartbeat`                                              |
| Isolated agents/threads            | `nod_list_agents`                            | `GET /agents`                                                  |
| Messages (`seq`, `status`)         | `nod_get_messages`                           | `GET /messages?agentId=nod&limit=20`                           |
| Long-poll (`afterSeq` / `after`)   | `nod_wait_message`                           | `GET /next?agentId=nod&afterSeq=0&timeout=20`                  |
| Idempotent reply                   | `nod_post_reply`                             | `POST /reply` (`{ agentId, replyToMessageId, text }`)          |
| Real-time WebSocket & streaming    | —                                            | `WS /api/instinct/ws`, `POST /stream/start`, `/delta`, `/done` |
| Typing state (`user_typing`, 2 s)  | `nod_user_state`                             | `GET /user-state`, WS `user_state`                             |
| Message attachments (photo/audio)  | `nod_get_messages` (`attachments[]`)         | `GET /attachment/:id`, `localPath`                             |
| Desktop control                    | `nod_computer`                               | `POST /computer`                                               |
| Built-in MacBook & Nod skills      | `nod_list_skills`, `nod_get_skill`           | `GET /skills`, `GET /skill?name=macos-navigation`              |
| Chromium browser                   | `nod_browser`                                | `POST /browser`                                                |
| Native browser (system audio)      | `nod_open_native_browser`                    | `POST /open-native-browser` (`{ url }`)                        |
| Safe local files                   | `nod_local_file`                             | `POST /file`                                                   |
| Chunked uploads (up to 2 MB/chunk) | —                                            | `POST /upload/start`, `/upload/chunk`, `/upload/finish`        |
| Approvals                          | `nod_list_approvals`, `nod_respond_approval` | `GET /approvals`, `POST /approve`                              |
| Audit log (JSON export)            | —                                            | `GET /log?limit=100&download=true`                             |

All errors follow a consistent structured format:

```json
{
  "ok": false,
  "error": "controller_not_active",
  "message": "Another agent is currently controlling this Mac."
}
```

---

## Privacy & Data (Zero Telemetry)

- **Nod +MCP does NOT collect any user information:** All usage analytics (PostHog), surveys, conversation trace uploads, OTLP telemetry exporters, onboarding email webhooks, and external bug-report uploads have been removed/disabled. The desktop renderer enforces a strict Content Security Policy (`connect-src 'self'`), and background update polling is disabled by default.
- **100% local storage:** Your chats, local PostgreSQL database, skills, relay configuration, and `mode 0600` tokens stay exclusively on your own machine.
- **Third-party agent policies are NOT our responsibility:** When you connect an external AI agent (such as **Muse**, **Instinct**, **Gemini**, **Claude**, etc.) or a tunnel/messaging service (such as **Tailscale**, **iMessage/Mail**, or **Gmail SMTP**), that third-party service processes data under **its own privacy policy and terms of service**. `nod-no-apikey` and its maintainers do not control and are not responsible for how external agents collect, store, train on, or share data you send to them.
- See [`PRIVACY.md`](./PRIVACY.md) for the complete privacy policy and local deletion instructions.

---

## Security

- **Bearer-only authentication:** Path-token URLs (`/api/instinct/{token}/*`) are rejected with `token_in_path_deprecated`.
- **Per-agent tokens & zero-downtime rotation:** Issue separate tokens per agent profile (`POST /api/mcp/agent-tokens/rotate`) with a 10-minute grace window so active sessions stay up during rotation. Tokens are never logged or included in notifications.
- **Never expose directly to the public internet:** Keep Nod bound to `127.0.0.1:4310` and tunnel it only through **Tailscale** or a private VPN with HTTPS.
- **Human approval before destructive or sensitive actions:** Deleting or overwriting existing files, `rm` commands, email sends, and payments create a pending approval visible in Nod's UI with exact details and only execute after explicit approval.
- **Auditable log:** Every MCP tool call and HTTP request (agent, route/tool, `agentId`, `replyToMessageId`, result, latency, deduplications, and rejections) is recorded in `/log` with all tokens automatically redacted.

---

## Platform Compatibility (macOS & Windows)

- **macOS — Full compatibility:** Desktop app, Floating Agent HUD, full Computer Use, native browser opening, Chromium browser, safe local files, chunked uploads, approvals, and optional Mail/Messages notifications.
- **Windows — Partial compatibility:**
  - **Works on Windows:** Core server, MCP `/api/mcp`, HTTP `/api/instinct/*`, Bearer & per-agent token auth, exclusive `activeController` lock, isolated agent threads, `afterSeq` long-poll, Chromium browser (`agent-browser-win32-x64.exe`), safe local files, chunked uploads, approvals, `/health`, `/log`, and Windows Electron build scripts (`desktop:windows:build`).
  - **Windows desktop input (implemented, pending real-Windows verification):** coordinate click/move/scroll, typing, and key combos run through PowerShell + `user32`/`SendKeys`; `open_native_browser` and app open/activate use `cmd /c start`. These paths are covered by the Windows CI job (`windows-2025`) for install/build/tests, but interactive desktop input has not yet been verified on a real Windows desktop, so treat it as partial until that check passes.
  - **Exact limitations on Windows today:**
    1. Mail/Messages relay notifications are macOS-only; on Windows the relay returns a clear error — use an email channel instead.
    2. Desktop Accessibility and Screen Recording permission prompts are macOS-specific.
    3. Interactive coordinate input and native-browser opening on Windows are implemented but not yet verified on a real Windows desktop (CI covers install, build, and the MCP test suite).

---

## Verification & Tests

```bash
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm exec tsx --test tests/mcp-server.test.ts
```

Automated tests verify: concurrent `nod_post_reply` deduplication, atomic message claims, exclusive `controller_not_active` rejection without side effects, instant long-poll termination on controller switch, `token_in_path_deprecated` + Bearer auth, per-agent token rotation with grace window, 60s heartbeat timeout & history, `afterSeq` reconnection, isolated agent threads, `POST` mutations + `GET` deprecation, `/health`, 5 MB chunked upload SHA-256 integrity, message lifecycle states, approval gating, redacted audit log export, and `open_native_browser`.

---

## Author

Created and maintained by **Erik**.

- GitHub: [github.com/Erik755](https://github.com/Erik755)

---

## License & Attribution

Licensed under the **Apache License 2.0** — see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).
Upstream project: [n8n-io/nod](https://github.com/n8n-io/nod).
