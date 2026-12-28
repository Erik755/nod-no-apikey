---
name: macos-navigation
description: Navigate a MacBook and complete desktop tasks reliably on macOS - launch and focus apps by bundle ID, read Accessibility UI trees and screenshots, click, type, scroll, use macOS keyboard shortcuts, manage Finder and safe local files, handle multi-window/full-screen Spaces, and play audio via the native browser.
---

# MacBook Navigation & Desktop Tasks (macOS)

Use this playbook whenever you need to navigate a MacBook, operate native macOS applications, manage local desktop files, or complete multi-step GUI workflows through Nod (`nod_computer`, `nod_browser`, `nod_open_native_browser`, `nod_local_file`, or their `/api/instinct/*` HTTP equivalents).

## 1. Core Observe -> Target -> Act -> Verify Loop

1. **Check permissions first** if any computer action fails: run `computer(op="permissions")`. macOS requires **Accessibility** (UI reading, clicks, typing, shortcuts) and **Screen Recording** (window screenshots). Never attempt to bypass macOS permission dialogs; inform the owner clearly so they can approve in _System Settings -> Privacy & Security_.
2. **Discover apps & windows**: run `computer(op="apps")` to see installed/running apps and their bundle IDs, and `computer(op="windows", app="...")` when multiple windows exist.
3. **Open or focus cleanly by bundle ID**: prefer `computer(op="open", bundle="...")` or `computer(op="activate", app="...")` instead of Spotlight clicking. Common MacBook bundle IDs:
   - Finder: `com.apple.finder`
   - Safari: `com.apple.Safari`
   - Google Chrome: `com.google.Chrome`
   - Notes: `com.apple.Notes`
   - Mail: `com.apple.mail`
   - Messages: `com.apple.MobileSMS`
   - Calendar: `com.apple.iCal`
   - Preview: `com.apple.Preview`
   - TextEdit: `com.apple.TextEdit`
   - System Settings: `com.apple.systempreferences`
   - Terminal: `com.apple.Terminal`
   - Music / Spotify: `com.apple.Music` / `com.spotify.client`
4. **Inspect the UI tree before taking screenshots**: call `computer(op="snapshot", app="...")` first. It returns structured element references (`@e12`), roles, labels, and coordinates with much lower latency and higher precision than pixel guessing. Use `computer(op="screenshot", app="...")` when an app is canvas-based, Electron/WebView with a thin accessibility tree, or when visual confirmation is required.
5. **Act with the safest precise primitive**:
   - Prefer clicking by `ref` (`op="click", app="...", ref="@e12"`) over raw `(x, y)` coordinates whenever a snapshot provides a ref.
   - Use `op="type"` for text input (full UTF-8 / Spanish accents supported) after verifying the target field has focus.
   - Use `op="key"` for macOS shortcuts (always `cmd`, never `ctrl`, for standard Mac commands).
   - Use `op="scroll"` (`direction="up"|"down"|"left"|"right"`, `amount=3..8`) to reach off-screen items.
6. **Verify every state change**: after clicking a button, submitting a form, saving a file, or opening a view, take a fresh `snapshot` or `screenshot` to confirm the expected change happened before reporting success.

## 2. Essential MacBook Keyboard Shortcuts (`op="key"`)

- **App & window navigation**:
  - `cmd+tab`: switch between open applications.
  - `cmd+\`` (backtick): cycle between windows of the same app.
  - `cmd+w`: close current tab or window; `cmd+m`: minimize window.
  - `ctrl+cmd+f`: toggle native macOS Full-Screen Space.
  - `esc`: dismiss dialogs, popovers, autocomplete menus, or search bars.
- **Browser navigation (Safari / Chrome / Arc)**:
  - `cmd+l`: focus address/URL bar directly (fastest way to navigate to any URL without hunting for the bar).
  - `cmd+t`: new tab; `cmd+shift+t`: reopen closed tab; `cmd+r`: reload page.
  - `cmd+f`: find text on page; `cmd+[` / `cmd+]`: back / forward.
- **Text & document workflows**:
  - `cmd+a`, `cmd+c`, `cmd+v`, `cmd+x`, `cmd+z`, `cmd+shift+z`: select all, copy, paste, cut, undo, redo.
  - `cmd+s`: save document; `cmd+n`: new document/note/window.
  - `return`: confirm default dialog button or submit; `tab` / `shift+tab`: move focus between form controls.
- **Finder navigation**:
  - `cmd+shift+g`: open _Go to Folder_ sheet (type exact path such as `~/Desktop` or `~/Documents` and press `return`).
  - `cmd+shift+n`: create new folder; `cmd+f`: search in Finder; `space`: Quick Look preview.

## 3. Desktop Files & Finder Tasks

- **Prefer direct file APIs over Finder GUI** for speed and reliability: use `nod_local_file` (`/file` with `op=list|read|write|mkdir|delete`) or `/exec`. In `/exec`, `mkdir`, `mv`, `cp`, `rm`, and `ls` run directly inside `Desktop`, `Documents`, `Downloads`, and `Pictures`; any other command is held as an owner approval in the Nod UI and, once approved, runs through `/bin/sh -lc` with the home folder as cwd.
- Only open Finder (`com.apple.finder`) when the user specifically asks to visually show a folder/file on screen, drag-and-drop into another app, or inspect a file with Quick Look.
- For large files (>1 MB), use chunked uploads (`/upload/start`, `/upload/chunk`, `/upload/finish`) instead of single query strings.

