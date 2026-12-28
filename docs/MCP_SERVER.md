# Nod MCP Server

Nod exposes an owner-authenticated **Model Context Protocol (MCP)** server (`/api/mcp`) and an **HTTP JSON API** (`/api/instinct/*`) so any external cloud or local AI agent (such as **Muse**, **Instinct**, Gemini CLI, Claude Code, Cursor, or Codex) can act as the brain driving Nod directly — managing local files safely without arbitrary shell commands, controlling desktop apps and your native browser, and exchanging two-way chat messages inside Nod without needing an LLM API key inside Nod.

> **Privacy & Disclaimer:** Nod +MCP is 100% local and collects **zero telemetry, analytics, or conversation traces** (see [`PRIVACY.md`](../PRIVACY.md)). Any external agent you connect operates under its own privacy policy and terms of service; we are not responsible for how third-party agents process or store data sent to them.

## Authentication & Live Token Rotation

- **Bearer-only auth:** All `/api/mcp` and `/api/instinct/*` requests authenticate via `Authorization: Bearer <TOKEN>`. Path-token URLs (`/api/instinct/{token}/*`) are disabled and return `{"ok":false,"error":"token_in_path_deprecated"}`.
- **Per-agent tokens with zero-downtime rotation:** Issue and rotate dedicated tokens per agent profile (`GET /api/mcp/agent-tokens`, `POST /api/mcp/agent-tokens/rotate`) stored in `<dataRoot>/mcp-agent-tokens.json` (`mode 0600`). Rotation keeps the previous token valid during a configurable grace window (10 minutes default) so active connections do not drop.
- **Global fallback token:** `NOD_MCP_TOKEN_FILE` (or `<dataRoot>/mcp-token`, `mode 0600`) → `NOD_MCP_TOKEN` environment variable. Rotate via **Settings → MCP Agent** (`POST /api/mcp/rotate-token`).
- Tokens are never written to `/log` or notification bodies.

## Fixed-URL Named Tunnel vs Quick Tunnel

By default, `Nod.app` starts an automatic `cloudflared` quick tunnel (`trycloudflare.com`). For a **permanent fixed URL** that never changes across restarts:

1. Create a free Cloudflare Zero Trust Tunnel pointing to `http://127.0.0.1:4310`.
2. In **Settings → MCP Agent**, set:
   - **Fixed public URL**: e.g. `https://nod.yourdomain.com/api/mcp`
   - **Cloudflare Named Tunnel token**: paste the tunnel token (stored locally in `<profile>/mcp-tunnel-token` with `mode 0600`, or set `NOD_MCP_TUNNEL_TOKEN`).
3. `Nod.app` automatically switches to `cloudflared tunnel --no-autoupdate run --token <token>` and permits your configured hostname on `/api/mcp` and `/api/instinct/*`.

## Automatic New-Message Notifications (Email or iMessage)

In **Settings → MCP Agent**, enable **Notify agent on new Nod chat message** and choose:

- **Email (`Mail.app`)**: sends a text-only email (no attachments, grouped with a 5-minute cooldown window) via macOS `Mail.app` with `[Nod Chat] <text>`, timestamp, the live base URL, `/messages`, and `/reply?text=<URL_ENCODED_REPLY>`. Delivery failures never block chat and are logged in `/log`.
- **iMessage (`Messages.app`)**: forwards the same payload via macOS `Messages.app`.

Settings are stored locally in `<profile>/mcp-relay.json` (`mode 0600`) and never committed to git.

## Floating Agent HUD, Exclusive Control & Standby Lifecycle

- `Nod.app` displays a discreet, draggable, always-on-top **Agent HUD** showing whichever agent is currently active (e.g. `Instinct`, `Muse`, or `En pausa`).
- **Exclusive active-agent lock**: only the agent selected in the HUD can invoke control actions (`/computer`, `/browser`, `/file`, `/exec`, `/reply`, `/send` and their MCP tool counterparts). Any other connected agent receives a clean refusal until selected.
- **Auto-registration**: any external agent that completes a connection test (`initialize` `clientInfo.name`, `X-Agent-Name`, or `/api/instinct/*`) automatically appears in the HUD dropdown marked `Conectado ✓`.
- **Standby on close / picker on startup**: quitting `Nod.app` puts all agents in standby (`connected: false`) and sends `Evento: nod_cerrado` to the previously active agent (if it has an email/iMessage contact). Re-opening `Nod.app` starts in standby and opens the HUD picker so the owner chooses which agent to wake up.

