# Security

## Reporting a vulnerability

Private vulnerability reporting is not enabled on this repository yet, and there is no dedicated security email.

If you believe you have found a security issue, open a normal issue with **no details**: say that you want to report a security vulnerability and ask the maintainers for a private contact channel. Wait for a reply before sharing anything further.

Do not include exploit steps, affected endpoints, payloads, tokens, `.env` contents or other sensitive details in the public issue.

## Where credentials live

This is what the code stores today. Treat every item below as private; do not paste any of them into an issue or a pull request.

### Cloudflare Worker

- `WORKER_TOKEN` and `PROVIDER_MODEL_API_KEY` are Worker secrets set in Cloudflare (or in the deploy card). The wake signing key is derived from `WORKER_TOKEN` (domain-separated HMAC-SHA-256); an explicit `WAKE_SECRET` overrides it and is also a Worker secret.
- A provider key stays in the Worker. Firmngin does not receive it.
- Chat storage lives in D1 in your Cloudflare account, file objects in R2.

### Self-hosted server (Docker or bare metal)

- `.env` holds `WORKER_TOKEN`, `MODEL_PROVIDER`, `PROVIDER_MODEL_API_KEY` (or the legacy `MODEL_API_KEY`), `URL_SERVICES`, and optional tokens (`LOCAL_API_TOKEN`, `LOCAL_APPROVAL_TOKEN`, `MCP_TOKEN`, `DISCORD_BOT_TOKEN`, `FIRMNGIN_WORKSPACE_API_TOKEN`, `FIRMNGIN_BUSINESS_TOKEN`). Restrict it to the process owner (`chmod 600 .env`).
- The `fngin` installer writes `~/.always-on-agent/.env` with generated `LOCAL_API_TOKEN` and `LOCAL_APPROVAL_TOKEN` and keeps `.env` and `~/.always-on-agent/data/channel-agents.json` owner-only (`0600`), with `~/.always-on-agent` restricted (`0700`).
- Without explicit `LOCAL_API_TOKEN` and `LOCAL_APPROVAL_TOKEN` in the environment, the runtime creates separate owner-only files `local-api.token` and `local-approval.token` under `DATA_DIR` (`0600`). A local token represents one owner with access to all local agents and threads; do not distribute it. The approval token must be distinct from the local API token, and the process refuses to boot if they match.
- `MCP_TOKEN` is required to be 32 to 256 printable ASCII characters without spaces, and distinct from the other credentials. It is the only auth for `POST /mcp`: a leaked token lets its holder run turns, including the local file tools when `AGENT_FILES_ENABLED=true`.
- `DATA_DIR/chat.sqlite`, `DATA_DIR/analytics.sqlite`, `DATA_DIR/files/`, the `DATA_DIR/workspace` agent files directory and the single-writer lock `.lock.sqlite` stay on your machine. Backups contain this data.
- The Worker token is never sent to the browser and is never attached to proxied `/api/v1/*` requests. The chat UI login uses PKCE and keeps the token server-side.

### What the run journal records

The run journal stores tool names, call ids, argument hashes, idempotency ids, the attempt id and bounded result text. It does not store provider keys, MCP tokens, `Authorization` headers, argument values or event content.

### Logging and tracing

- Logs are meant to carry event names, ids and timings only. Review them before you share them, because error text can include details from other services.
- Optional OTLP tracing (`OTEL_EXPORTER_OTLP_ENDPOINT`) sends one best-effort trace per run and carries no key, token, prompt text or tool arguments.

## Scope notes

- With Docker Compose, the port is published on loopback only by default (`127.0.0.1:8787`). Without Docker, the process also listens on `127.0.0.1` only. `BIND_HOST=0.0.0.0` opens the port to every device that can reach the machine, so use it only on a network you trust.
- The chat UI and analytics page are plain HTTP. Put TLS in front before exposing them. MCP and local API tokens stay the only auth on their endpoints.
- `codemode` runs model-written JavaScript in a QuickJS sandbox with fixed limits; it is off by default.
- Local file tools are sandboxed to `AGENT_FILES_DIR`. Absolute paths, `..` traversal, NUL bytes, backslashes, binary reads and symlinks are refused.
