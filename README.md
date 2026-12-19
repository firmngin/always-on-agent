# Always-On Agent

Your Firmngin AI agent keeps running when you close the tab. This is the runtime
that does the work: it lives on your own infrastructure, a Cloudflare Worker in
your account or one Docker container on your server, and it calls your own model
provider key. The loop is [pi](https://github.com/earendil-works/pi).

## Why it exists

A chat agent stops when you stop looking at it. It cannot hold a schedule
overnight, it loses its memory between visits, and it cannot keep working on a
task while your laptop is asleep. Always-On closes that gap.

The agent runs on a host you own, so the always-on part is not borrowed from the
vendor:

- **Your key.** The model provider key sits in your Worker secret or your
  `.env`. It never leaves your host, and Firmngin never sees it.
- **Your data.** Chat storage, uploaded files and schedules live in your
  account or on your disk. Nobody can drop your history by changing a plan.
- **Always on.** Schedules are durable, a turn that was waiting for you keeps
  its progress, and a message you send mid-turn is delivered to the running
  turn instead of starting a second one.
- **One deployment, one workspace.** Every agent in your workspace is served by
  the same runtime, with its own Durable Object or its own agent row for state.

## Vision

An agent that stays on without asking you to keep a browser open or a server
alive:

1. **Always reachable.** It answers whenever you show up and keeps working while
   you do not.
2. **Always yours.** The loop, the tools, the files and the model key belong to
   the deployment you can move, back up and inspect.
3. **Always honest about work done.** Every tool call is recorded before its
   effect, so a crash never turns into a silent double charge or a lost result.
4. **One runtime, two homes.** Cloudflare for the one-click path, Docker for the
   server you already pay for. Same code, same behaviour; `tests/parity/` is the
   proof.

## Built on pi

The agent loop is [pi](https://github.com/earendil-works/pi), the open agent
runtime from Earendil Works. This repository does not reimplement it; it wraps
it for two hosts:

- `@earendil-works/pi-agent-core` runs the loop (`runAgentLoop`), with the model
  call, tool dispatch and streaming handled by pi.
- `@earendil-works/pi-ai` supplies the message types and event-stream helpers the
  BYOK adapter speaks; the provider adapters live in
  `packages/worker-cf/src/pi/stream-fn.ts`.
- `@earendil-works/pi-schema` validates tool parameters.

What this repository adds on top is the always-on half pi does not ship: the
signed wake protocol, the steer inbox, the run journal that fences every tool
call, durable schedules, compaction and recall, and the Cloudflare and Node
hosts.

![Always-On Agent architecture](docs/images/architecture.svg)

## What happens in a turn

Firmngin queues a turn and sends it as a signed `POST /v1/wake`. The runtime
verifies the signature, claims it in the agent's object, and runs the agent loop
with your tools, skills and MCP servers. Deltas and tool calls stream back to
Firmngin as they happen; the final answer and the terminal state follow at the
end. A message you send while the turn is running arrives on `/v1/steer` and is
drained at the next model boundary. The whole flow, including the run journal,
is described in [docs/steer-and-durability.md](docs/steer-and-durability.md).

## Pick a deployment

Both run the same runtime: the signed protocol, the agent loop, the tools and
the journal are one implementation. What differs is compared component by
component in [docs/deploy-modes.md](docs/deploy-modes.md).

### Cloudflare (BYOC)

Deployed into your own Cloudflare account: Worker, D1 for chat storage, R2 for
files, one Durable Object per agent for its schedules. In Firmngin, open
**AI Agents**, then **Always-On Agent**, then **Deploy Worker**. Pick the
provider, then **Deploy**: Firmngin mints the Worker token, sets the provider and
endpoint, uploads the Worker and registers the wake callback. A manual install
(`npx wrangler deploy` with `WORKER_TOKEN` and `PROVIDER_MODEL_API_KEY` as
secrets) is described in [docs/worker-cloudflare.md](docs/worker-cloudflare.md).

### Self-host (Docker)

The image `ghcr.io/firmngin/always-on-ai-agent:latest` is published for
`linux/amd64` and `linux/arm64` with [docker-compose.yml](docker-compose.yml) in
this repository (or the copy the setup wizard gives you). Write the four
required values into `.env` beside it:

```ini
WORKER_TOKEN='fng_aow_...'
MODEL_PROVIDER='openrouter'
PROVIDER_MODEL_API_KEY='sk-...'
URL_SERVICES='https://api.firmngin.dev'
```

```bash
docker compose up -d                           # start
docker compose pull && docker compose up -d    # upgrade
```

No public port, domain, certificate or tunnel is needed for the runtime: it
dials Firmngin on boot and receives signed wakes over that connection. The
single-writer lock is a kernel-held SQLite transaction, so a crashed or
SIGKILLed process releases it automatically; there is no stale lock file to
delete.

The same image also bundles the Always-On chat UI on port 8787 (published to
`127.0.0.1` by default in `docker-compose.yml`): open
`http://localhost:8787/chats`, sign in with Firmngin, and `/api/v1/*` is
proxied same-origin without exposing the worker token. The root
`http://localhost:8787/` keeps the Worker landing page (and the health JSON
without `Accept: text/html`). Set `UI_ENABLED=false` to disable the UI;
`DASHBOARD_URL`, `REGION_CODE` and `UI_DIR` are documented in
[docs/self-host.md](docs/self-host.md).
To pin a build, edit the image tag in `docker-compose.yml` (the image is named
there, never in `.env`). Full guide: [docs/self-host.md](docs/self-host.md).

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
