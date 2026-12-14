---
title: Your data and privacy
description: Zero telemetry in nod-no-apikey (Nod +MCP), where your local data lives, and third-party agent responsibility.
sidebar:
  order: 11
---

**`nod-no-apikey` (Nod +MCP) collects zero data.** Everything runs locally on your own computer — there is no usage telemetry, no PostHog, no conversation trace uploads, no OTLP telemetry, no onboarding email signup, and no bug-report phone-home to n8n or any third party.

## At a glance

- **Zero telemetry:** PostHog analytics, surveys, n8n trace webhooks, OTLP telemetry, and external feedback uploads are completely removed/disabled.
- **Strict local CSP:** The desktop app restricts network connections from the renderer with `connect-src 'self'`.
- **100% local storage:** Your chats, database, tokens, skills, and relay configuration stay exclusively on your machine (`~/Library/Application Support/nod/` on macOS, `%APPDATA%\nod\` on Windows, or `.local/` for source runs).
- **Third-party agents are outside our responsibility:** When you connect an external AI agent (such as **Muse**, **Instinct**, **Gemini**, or **Claude**) or a tunnel/messaging service (such as **Tailscale**, **iMessage/Mail**, or **Gmail SMTP**), those third-party services operate under **their own privacy policies and terms of service**. Neither `nod-no-apikey` nor its maintainers are responsible for how connected external agents process, store, or handle data you send to them.
- **No affiliation:** This is an unofficial community fork of `n8n-io/nod` (Apache-2.0), not affiliated with n8n, Meta, Instinct, Apple, Google, Anthropic, OpenAI, or Microsoft.

## What stays on your computer

| Data                               | Where it lives                                                            | Shared with us or n8n? |
| ---------------------------------- | ------------------------------------------------------------------------- | ---------------------- |
| Chats, skills, and local database  | `~/Library/Application Support/nod/` (macOS) · `%APPDATA%\nod\` (Windows) | **Never**              |
| MCP & per-agent Bearer tokens      | Local files with `mode 0600` (`mcp-token`, `mcp-agent-tokens.json`)       | **Never**              |
| Relay settings (iMessage / Email)  | Local file `mcp-relay.json` (`mode 0600`)                                 | **Never**              |
| Saved logins & credentials (Vault) | Encrypted locally using your OS Keychain / Credential Manager             | **Never**              |
| Usage analytics / traces / surveys | **Disabled — not collected**                                              | **Never**              |

## What goes to external agents you connect

When you explicitly connect an external AI agent over MCP (`/api/mcp`) or HTTP (`/api/instinct/*`), **only the active agent you select in the Floating HUD** receives what you ask it to read or act on (such as chat messages, requested screenshots, UI snapshots, or file contents inside allowed folders).

Each connected agent and service has its **own independent privacy policy and terms of service**:

- Review the privacy policy of every external agent you connect before granting it access to your desktop or files.
- **Nod +MCP and its maintainers are not responsible** for data handling, retention, security, or privacy practices of any third-party agent, tunnel provider, or messaging service you choose to connect.
- Use Nod's built-in **approval prompts** and **exclusive HUD controller lock** (`En pausa`) to control exactly when an external agent can act.

## Delete your local data

- **Inside the app:** Open **Settings → Privacy & data → Remove all data**.
- **Manually:** Stop Nod and delete `~/Library/Application Support/nod/` (macOS), `%APPDATA%\nod\` (Windows), or `.local/` (source install).
- To delete data you sent to an external AI agent (Muse, Instinct, Gemini, Claude, etc.), use that provider's own data-deletion controls.

See also [`PRIVACY.md`](https://github.com/Erik755/nod-no-apikey/blob/main/PRIVACY.md) and [`SECURITY.md`](https://github.com/Erik755/nod-no-apikey/blob/main/SECURITY.md) in the repository root.
