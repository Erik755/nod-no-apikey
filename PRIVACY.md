# Privacy & Data Policy (`nod-no-apikey` / Nod +MCP)

**Last updated:** December 2026

## 1. Zero Data Collection by Nod +MCP

`nod-no-apikey` (**Nod +MCP**) is a **100% local**, open-source, community fork of [n8n-io/nod](https://github.com/n8n-io/nod) (Apache-2.0).

**Nod +MCP does NOT collect, transmit, store remotely, or sell any user information.** Specifically:

- **No usage analytics or PostHog:** All PostHog SDKs, API keys, endpoints (`eu.i.posthog.com`), surveys, and native desktop telemetry pings have been removed/disabled.
- **No conversation traces:** No messages, prompts, screenshots, or tool outputs are uploaded to n8n, LangSmith, or any trace collector.
- **No OTLP telemetry or crash/bug-report uploads:** OTLP telemetry export, n8n cloud webhooks (`internal.users.n8n.cloud`), onboarding email collection, and background feedback uploads are disabled.
- **No automatic background update phone-home:** Background update polling is disabled by default (`NOD_ENABLE_UPDATE_CHECKS=true` opt-in).
- **No automatic public tunnel:** Cloudflare Quick Tunnel (`trycloudflare.com`) is opt-in (`NOD_MCP_TUNNEL=true` or explicit named tunnel token); by default Nod listens only on `127.0.0.1:4310`.
- **Strict Content Security Policy (CSP):** The desktop renderer enforces `connect-src 'self'` so the UI cannot silently transmit data to third-party analytics domains.

All application data (chat history, local PostgreSQL database, agent tokens, relay settings, and skills) stays exclusively on **your own computer** (`~/Library/Application Support/nod` on macOS, `%APPDATA%\nod` on Windows, or your local `.local/` directory).

## 2. Third-Party External AI Agents & Services (User Responsibility)

Nod +MCP acts as a local execution bridge that you connect to **external AI agents and services of your own choosing** (for example: **Muse**, **Instinct**, **Gemini**, **Claude**, **Tailscale**, **Apple iMessage / Mail**, **Gmail SMTP**, or any other MCP/HTTP client or website).

- **Independent privacy policies:** Every external agent, model provider, tunnel provider, messaging app, or website you connect is operated by an independent third party under **its own privacy policy, data retention practices, and terms of service**.
- **Not our responsibility:** `nod-no-apikey` (Nod +MCP), its author, and its contributors **do not control, audit, endorse, or assume any responsibility or liability** for how third-party agents or services collect, process, store, train on, or share any data, screenshots, messages, or files you choose to send to them.
- **User responsibility:** You are solely responsible for reviewing and complying with the privacy policies and terms of service of each external agent or account you connect, and for deciding what access and approvals you grant on your device.

## 3. Non-Affiliation

`nod-no-apikey` is an **unofficial community fork** of [n8n-io/nod](https://github.com/n8n-io/nod) under the Apache License 2.0. It is **not affiliated with, sponsored by, or endorsed by n8n GmbH, Meta, Instinct, Google, Anthropic, OpenAI, Apple, or Microsoft**. All product names, logos, and trademarks belong to their respective owners.

## 4. Local Data Deletion

Because all data lives locally on your machine, you can delete it at any time:

- Inside the desktop app: **Settings → Privacy & data → Remove all data**.
- Or manually remove the local data directory (`~/Library/Application Support/nod` on macOS, `%APPDATA%\nod` on Windows).
- Deleting local Nod data does **not** delete data you previously sent to third-party AI agents; contact those providers directly for deletion under their own policies.
