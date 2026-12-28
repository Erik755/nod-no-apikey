# Privacy and data

`nod-no-apikey` (Nod + MCP) is an unofficial community fork of [n8n-io/nod](https://github.com/n8n-io/nod). It runs entirely on your own Mac.

## What this project collects

**Nothing.** There is no telemetry, no analytics endpoint, no crash reporting and no account. The maintainers receive no data of any kind: not usage, not messages, not file names, not device identifiers.

## Optional wake notices

If you enter an agent email (or iMessage handle) in **Settings → MCP Agent**, Nod sends a short notice to that address whenever a message arrives, so the agent wakes up. That notice leaves your Mac through your own Mail or Messages account: it contains the fact that a message arrived and its text, and nothing else. It is off until you save an address, and clearing the field turns it off.

## What stays on your machine

- Conversations, agents, skills, instructions and memory: in your local application data directory.
- Credentials and tokens you create: stored locally, never uploaded.
- The HTTP/MCP server listens on `127.0.0.1` only and rejects requests whose `Origin` is not the local app.
- Logs and audit records stay in your local data directory.

## Third parties

- **Your AI agent.** When you connect an external agent (for example a subscription-based assistant over MCP or HTTP), that agent operates under its own provider's privacy policy and terms. Whatever you ask it to do — including reading files, running commands or visiting websites — is governed by that provider, not by this project.
- **Websites you open.** Pages you browse are fetched from the network as usual; those sites see your IP address as any browser would.
- **No other services.** No payment processor, no analytics vendor, no advertising, no data broker.

## Removing your data

Delete the application's data directory (on macOS: `~/Library/Application Support/Nod`, plus any folder you configured) and uninstall the app. Nothing is stored anywhere else.

## License and attribution

This fork is distributed under the Apache License 2.0, the same license as the upstream project. The original `LICENSE` and `NOTICE` files are kept as required. "Nod" and any related marks belong to their respective owners; this project is not affiliated with, endorsed by or sponsored by n8n, Meta, Apple, Google, Anthropic, OpenAI or Microsoft.

## Contact

Open an issue in this repository. Do not include personal data in issues.
