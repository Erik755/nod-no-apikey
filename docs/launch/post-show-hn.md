# Show HN: nod-no-apikey – Drive n8n's Nod with Muse, Instinct, or any MCP agent (no API key)

**URL:** https://github.com/Erik755/nod-no-apikey

Hi HN,

I forked `n8n-io/nod` (Apache-2.0) to decouple its local execution runtime (macOS desktop control, sandboxed Chromium browser, safe local file ops, approval UI) from pay-per-use LLM API keys.

Why: running computer-use agents with repeated screenshots and accessibility snapshots gets expensive fast on metered APIs, and some subscription desktop agents (like Muse Desktop) aren't available in Mexico yet.

Why I built it: in some places in Mexico, Muse Desktop doesn't work / isn't available, so I needed another way to connect my subscription agent to my Mac. I also use Instinct because, in my experience, it's unlimited and free.

With `nod-no-apikey`, Nod runs locally on `127.0.0.1:4310` (meant to be reached over Tailscale/VPN) with `llmReady: false` and exposes:

- **Streamable HTTP MCP (`/api/mcp`)** with 19 tools + a **JSON HTTP API (`/api/instinct/*`)** using `Authorization: Bearer` per-agent tokens (with zero-downtime rotation and path tokens disabled).
- **Exclusive server-side controller lock + floating HUD:** switch live between multiple agents (e.g. Muse and Instinct). Inactive agents get `controller_not_active` with zero side effects, and open long-polls terminate immediately when the controller changes.
- **Idempotency & concurrency safety:** `(agentId, replyToMessageId)` reply deduplication, atomic server-side message claims, monotonic `afterSeq` cursors, and isolated threads per agent.
- **Human-in-the-loop approvals:** file deletes/overwrites, `rm`, emails, and payments pause on a pending approval card in Nod until approved.
- **macOS full support / Windows partial support** (MCP/HTTP server, Chromium browser, files, chunked uploads, and approvals work on Windows; coordinate-based desktop input and `open_native_browser` are implemented on Windows via PowerShell `Start-Process` / `user32` pending real-desktop verification; Apple Mail/Messages relay remains macOS-only).
- **Zero telemetry:** PostHog, n8n trace/feedback webhooks, OTLP, and background update polling are disabled; all Nod data stays 100% local.

_Note: Unofficial fork of `n8n-io/nod` (Apache-2.0), not affiliated with n8n, Meta, Instinct, Apple, Google, Anthropic, OpenAI, or Microsoft. Each user connects their own external agents under each service's own privacy policy and terms of service._

Happy to answer questions about the MCP locking, long-poll claim design, or security model!

— Erik (https://github.com/Erik755)