## Exposed MCP Tools (17)

| Tool                      | Description                                                                                                                                                                                                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nod_status`              | Returns active thread ID, `activeController` (HUD-selected agent, `alive`/`presence`, and profiles), capabilities (`browserAudioToSystemSpeakers: false`, `openNativeBrowser: true`), active turns, pending approvals, and bots.                                                         |
| `nod_heartbeat`           | Reports active controller presence for the 60-second heartbeat window.                                                                                                                                                                                                                   |
| `nod_list_agents`         | Lists all active Nod agent conversations (`"nod"` + custom bots), each with its own isolated `threadId`, stable `agentId`, `agentName`, and `lastMessage`.                                                                                                                               |
| `nod_get_messages`        | Reads recent messages for a specific `agentId` (isolated by default, includes monotonic `seq`, `status`, and `claimedBy`).                                                                                                                                                               |
| `nod_wait_message`        | Atomic long-poll waiting up to `timeoutSec` (default 25s) supporting `afterSeq` and `after=<messageId>`. Claims messages atomically per controller and terminates immediately on controller switch.                                                                                      |
| `nod_post_reply`          | Idempotent assistant reply into `agentId` — deduplicated by `(agentId, replyToMessageId)`. New replies return `ok: true, published: true`; duplicates keep `ok: true` with `deduplicated: true, published: false, alreadyAnswered: true, reason: "already_answered", textDiscarded: true | false`and the existing`messageId`(clients should inspect`deduplicated`/`published`, not only `ok`). |
| `nod_local_file`          | Shell-free file operations (`mkdir`, `list`, `read`, `write`, `delete`) inside allowed user folders; deleting or overwriting existing files creates a pending approval.                                                                                                                  |
| `nod_computer`            | Direct macOS Computer Use (`permissions`, `apps`, `windows`, `open`, `activate`, `snapshot`, `find`, `screenshot`, `move`, `hover`, `press`, `click`, `scroll`, `focus`, `select`, `set_value`, `type`, `key`, `open_native_browser`).                                                   |
| `nod_browser`             | Direct control of Nod's Chromium browser (`open`, `snapshot` + `offset`, `click` by `ref`/`selector`/`x,y`, `fill`, `type`, `press`, `scroll`, `select`, `evaluate`, `wait`, `screenshot`, `open_native_browser`).                                                                       |
| `nod_open_native_browser` | Opens an `http`/`https` URL directly in the host's native browser so media plays through system speakers.                                                                                                                                                                                |
| `nod_workspace_exec`      | Executes shell commands inside Nod's Linux workspace sandbox.                                                                                                                                                                                                                            |
| `nod_send_instruction`    | Sends an instruction through Nod's internal LLM pipeline (requires `llmReady: true`).                                                                                                                                                                                                    |
| `nod_get_turn`            | Fetches current status, assistant replies, and pending approvals for a `turnId`.                                                                                                                                                                                                         |
| `nod_list_approvals`      | Lists pending action confirmations (including control approvals for file delete/overwrite, email, and payments).                                                                                                                                                                         |
| `nod_respond_approval`    | Approves or declines a pending confirmation by `approvalId` (executes deferred control actions upon approval).                                                                                                                                                                           |
| `nod_stop`                | Stops running or queued turns.                                                                                                                                                                                                                                                           |
| `nod_list_tasks`          | Lists tasks tracked in Nod's active thread.                                                                                                                                                                                                                                              |

### Shell execution policy (`/exec`)

- `mkdir`, `mv`, `cp`, `rm`, and `ls` run directly inside the allowed folders (`Desktop`, `Documents`, `Downloads`, `Pictures`).
- Every other command — a different verb, shell operators, or multiple lines — creates a control approval with `action: "shell_command"`, a human-readable title and detail, and `args.cmd`. The command runs only when the owner approves it in the floating HUD, and the approval is tied to the controller that requested it.
- **Owner autonomy marker:** if `~/Documents/.instinct-shell-allow` exists and contains `yes`, commands run without per-command approval and each one is appended to `~/Documents/instinct-shell.log` with a timestamp. Removing the file restores approval mode. Off by default.

Control approvals are bound to the controller that requested them: switching or disconnecting the active controller invalidates pending control approvals, resolving re-verifies the active controller before executing, and each approval can be resolved only once, so a repeated or concurrent approve never executes the action twice.

## Real-Time WebSocket, Dual Streaming, Interruption & Attachments

- **Persistent WebSocket per session:**
  - Agents: `ws(s)://<host>/api/instinct/ws` with `Authorization: Bearer <token>` and `X-Agent-Name: <name>` (one active socket per agent profile; reconnect with backoff; `{"type":"ping"}` heartbeat every 20s → `{"type":"pong"}`).
  - Nod UI & Floating HUD: `ws(s)://<host>/api/chat/ws` (authenticated via desktop token or session cookie; one persistent socket per session with 20s heartbeat and exponential backoff reconnect).
