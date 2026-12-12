# Show & Tell: Running Nod Without an API Key — Connect Muse, Instinct, or Any External MCP Agent

Hi n8n community!

I love what the n8n team built with **Nod** (`n8n-io/nod`), especially its local computer-use runtime, isolated Chromium browser, and human-in-the-loop approval UX.

The one blocker I kept running into was cost and regional access: driving multi-step computer-use loops with screenshots and UI trees burns through pay-per-use API credits quickly — and in Mexico, native desktop clients like Muse Desktop aren't available yet.

Why I built it: in some places in Mexico, Muse Desktop doesn't work / isn't available, so I needed another way to connect my subscription agent to my Mac. I also use Instinct because, in my experience, it's unlimited and free.

So I built an unofficial Apache-2.0 fork: **`nod-no-apikey`**
🔗 https://github.com/Erik755/nod-no-apikey

### What it adds on top of `n8n-io/nod`

- **Works with `llmReady: false`:** No LLM API key required inside Nod. Your existing subscription agent (Muse, Instinct, Claude, Codex, etc.) acts directly as the brain.
- **Dual protocol:** Streamable HTTP MCP (`/api/mcp`, 17 tools) + JSON HTTP API (`/api/instinct/*`, `POST` for mutations, Bearer-only auth).
- **Exclusive `activeController` lock + Floating HUD:** Connect multiple external agents and pick one active controller at a time from an always-on-top HUD. Calls from inactive agents are rejected server-side (`controller_not_active`) with zero side effects.
- **Anti-duplicate & reliable delivery:** Idempotent replies by `(agentId, replyToMessageId)`, atomic server-side message claiming, monotonic `afterSeq` cursors, isolated threads per `agentId`, and instant long-poll termination on controller switch.
- **Security & guardrails:** Per-agent tokens with zero-downtime rotation, strict Bearer auth (no tokens in URLs), pending approvals in the UI before deleting/overwriting files, sending emails, or payments, chunked file uploads, and a redacted JSON audit log (`/log`).

> _Disclaimer: Unofficial fork of `n8n-io/nod`. Not affiliated with n8n, Meta, or Instinct. Each user connects their own account and is responsible for complying with each service's terms._

Would love feedback from anyone experimenting with MCP + local computer use!

— Erik (https://github.com/Erik755)
