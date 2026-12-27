---
name: windows-navigation
description: Navigate a Windows PC and complete desktop tasks reliably through Nod - open and focus apps, read windows and UI elements, click, type, scroll, use Windows keyboard shortcuts, manage safe local files, and control the user's real Chrome/Edge browser.
---

# Windows Desktop Navigation & Tasks (Windows 10 / 11)

Use this playbook whenever you are controlling a Windows PC through Nod (`nod_computer`, `nod_browser`, `nod_open_native_browser`, `nod_local_file`, or their `/api/instinct/*` HTTP equivalents). Read this before taking desktop actions so you avoid macOS-only habits.

## 1. Core Observe -> Target -> Act -> Verify Loop

1. **Discover running apps & windows first**: call `computer(op="apps")` to see running processes and `computer(op="windows")` (no `app` or `pid` needed) to see all open windows with their exact titles and PIDs.
2. **Open or focus apps cleanly**:
   - Launch apps by executable or name: `computer(op="open", app="notepad")`, `app="calc"`, `app="explorer"`, `app="msedge"`, or `app="chrome"`.
   - Bring an app to focus with `computer(op="activate", app="...")` before typing or pressing shortcuts.
3. **Inspect before clicking**:
   - Call `computer(op="snapshot", app="...")` when available to inspect UI elements (`@e12`) and labels.
   - Call `computer(op="screenshot", app="...")` to visually verify layout, coordinates, or web pages before clicking.
4. **Act cleanly**:
   - Prefer `ref` clicks (`op="click", ref="@e12"`) when a snapshot provides one; otherwise click exact `(x, y)` screen coordinates (`op="click", x=..., y=...`).
   - Use `op="type"` for text input once the target field has focus.
   - Always use **`ctrl`** (NEVER `cmd`) for standard Windows shortcuts!
5. **Verify every change**: take a fresh `snapshot` or `screenshot` after clicking submit, saving a file, or switching windows.

## 2. Essential Windows Keyboard Shortcuts (`op="key"`)

- **App & window navigation**:
  - `alt+tab`: switch between open applications.
  - `alt+f4`: close current window (use carefully!).
  - `win+d`: show/hide desktop; `win+up`: maximize active window; `win+left` / `win+right`: snap window.
  - `esc`: dismiss menus, popups, or dialogs.
- **Browser navigation (Chrome / Edge / Brave / Firefox)**:
  - `ctrl+l`: focus address bar immediately.
  - `ctrl+t`: new tab; `ctrl+w`: close current tab; `ctrl+shift+t`: reopen closed tab; `ctrl+r` or `f5`: reload.
  - `ctrl+f`: find text on page; `alt+left` / `alt+right`: back / forward.
- **Text & document workflows**:
  - `ctrl+a`, `ctrl+c`, `ctrl+v`, `ctrl+x`, `ctrl+z`, `ctrl+y`: select all, copy, paste, cut, undo, redo.
  - `ctrl+s`: save file; `ctrl+n`: new document/window; `enter`: confirm/submit; `tab` / `shift+tab`: move focus.
- **File Explorer**:
  - `ctrl+l`: focus path bar in File Explorer (type full path like `C:\Users\...\Desktop` and press `enter`).

## 3. Native Browser (No Virtual Machine)

- Nod uses the user's **real Windows browser** (Edge, Chrome, Brave, Firefox) with their real audio and logged-in sessions.
- Open any URL directly via `nod_browser(action="open", url="...")` or `nod_open_native_browser(url="...")` (HTTP: `POST /browser` or `POST /open-native-browser`).
- Interact with the open browser window via `nod_computer` (`screenshot`, `snapshot`, `click`, `type`, `key`, `scroll`).

## 4. Safe Local Files (Prefer Over File Explorer GUI)