- **Dual streaming routes:**
  - **Streaming route (deltas):** Send `{"type":"delta","streamId","replyToMessageId","delta":"..."}` over `/api/instinct/ws` (or `POST /api/instinct/stream/delta`) to paint live partial text with an `"Escribiendo…"` indicator; finalize with `{"type":"done","streamId","replyToMessageId"}` (or `POST /api/instinct/stream/done`).
  - **Non-streaming route:** If an agent cannot emit partial deltas, Nod shows `"Pensando…"` until the full reply arrives via `{"type":"reply"}`, `POST /api/instinct/reply`, or `nod_post_reply`.
- **Fast interruption (< 1s):** If the user sends a new message while a stream is active, Nod immediately cancels the stream, notifies the agent with `{"type":"interrupt","streamId","replyToMessageId"}`, rejects late deltas with `error: "stream_interrupted"`, marks any partial text with `_(Respuesta interrumpida)_` (rendered with an `"Interrumpido"` badge), and dispatches the new message.
- **Typing state (`user_typing` + `typing_window`):** Exposed in `GET /api/instinct/user-state`, `GET /api/instinct/status`, `nod_user_state`, `nod_status`, and pushed live over WebSocket as `{"type":"user_state","user_typing":true|false,"typing_window":"nod_window"|"floating_hud"|null}`. Turns `true` while typing in the main window or Floating HUD and automatically flips to `false` 2 seconds after the last keystroke.
- **Message origin (all agents):** Every user message carries `origin` (`"nod_window"` | `"floating_hud"`), `windowLabel` (`"ventana_principal"` | `"ventana_flotante"`), and `fromFloatingHud` (`boolean`) across MCP (`nod_get_messages`, `nod_wait_message`), HTTP (`/messages`, `/next`), WebSocket (`/api/instinct/ws`), and relays (`Ventana: ventana_principal` / `ventana_flotante`).
- **Direct authenticated reply with instant WebSocket push:** Any external agent (e.g. Instinct) can call `POST /api/instinct/reply` (or `POST /api/instinct/messages/reply`) directly with its own per-agent credential (`Authorization: Bearer <agent-token>`, issued via `POST /api/mcp/agent-tokens/rotate`) and JSON `{ "text": "...", "replyToMessageId": "<uuid>" }`. Nod persists the reply and pushes it immediately over `/api/chat/ws` to the main window and Floating HUD (`pushedToClients` returned in the response) with zero intermediate relay lag.
- **Photos & Audio attachments readable from outside:** Both the main composer and Floating HUD accept pasted images, attached files, and recorded microphone audio. Every attachment delivered in `/messages`, `/next`, WS `message`, and relays includes its **full external HTTPS URL** (`url`, `downloadUrl`, and `base64Url` = `${url}?format=base64`) alongside `mimeType`, `size`, and `localPath`. External agents read attachments from anywhere with `Authorization: Bearer <token>` via `GET /api/instinct/attachment/:id` (or `/attachments/:id`, raw binary or `?format=base64` JSON) and `GET /api/instinct/attachments`.

## Instinct's Own Credential: Where It Lives and How It Is Delivered

