# Security Policy (`nod-no-apikey` / Nod +MCP)

> Unofficial community fork of [n8n-io/nod](https://github.com/n8n-io/nod) (Apache-2.0). Not affiliated with n8n GmbH, Meta, Instinct, Google, Anthropic, or OpenAI.

`nod-no-apikey` (**Nod +MCP**) runs locally on your machine, executes desktop/browser/file actions on your behalf, and exposes an authenticated local MCP & HTTP API for external AI agents you choose to connect. We take security reports seriously.

## Report a Vulnerability

Do **not** open a public GitHub issue, discussion, or pull request for a security vulnerability.

Report it privately via [GitHub Private Vulnerability Reporting](https://github.com/Erik755/nod-no-apikey/security/advisories/new) on this fork.

Please include:

- the version or commit SHA (`git rev-parse --short HEAD`) and OS (macOS / Windows / Linux);
- the affected component (MCP/HTTP auth, `activeController` lock, `/file` / `/upload/*`, `/computer`, `/browser`, approvals, HUD, or desktop app);
- reproduction steps using synthetic data and accounts you own.

Never include real passwords, Bearer tokens, API keys, private chats, or third-party personal data.

## Privacy & Zero Telemetry

- **Nod +MCP collects zero telemetry, analytics, conversation traces, or crash reports.** All data stays locally on your machine (`PRIVACY.md`).
- **Third-party agents are outside our responsibility:** External AI agents (Muse, Instinct, Gemini, Claude, etc.) and tunnel/messaging providers (Tailscale, Apple Mail/iMessage, Gmail SMTP) operate under their own security and privacy policies. Vulnerabilities or data practices in third-party agents or services must be reported to their respective operators.

## Security Model & Boundaries

- **Bearer-only auth:** `/api/mcp` and `/api/instinct/*` require `Authorization: Bearer <token>`. Path tokens (`/api/instinct/{token}/*`) are rejected with `token_in_path_deprecated`. Tokens are stored locally with `mode 0600` and redacted from `/log`.
- **Loopback binding by default:** Keep Nod bound to `127.0.0.1:4310` and expose it only via Tailscale or a private HTTPS VPN. Never expose port `4310` directly on public internet interfaces.
- **Exclusive `activeController` lock:** Only the single agent currently selected in Nod's Floating HUD (`connected: true`) can post replies or execute desktop, browser, or file operations.
- **Restricted local file scope:** `/file`, `/exec`, and `/upload/*` are confined to allowed user directories (`Desktop`, `Documents`, `Downloads`, `Pictures` by default) with symlink/path-traversal checks and pending human approval before deleting or overwriting files.
- **Shell execution (`/exec`):** `mkdir`, `mv`, `cp`, `rm`, and `ls` run directly inside the allowed folders. Any other command is held as a control approval (`action: shell_command`) and only runs after the owner approves it in the floating HUD; the approval is bound to the active controller and never survives a controller change.
- **Owner autonomy marker (opt-in):** if the owner deliberately creates `~/Documents/.instinct-shell-allow` with the content `yes`, `/exec` runs any command without a per-command approval and appends each one to `~/Documents/instinct-shell.log`. Deleting that file returns the node to approval mode. This is the owner's explicit choice and is off by default.
- **Human approval gates:** Destructive file actions, email sends, and payments require explicit user approval in Nod's UI.
- **Strict desktop CSP:** The renderer uses `connect-src 'self'` with `contextIsolation: true` and `nodeIntegration: false`.

## Out of Scope

- Security, availability, or privacy policies of external AI agents (Muse, Instinct, Gemini, Claude, etc.), Tailscale, Apple, Google, or websites you visit.
- Attacks requiring an already compromised host or local administrator access.
- A local Nod server intentionally exposed directly to the public internet without HTTPS/VPN authentication.

## Disclaimer of Warranty

As stated in the **Apache License 2.0** (`LICENSE`), this software is provided **"AS IS"**, without warranties or conditions of any kind. Users are solely responsible for the permissions, credentials, and external agents they connect to their own computer.
