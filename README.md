# Always-On Agent

The runtime that runs your Firmngin AI agent on your own infrastructure — a
Cloudflare Worker in your account, or one container on your server — with your
own model provider key.

![Always-On Agent architecture](docs/images/architecture.svg)

Firmngin sends every queued turn here as a signed `POST /v1/wake`. The runtime
claims it, runs the agent loop with your tools, skills and MCP servers, streams
deltas and tool calls back to Firmngin, and reports the final answer. Your model
key never leaves your host, and one deployment serves the whole workspace.

## Pick a deployment

Both run the same runtime — the signed protocol, the agent loop, the tools and
the journal are one implementation. What differs is compared component by
component in [docs/deploy-modes.md](docs/deploy-modes.md).

### Cloudflare (BYOC)

Deployed into your own Cloudflare account: Worker, D1 for chat storage, R2 for
files, one Durable Object per agent for its schedules. In **AI Agents →
Always-On Agent → Deploy Worker** pick the provider, then **Deploy**: Firmngin
mints the Worker token, sets the provider and endpoint, uploads the Worker and
registers the wake callback. A manual install (`npx wrangler deploy` with
`WORKER_TOKEN` and `PROVIDER_MODEL_API_KEY` as secrets) is described in
[docs/worker-cloudflare.md](docs/worker-cloudflare.md).

### Self-host (Docker)

The image `ghcr.io/firmngin/always-on-ai-agent:latest` is published for
`linux/amd64` and `linux/arm64` with [docker-compose.yml](docker-compose.yml) in
this repository (or the copy the setup wizard gives you). Write the four
required values into `.env` beside it:

```ini
WORKER_TOKEN='fng_aow_…'
MODEL_PROVIDER='openrouter'
PROVIDER_MODEL_API_KEY='sk-…'
URL_SERVICES='https://api.firmngin.dev'
```

```bash
docker compose up -d                           # start
docker compose pull && docker compose up -d    # upgrade
```

No port, domain, certificate or tunnel: the runtime dials Firmngin on boot. To
pin a build, edit the image tag in `docker-compose.yml` (the image is named
there, never in `.env`). Full guide:
[docs/self-host.md](docs/self-host.md).

## Supported model providers

| Provider | `MODEL_PROVIDER` | Default API base |
|---|---|---|
| OpenRouter | `openrouter` | `https://openrouter.ai/api/v1` |
| [Netra Runtime](https://netra.sh/docs/platform-overview) | `netra` | `https://api.netraruntime.com/v1` |
| [Sumopod](https://docs.sumopod.com/guides/ai/openai-compatible-api) | `sumopod` | `https://ai.sumopod.com/v1` |
| [Command Code](https://commandcode.ai/docs/provider) | `commandcode` | `https://api.commandcode.ai/provider/v1` |
| [OpenCode Zen](https://opencode.ai/docs/zen/) | `opencode` | `https://opencode.ai/zen/v1` |
| OpenAI Compatible | `openai-compatible` | `https://api.openai.com/v1` |
| Claude Compatible | `claude-compatible` | `https://api.anthropic.com` |

Model restrictions, custom `MODEL_BASE_URL` and what the runtime rejects:
[docs/providers.md](docs/providers.md).

## Development

```bash
npm install
npm test        # both packages' unit tests
node --experimental-transform-types --import ./packages/worker-cf/tests/support/register-ts.mjs \
  --test 'tests/parity/*.test.ts'    # Cloudflare vs self-host trace parity
```

Invariants, tool-name contracts and the working agreements live in
[AGENTS.md](AGENTS.md). Steering and the run journal:
[docs/steer-and-durability.md](docs/steer-and-durability.md).