## 4. Web Tasks & Native Mac Browser

- Nod uses the owner's **real native Mac browser** (Chrome, Safari, Arc, Brave, etc.) — there is no heavy Linux VM or isolated Chromium container.
- To open any website (including logged-in apps, YouTube, music, podcasts, or sites needing speaker audio), call `nod_browser(action="open", url="...")` or `nod_open_native_browser(url="...")` (HTTP: `POST /browser` or `POST /open-native-browser`).
- After opening a URL, interact with the browser window using `nod_computer` (`op="snapshot"`, `op="screenshot"`, `op="click"`, `op="type"`, `op="key"` such as `cmd+l`, `cmd+t`, `cmd+f`, and `op="scroll"`).
- `op="windows"` works with just `app="Google Chrome"` (no `pid` required) or with no arguments at all to list every visible window on the Mac.
- Keyboard shortcuts (`op="key"`) run directly via CoreGraphics `CGEvent` (no `System Events` hangs).

## 5. Multi-Window, Spaces & Full-Screen Tips

- Avoid clicking near the top-left traffic lights (`x < 90, y < 40` of a window) unless you intentionally want to close, minimize, or full-screen that window.
- If a window is partly off-screen or narrow, check its bounds before clicking raw coordinates; prefer `ref` clicks or keyboard shortcuts.
- If the owner is inside a macOS Full-Screen Space, opening another app switches Spaces; bring the target app forward explicitly with `op="activate"` before sending keystrokes or clicks.

## 6. Safety, Human Focus, Real-Time WebSocket & Floating HUD Rules

- **Mandatory reaction rule:** Al recibir un mensaje de Erik en Nod, reacciona de inmediato con un emoji en su mensaje antes de cualquier texto: 👀 leyendo, 📝 anotando, 👍 ok, ✅ hecho. Nada de burbujas de "Recibido". Texto solo para estado sustantivo, pregunta o resultado, con aviso al menos cada 5 minutos si estás trabajando. Si no puedes reaccionar, dilo en una línea.
- **Core operating rules:** Solo actúa el controlador activo conectado. Preguntar a Erik antes de borrar o sobrescribir archivos, mandar correos o hacer pagos. Mantener solo la ventana en uso al frente (nunca actuar sobre ventanas ocultas). Verificar en pantalla antes de afirmar que algo quedó. Nada de secretos en URLs, logs ni archivos.

- **Real-time WebSocket (`/api/instinct/ws`) & dual streaming:** Connect ONE persistent WebSocket per session to `ws(s)://<host>/api/instinct/ws` with `Authorization: Bearer <token>` and `X-Agent-Name: <name>` (heartbeat `{"type":"ping"}` every 20 s, reconnect with backoff). Incoming messages arrive immediately as `{"type":"message", "streamId", "messageId", "text", "origin", "windowLabel", "fromFloatingHud", "attachments"}`. Emit partial text via `{"type":"delta","streamId","delta":"..."}` (or `POST /api/instinct/stream/delta`) to show live streaming (`"Escribiendo…"`), and finish with `{"type":"done","streamId","replyToMessageId"}` (or send a full `reply` directly while the UI shows `"Pensando…"`).
- **Interruption:** If an `{"type":"interrupt","streamId"}` frame arrives (or a delta returns `error: "stream_interrupted"`), stop generating the previous reply immediately and handle the newer message.
- **Check owner focus (`user_typing`) before stealing focus:** Before calling focus-stealing desktop actions (`activate`, `open`, `click`, `type`, `key`, `scroll`), check `user_typing` and `typing_window` (`"nod_window"` | `"floating_hud"` | `null`) pushed over WebSocket (`{"type":"user_state"}`) or via `nod_user_state` (MCP) / `GET /api/instinct/user-state` / `GET /api/instinct/status`. `user_typing` is `true` while the owner types and flips to `false` automatically after 2 seconds without keystrokes. If `user_typing === true` or `userAttention.busy === true`, wait until `false` (the server also blocks focus-stealing calls with `error: "user_busy"`).
- **Message origin (all agents):** Every user message carries `origin` (`"nod_window"` | `"floating_hud"`), `windowLabel` (`"ventana_principal"` | `"ventana_flotante"`), and `fromFloatingHud` (`boolean`) across MCP, HTTP, WebSocket, and relay notifications.
- **Photos & Audio attachments:** Every attached photo, file, or recorded audio clip arrives in `attachments[]` with `{ id, name, mimeType, size, localPath, url }`. The file is already saved on disk at `localPath` and downloadable with `Authorization: Bearer` at `GET /api/instinct/attachment/:id`.
- **Never** type into password fields, macOS Keychain prompts, or authentication sheets.
- **Always** pause and let the owner approve destructive actions (deleting/overwriting existing files, sending external emails or messages, submitting purchases/payments, or changing system security settings).
- If an action times out or UI state diverges from what you expected, re-read with `snapshot` before retrying so you never double-click a destructive or irreversible action.