- Always prefer direct file tools over clicking inside File Explorer:
  - `nod_local_file` (`op="list" | "read" | "write" | "mkdir" | "delete"`) or `POST /api/instinct/file` inside `Desktop`, `Documents`, `Downloads`, and `Pictures`.
  - Use relative paths with forward slashes (e.g. `Desktop/report.txt`, `Documents/notes.md`).
  - For files larger than 1 MB, use chunked uploads (`/upload/start`, `/upload/chunk`, `/upload/finish`).

## 5. Notifications & Messaging on Windows

- Apple Mail and iMessage do **not** exist on Windows.
- On Windows, agents communicate directly over MCP (`/api/mcp`) or HTTP (`/api/instinct/*`, `/next?timeout=60`), and optional outbound email alerts use background Gmail/SMTP when configured by the user.

## 6. Safety, Human Focus, Real-Time WebSocket & Floating HUD Rules

- **Mandatory reaction rule:** Al recibir un mensaje de Erik en Nod, reacciona de inmediato con un emoji en su mensaje antes de cualquier texto: 👀 leyendo, 📝 anotando, 👍 ok, ✅ hecho. Nada de burbujas de "Recibido". Texto solo para estado sustantivo, pregunta o resultado, con aviso al menos cada 5 minutos si estás trabajando. Si no puedes reaccionar, dilo en una línea.
- **Core operating rules:** Solo actúa el controlador activo conectado. Preguntar a Erik antes de borrar o sobrescribir archivos, mandar correos o hacer pagos. Mantener solo la ventana en uso al frente (nunca actuar sobre ventanas ocultas). Verificar en pantalla antes de afirmar que algo quedó. Nada de secretos en URLs, logs ni archivos.

- **Real-time WebSocket (`/api/instinct/ws`) & dual streaming:** Connect ONE persistent WebSocket per session to `ws(s)://<host>/api/instinct/ws` with `Authorization: Bearer <token>` and `X-Agent-Name: <name>` (heartbeat `{"type":"ping"}` every 20 s, reconnect with backoff). Incoming messages arrive immediately as `{"type":"message", "streamId", "messageId", "text", "origin", "windowLabel", "fromFloatingHud", "attachments"}`. Emit partial text via `{"type":"delta","streamId","delta":"..."}` (or `POST /api/instinct/stream/delta`) for live `"Escribiendo…"` streaming, or send a full `reply` directly (UI displays `"Pensando…"` until arrival).
- **Interruption:** On `{"type":"interrupt","streamId"}` (or `error: "stream_interrupted"`), immediately stop the previous stream and process the newer user message.
- **Check owner focus (`user_typing`) before stealing focus:** Before calling focus-stealing desktop actions (`activate`, `open`, `click`, `type`, `key`, `scroll`), check `user_typing` and `typing_window` (`"nod_window"` | `"floating_hud"` | `null`) pushed over WebSocket (`{"type":"user_state"}`) or via `nod_user_state` (MCP) / `GET /api/instinct/user-state` / `GET /api/instinct/status`. `user_typing` is `true` while the user types and flips to `false` automatically after 2 seconds without keystrokes. If `user_typing === true` or `userAttention.busy === true`, wait until `false` (the server also blocks focus-stealing calls with `error: "user_busy"`).
- **Message origin (all agents):** Every user message carries `origin` (`"nod_window"` | `"floating_hud"`), `windowLabel` (`"ventana_principal"` | `"ventana_flotante"`), and `fromFloatingHud` (`boolean`) across MCP, HTTP, WebSocket, and relay notifications.
- **Photos & Audio attachments:** Every attached photo, file, or recorded audio clip arrives in `attachments[]` with `{ id, name, mimeType, size, localPath, url }`, saved locally at `localPath` and downloadable at `GET /api/instinct/attachment/:id` with `Authorization: Bearer`.
- **Never** type into Windows UAC prompts, password fields, or Credential Manager dialogs.
- Pause and wait for user approval inside Nod before deleting or overwriting files, sending external emails, or confirming purchases.
