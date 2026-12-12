# I forked n8n's Nod so you can drive your Mac with Muse, Instinct, or any MCP agent without paying for an API key

_(Suggested subreddits: r/LocalLLaMA, r/mcp, r/n8n, r/macapps)_

Original `n8n-io/nod` is a great open-source personal agent runtime, but it requires a metered LLM API key — and screenshot/browser loops burn through API credits fast. Plus, living in Mexico, desktop clients like Muse Desktop aren't available yet.

Why I built it: in some places in Mexico, Muse Desktop doesn't work / isn't available, so I needed another way to connect my subscription agent to my Mac. I also use Instinct because, in my experience, it's unlimited and free.

So I built **`nod-no-apikey`** (Apache-2.0): https://github.com/Erik755/nod-no-apikey

### How it works

Instead of calling an LLM API from inside Nod, Nod becomes a **local MCP + HTTP execution engine** that your existing subscription AI agent controls over a private tunnel (Tailscale / VPN):

- **No API key inside Nod** (`llmReady: false` works natively).
- **Multi-agent Floating HUD:** Switch between Muse, Instinct, Claude, etc. in one click. Server-side exclusive lock (`activeController`) guarantees two agents never overlap.
- **Built for reliability:** Idempotent replies (`replyToMessageId`), atomic message claiming so concurrent sessions don't double-reply, monotonic `afterSeq` long-poll, isolated threads per bot, and chunked uploads (5 MB+ verified).
- **Security first:** Bearer-only auth (no tokens in URLs), per-agent tokens with graceful rotation, auditable `/log` with automatic token redaction, and approval cards in the app before deleting/overwriting files, sending email, or payments.
- **Bonus:** Detects that containerized Chromium has no system speaker audio (`browserAudioToSystemSpeakers: false`) and adds `open_native_browser(url)` when you want media/audio natively.

**Platform note:** Full support on macOS; partial support on Windows (server, MCP/HTTP, Chromium browser, files, chunked uploads, and approvals work on Windows; coordinate desktop clicks/typing and `open_native_browser` are implemented on Windows pending real-desktop verification; Mail/Messages relay is macOS-only).

_Disclaimer: Unofficial fork of `n8n-io/nod`. Not affiliated with n8n, Meta, or Instinct. Each user connects their own account under each service's terms._

Feedback and PRs (especially Windows desktop input support!) are very welcome.

— Erik (https://github.com/Erik755)