- **Where it is stored:** `<dataRoot>/mcp-agent-tokens.json` (macOS: `~/Library/Application Support/nod/profiles/local/`), `mode 0600`, one record per agent (`agentId: "instinct"`). It is never written to `/log`, relay messages, chat or the repository.
- **How it is delivered (owner action, once):** copy it straight to the clipboard without printing it, then paste it into Instinct's secret store as `NOD_TOKEN` (or the header field of its HTTP tool). Never send it by email, iMessage or chat.
  ```bash
  node -e "const d=JSON.parse(require('fs').readFileSync(process.env.HOME+'/Library/Application Support/nod/profiles/local/mcp-agent-tokens.json','utf8'));process.stdout.write((d.tokens||[]).find(t=>t.agentId==='instinct').current)" | pbcopy
  ```
- **How Instinct uses it:** `POST <public-url>/api/instinct/reply` with `Authorization: Bearer $NOD_TOKEN` and `{ "text", "replyToMessageId" }`. The reply is pushed instantly over `/api/chat/ws` to the main window and the Floating HUD. If Instinct keeps a persistent `wss://<public-url>/api/instinct/ws` connection open, Nod stops forwarding each message by iMessage/email (set `NOD_RELAY_ALWAYS=true` to force the relay anyway).
- **Rotation:** `POST /api/mcp/agent-tokens/rotate` with `{ "agentId": "instinct" }` keeps the previous token valid for a 10-minute grace window, so Instinct's live connection does not drop.

## `/computer`: Waits, Batches, Strict Targets, Stable Refs and Bounds

- **Strict app resolution:** when `app`, `bundle` or `pid` is given for coordinate click, move, hover, scroll, type or key and no running app matches, the call fails with `{ ok:false, error:"app_not_found" }` and **nothing is sent to any window**. When it resolves, the target process is brought to the front and verified before any input; if it cannot be focused the call aborts with `APP_FOCUS_FAILED`.
- **Stable refs:** every element in `snapshot` carries `ref` (`@s12`), `stableId` (`el_…`), `rawRef`, `x`, `y`, `w`, `h`, `center` and `fingerprint`. `ref`/`stableId` survive across snapshots while the element exists; clicking a ref that is no longer in the latest snapshot returns `stale_ref`. `captureMetadata` reports `windowOrigin`, `windowBounds`, `scale` and `coordinateSpace: "screen_points"` (screenshots add `imageWidth` / `imageHeight`).
- **`waitUntil`:** `{ "op":"waitUntil", "app":"Ajedrez", "condition":"appear|disappear|change", "contains":"peon", "timeoutMs":5000, "pollMs":100 }` returns `{ satisfied, elapsedMs, polls, match }` or `wait_timeout`.
- **`batch`:** `{ "op":"batch", "app":"Ajedrez", "ops":[{"op":"click","ref":"@s3"},{"op":"click","ref":"@s9"}], "includeSnapshot":true }` runs up to 25 steps in order, fuses consecutive coordinate/keyboard steps into one native call, stops on the first error (`stopOnError:false` to continue) and returns the per-step results plus `finalState` (a fresh snapshot).

## HTTP JSON API Routes (`POST` for mutations, `GET` legacy deprecated)

See the complete table with JSON response examples in [`README.md`](../README.md#http-get-agent-api-reference).

## Estado de apps y canales desde el puente (2026-12-27)

Dos rutas de solo lectura para que un agente externo pueda auditar las conexiones
sin abrir la app ni tocar la base:

- `GET /api/instinct/app-connections` → `{ok, connections:[{slug, account, active}]}`
- `GET /api/instinct/channels` → `{ok, channels:[{provider, enabled}]}`

Existen porque la base local cambia sin aviso y antes la única forma de saber qué
estaba conectado era leer postgres a mano.

## Aplicar cambios: solo con el build compilado

Copiar archivos dentro de `Nod.app` no funciona: invalida la firma del bundle y
macOS ya no deja abrir la app. El pre-vuelo de tsx pasa y la app muere al
arrancar igual (comprobado dos veces el 27 dic 2026). Por eso
`scripts/apply-engine-changes.sh` queda deshabilitado y solo corre con
`NOD_APPLY_ENGINE_FORCE=1`.

La ruta buena es el build de GitHub Actions: `Package macOS & Verify Windows` >
artifact `nod-arm64.zip`.

Tampoco hay que re-firmar: re-firmar cambia la firma, macOS deja de autorizar la
llave `nod Safe Storage` del llavero y Nod entra en bucle con "could not read its
saved key" (paso el 27 dic 2026 y se perdio la base local). Despues de instalar
hay que volver a elegir el agente en el HUD de Nod.
