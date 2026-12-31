# Self-hosting the Always-On Agent

The self-hosted runtime is the same Worker source, unchanged, running as a Node
22 process: `node:http` takes the place of the Worker's `fetch`, `node:sqlite`
takes the place of D1, a directory takes the place of R2, and the process's own
scheduler takes the place of Durable Object alarms. The process and your data
live on your machine.

## Local console

Open `http://localhost:8787/local/chats` in either mode. Browser requests to
`/` default here. Health checks requesting JSON keep their existing response.
Use `fngin token` and, for approvals, `fngin token --approval` on installer
deployments. Without explicit `LOCAL_API_TOKEN` and `LOCAL_APPROVAL_TOKEN`,
the host creates separate owner-only files `local-api.token` and
`local-approval.token` under `DATA_DIR`. Keep the console private. A local
token represents one owner with access to all local agents and threads.
Do not distribute it to workspace members. Set `LOCAL_CHAT_ENABLED=0` to
disable the local HTTP console and API.

Local agents, prompt versions, messages, schedules, queued jobs, approvals
and specialist results use this host's SQLite database. The console opens on
a built-in orchestrator that needs no setup. Generation sends the goal and
capabilities directly to the configured model provider. No Firmngin login
is required. External providers and explicitly enabled integrations still
need their own connectivity. Workspace chats and permissions remain separate.
Switching modes does not copy workspace conversations or schedules.

The orchestrator is always on and cannot be deleted or paused. It delegates to
your bots and creates, updates or deletes them when you ask in chat. It uses the
model and timezone of the primary bot, or of the first enabled bot, and starts
working as soon as one bot has a usable model. New bots use the same model, can
read and write local files, and get workspace MCP tools by default (web and
code mode only if you ask).
One message can create up to five bots, and chat stops creating bots at 50 per
workspace. Deleting a bot needs its exact name, also removes its schedules and
queued jobs, and is refused once a bot's result has been read in the same turn.
The primary bot cannot be deleted. Scheduled runs cannot manage bots. Workspace
turns the backend grants with `manage_bots` on the claim may also create, update
or delete bots, without the local-only fields (timezone, files, code mode).

The API uses `/local/v1/agents` for the directory and creation. Use
`PATCH /local/v1/agents/<id>` for goal changes, regeneration or restoration,
and `GET /local/v1/agents/<id>/prompt-versions` for history. Send
`X-Local-Agent-Id` on thread, run, schedule and delegation requests.
`GET /local/v1/delegations?thread_id=<thread>` returns progress. A delegated
file write waits for the exact checkpoint and a separate
`X-Local-Approval-Token` on `POST /local/v1/delegations/<run>/decision`.
Pending decisions expire after 30 minutes. A changed specialist cannot resume
a previous approval. Each message allows four simultaneous tasks and eight
total, with a two-minute wait for results. Later results update task details.
The local host caps new specialist tasks at 60 per rolling hour per workspace.

**Workspace connection.** The runtime connects out to Firmngin
when it boots and is called over that connection: signed wakes, schedule
pushes, steers and chat-storage reads all arrive on it, and each one is fed into
the same `fetch` handler an inbound request would hit. So the runtime needs
**no public URL, no domain, no certificate and no tunnel**. The same container
also serves the bundled Always-On chat UI on `127.0.0.1:8787` at `/chats`
(loopback only by default) while `/` keeps the Worker landing page and health
JSON, so the `.env` is the Worker token, the provider, its key and the Firmngin
API base.

| Path | What lives there |
|---|---|
| `Dockerfile` | one final image: the esbuild bundle, Node, `/data`, and the chat UI copied from the data-only UI image |
| `docker-compose.yml` | `agent` (the published image), the chat UI reachable on `127.0.0.1:8787` by default, and one named volume for `/data` |
| `.env.example` | every variable the process reads, with the required ones marked |
| `packages/agent-selfhost/src/connector.ts` | the outbound transport: dial, pair, answer frames, reconnect |
| `packages/agent-selfhost/src/server.ts` | the inbound bridge (`node:http` ↔ `worker.fetch`) that stays for the health route and for anyone who also has a public URL |
| `packages/agent-selfhost/src/ui.ts` | the bundled chat UI: static SPA, login broker and same-origin `/api/v1/*` proxy in front of the Worker |

Nothing under `packages/worker-cf` was changed to make this work: the image
builds `packages/agent-selfhost/src/main.ts` into a single `main.mjs` at build
time (esbuild, pinned through the lockfile) instead of shipping
`--experimental-transform-types`, because the sources use TypeScript parameter
properties, which Node's strip-only mode rejects.

## 1. Prerequisites

- Docker Engine with the Compose v2 plugin (`docker compose version`). The
  standalone `docker-compose` v2 binary works the same — substitute it below.
- Outbound HTTPS to `URL_SERVICES` (`https://api.firmngin.dev` by default). That
  is the whole network requirement: no inbound port, no DNS record, no TLS
  certificate. The default is Indonesia's backend: **each region must set
  `URL_SERVICES` to that region's own API**.
- An API key for your model provider.
- In **Always-On**, open **Setup Selfhosted**. Create a Worker token or enter
  an existing one. Select your provider, enter its API key, then select
  **Download .env**. There is no server URL to enter, because the server
  connects itself.

Clone the repository on the server — `docker-compose.yml` is all you need from
it, because the image comes from GitHub Container Registry:

```bash
git clone https://github.com/firmngin/always-on-agent.git
cd always-on-agent
```

The image is `ghcr.io/firmngin/always-on-ai-agent` (`linux/amd64` and
`linux/arm64`). It is published by
[`.github/workflows/image.yml`](../.github/workflows/image.yml) as `latest` on
`main`, the branch name for a branch published by hand, `sha-<short>` for every
published build, and
`<version>` for `v*` tags. The package must be **public** once in GitHub package
settings (Packages → the package → Package settings → Change visibility),
otherwise pulling needs `docker login ghcr.io -u <user>` with a token that has
`read:packages`.

## 2. Configure

Transfer the downloaded file privately to the repository root beside
`docker-compose.yml`. Rename `.env.production` to `.env` and restrict access:

```bash
chmod 600 .env
```

The file contains the Worker token and provider key. Keep it private. It holds
four values — `WORKER_TOKEN`, `MODEL_PROVIDER`, `PROVIDER_MODEL_API_KEY`,
`URL_SERVICES` — and nothing else is required. Compose sets `DATA_DIR=/data`
`PORT=8787` and `BIND_HOST=0.0.0.0` (inside the container); it publishes the chat UI on host loopback (`127.0.0.1:8787`,
at `/chats`).

**Optional: images and attachments.** Image input works through the same
`CHAT_FILES`
directory (attachments uploaded by the dashboard are stored there); a text
attachment is inlined up to 60,000 chars per message (20,000 per file) and the
rest is read on demand with `list_attachments` / `read_attachment` /
`search_attachment` over the conversation's own prefix. `run_python` takes an
optional `attachments: string[]` (ids or exact names from `list_attachments`),
stages those files, text or binary, read-only under `/attachments/<safe name>` for that
one call (removed afterwards; at most 10 files / 32 MiB). docx and xlsx open through `zipfile`; there is no PDF
text extractor. To enable
the `generate_image` tool, set `IMAGE_MODEL` (empty uses the provider default:
OpenRouter `google/gemini-2.5-flash-image`, other OpenAI-compatible providers
`gpt-image-1`). Generated images are written to `/data/files` as `file:<uuid>`
and reported as `image` events; with the Anthropic Messages protocol the tool is
not offered.

**Optional: web search & fetch.** On an OpenRouter agent, the model-callable
`web_search` and `web_fetch` tools call OpenRouter's server tools (Beta) through
`POST <base>/responses` with the workspace's own provider key. They are off by
default and enabled per agent by the backend's `web_tools_enabled` claim switch;
on other providers they are unavailable. The system prompt always states the
capability and how to tell the owner to enable it when it is off.

**Optional: inbound mode.** Set `WORKER_BASE_URL` to a bare https origin that
reaches this machine (a tunnel pointed at `http://localhost:8787`, or your own
reverse proxy with a certificate) and publish the port. Firmngin then calls
`https://<host>/v1/wake` instead of using the socket, exactly as before. Both
configured is inbound: the socket is only used when no URL is given.

## 3. Deploy

```bash
docker compose up -d                 # pulls ghcr.io/firmngin/always-on-ai-agent:latest
docker compose ps                    # agent should reach (healthy)
docker compose logs -f agent        # self-host: listening on … transport=outbound
```

Pin a specific build, or build the local checkout instead. The image is named in
`docker-compose.yml`, not in `.env` — edit the tag there (for example
`ghcr.io/firmngin/always-on-ai-agent:sha-e783563`):

```bash
docker compose up -d                 # reuses that tag

docker compose up -d --build         # builds ./Dockerfile locally
```

`transport=outbound` is the line that says the socket is the transport; in
inbound mode the same line ends in `transport=inbound`. `/data` is the only
writable path in the agent container (the root filesystem is read-only and the
process runs as the unprivileged `node` user). It holds `chat.sqlite`,
`analytics.sqlite`, `files/` and the small `.lock.sqlite` lock database.

Smoke test — `GET /` without `Accept: text/html` is the health route and answers
JSON (a browser-style `Accept: text/html` request gets the Worker landing page;
the chat UI is at `/chats`):

```bash
docker compose exec agent node -e \
  'fetch("http://127.0.0.1:8787/").then(r => r.json()).then(v => console.log(JSON.stringify(v, null, 2)))'
```

```json
{ "ok": true, "version": "firmngin-data-agent-worker/2.7.0", "environment": "production",
  "backend": "https://api.firmngin.dev", "token_configured": true, "configured": true,
  "model_provider": "openrouter", "wake_configured": true,
  "chat_storage_ready": true, "wake_url_source": null, "wake_transport": "outbound" }
```

`chat_storage_ready` should be `true` in the self-hosted deployment: SQLite and
the files directory are always bound. `wake_configured: true` with
`wake_transport: outbound` means the socket path is live (the process derives
`wake_configured` from the token's signing key plus the transport, not from a
URL). `wake_configured: false` means `WORKER_TOKEN` is a placeholder.

## Local-first dashboard

With `LOCAL_FIRST=1` the runtime answers the always-on routes of the bundled
chat UI from its own SQLite database, always, not only while the Firmngin
backend is unreachable: bots, threads, messages and runs are stored on this
machine. Bots and threads that exist only in the cloud are not shown and are not
changed. Attachments, schedules and monitors are not available on this surface
yet. It needs the local channel
runtime: `LOCAL_FIRST=1` with `LOCAL_CHAT_ENABLED=0` fails at boot naming
`LOCAL_CHAT_ENABLED`. Unset it (and leave `LOCAL_CHAT_ENABLED` at its default)
to keep today's behaviour byte for byte: `/api/v1/*` is proxied unchanged.

`POST /api/v1/always-on/orchestrator`, `agents`, `agents/{id}` (GET, PATCH,
DELETE), `agents/{id}/conversations` (GET, POST), `conversations/{id}` (PATCH,
DELETE), `conversations/{id}/messages` (GET with `before_id`/`limit`, POST with
`client_message_id` idempotency, and `mode: "steer"` with `target_run_id`),
`conversations/{id}/delegations`, `conversations/{id}/stream` (SSE with
`run_id`/`after_seq`/`Last-Event-ID`), `agents/{id}/runs`, `runs/{id}`,
`runs/{id}/events`, `runs/{id}/cancel`, `runs/{id}/approval`, worker status and
provider list/models are answered locally. Runs execute through the same
`runChannelTurn` the channel intake uses; one run executes per conversation
(FIFO) and different conversations overlap up to `LOCAL_FIRST_RUN_CONCURRENCY`
(default 4).

Anything else under `/api/v1/always-on/` never reaches the cloud from this
host: list routes answer an empty list and other routes answer
`501 {"error":"LOCAL_NOT_SUPPORTED",...}`, so a local id can never be
forwarded to Firmngin. Routes outside `/api/v1/always-on/` keep proxying.

Auth accepts either `Authorization: Bearer <LOCAL_API_TOKEN>` or a Firmngin
access token. Two workspace ids are kept apart: the cloud workspace (the
owner's real Firmngin workspace UUID the UI sends as `X-Workspace-ID` and every
DTO reports) is learned only from the outbound connector's authenticated
`ready` frame and persisted owner-only as `DATA_DIR/local-workspace.json`
(with the SHA-256 of `WORKER_TOKEN`, ignored if that token changed); the local
storage scope stays `workspace_id` from `channel-agents.json` so existing local
bots and threads remain addressable. Until pairing, a Firmngin-token request
gets `503 {"error":"LOCAL_WORKSPACE_PENDING"}`; `LOCAL_API_TOKEN` works without
the header or with the learned workspace. A Firmngin token is verified against
the cloud (`GET /api/v1/always-on/worker`) with that workspace; only its
SHA-256 is cached (bounded, re-verified about every 5 minutes) and a later
`ready` frame naming a different workspace replaces the stored id and clears
the cache. While the cloud is unreachable a verified token stays valid until
its own `exp` (at most 24 h, and its `exp` is checked on every request); a
token that was never verified offline gets `503 SERVICE_UNAVAILABLE` (not
`401`, which would log the UI out), and a cloud `404`/`429` on the verify
route is treated as unavailable too. A cloud `401`/`403` stays `401`/`403` and
drops the cached token. Tokens are never logged.

The local schema is additive beside the channel tables in `chat.sqlite` and
opens an existing database without data loss. After a restart, a run that was
executing is marked failed with `STALE_RUN` instead of being retried, so a
possible effect is never repeated.

## Chat UI

The image bundles the Always-On chat UI from the dashboard's own Vue build (the
`ghcr.io/firmngin/always-on-agent-ui` data-only image, copied into `/app/ui` at
build time; override the source with `--build-arg UI_IMAGE=…`). Open
`http://localhost:8787/chats` for the connected workspace. Nothing is
re-implemented or restyled: the
container serves `index.html` for `/chats` and its SPA routes (rewriting the
Nuxt shell's `app.baseURL` to `/chats` and `cdnURL` to `/`, so its assets stay
at the root and login redirects at `/login/callback` still resolve), falls back
to `index.html` for SPA routes under `/chats`, and proxies same-origin
`/api/v1/*` calls to `URL_SERVICES`.

The no-Docker installer downloads the same static SPA as
`https://firmngin.dev/aoa/ui.tar.gz` and extracts it into the self-host package's
`src/ui` directory. Frontend CI builds this archive from the same pruned Nuxt
output used by the UI image.

**Sign in with Firmngin** uses PKCE and keeps the Worker token on the server:

- The browser generates `state` and `code_verifier` and calls
  `POST /ui/login/start`; the container computes the S256 `code_challenge`,
  calls the backend with the Worker token, and returns `authorize_url`,
  `workspace_id` and `expires_at`.
- The dashboard approves or denies the request and redirects back to
  `/login/callback`; the browser calls `POST /ui/login/complete`, and the
  container relays `{code, code_verifier}` to the backend token endpoint with
  the Worker token, returning the normal login payload unchanged.
- The Worker token is never sent to the browser and is never attached to
  proxied `/api/v1/*` requests. The proxied surface refuses
  `/api/v1/agent-runtime/*` (including encoded variants) because that path is
  for the Worker token alone, strips `Host`/`Cookie`/`Origin`/`Referer` on the
  way out and `Set-Cookie`/`access-control-*` on the way back, caps request
  bodies at 25 MB, and streams both directions without ever following redirects
  (SSE chunks flush immediately and a client disconnect aborts the upstream
  call). Login endpoints require a same-origin `Origin`/`Host` match and are
  rate-limited to 20 starts and 20 completes per minute.

Optional settings (see `.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `UI_ENABLED` | `true` | Set to `false` to disable the UI; `/` keeps returning the health JSON and landing page, and `/chats` falls through to the Worker (404). |
| `DASHBOARD_URL` | `https://firmngin.dev` | Firmngin dashboard origin (an `http(s)` origin, no path) that the browser is sent to for approval. |
| `REGION_CODE` | empty | Optional region label returned by `GET /ui/config`. |
| `UI_DIR` | `./ui` beside `main.mjs` | SPA directory for a bare-metal run. A missing directory or `index.html` disables the UI with one startup log line; the rest of the process is unchanged. |

The published port is loopback-only by default. To reach the UI from a LAN,
publish `0.0.0.0:8787:8787` instead; to put it behind HTTPS, keep the loopback
mapping and point Caddy/nginx at `http://127.0.0.1:8787` (the browser's
`Origin` must match the `Host` it reaches, so make the TLS proxy the same
origin). The listener itself is plain HTTP; do not expose it to the internet
without TLS in front. `MQTT-over-WSS` still goes directly from the browser to
the broker, as it does in the dashboard.

Without Docker, the process listens on `127.0.0.1` only. To let other devices on
your network connect, set `BIND_HOST=0.0.0.0` in `.env` and restart; the only
accepted values are `127.0.0.1` and `0.0.0.0`. If you upgrade from a version
that listened on every interface and a proxy or client on another machine uses
this port, set it before you restart.

## Direct chat apps (Discord)

Set `SELFHOST_MODE=standalone` to boot with a model provider key and the local
Discord configuration. This mode disables Firmngin registration, the outbound
connector, the bundled Firmngin chat UI and the workspace scheduler. Existing
workspace deployments default to `SELFHOST_MODE=workspace`. Standalone mode also serves the local console at `/chats`.

### Running without Docker (install script)

Install directly on macOS or Linux with Node.js >= 22.13:

```sh
curl -fsSL https://firmngin.dev/aoa/install.sh | sh
```

Or install from a local checkout:

```sh
./scripts/install.sh --from .
```

The installer copies `packages/agent-selfhost` and `packages/worker-cf` into
`~/.local/share/always-on-agent`, installs production dependencies, creates
`~/.always-on-agent/.env` (with generated `LOCAL_API_TOKEN` and
`LOCAL_APPROVAL_TOKEN`), creates `~/.always-on-agent/data/channel-agents.json`,
and installs the `~/.local/bin/fngin` launcher. Re-running or using
`fngin update` updates the code without overwriting `.env`,
`channel-agents.json`, SQLite data, or `workspace/`.

`fngin` commands:

| Command | What it does |
|---|---|
| `fngin` | Show status if the agent is running, otherwise start it in the foreground |
| `fngin trigger` | Run the agent in the foreground |
| `fngin start` | Start the background service if it is installed, otherwise run in the foreground |
| `fngin stop` | Stop the background service |
| `fngin restart` | Restart the background service |
| `fngin logs [-f] [-n N]` | Show the last N lines of the agent log; `-f` follows it |
| `fngin status [--json]` | Show paths, login state and server state |
| `fngin doctor` | Check Node version, configuration, credentials and the server port |
| `fngin open` | Open the local console in the browser |
| `fngin update [--from dir] [--ref ref] [--no-restart]` | Update `fngin` and the runtime; keeps `.env`, chats and workspace files; restarts the background service automatically unless `--no-restart` |
| `fngin service install` | Install a `launchd` (macOS) or `systemd --user` (Linux) unit |
| `fngin service uninstall` | Remove that unit |
| `fngin service status` | Show whether the unit is installed and active |
| `fngin service` | Print the unit template without installing it |
| `fngin login` | Open the Firmngin setup wizard, then save the provider key and self-host token |
| `fngin login --firmngin` | Configure the optional Firmngin integration tokens |
| `fngin logout [--firmngin]` | Clear saved credentials; keeps local chats and workspace files |
| `fngin token [--approval]` | Print `LOCAL_API_TOKEN` (or `LOCAL_APPROVAL_TOKEN`) |
| `fngin env` | Print the path to `.env` |
| `fngin workspace` | Print the agent file workspace directory |
| `fngin version` | Print the CLI and runtime version |

Recommended flow: install, `fngin login`, `fngin service install` to keep the
agent running in the background, then `fngin open`.

Run `fngin login` to open the Firmngin setup wizard first. Sign in through
Firmngin OAuth, choose the provider, and finish the wizard; it returns the
one-time self-host Worker token to the waiting CLI over a loopback connection.
Then enter the provider API key in the CLI. The provider key and Worker token are saved in the local
`.env` with workspace mode enabled, so the process connects outbound to the
workspace's Firmngin region. Firmngin stores the normal workspace deployment
and token metadata; it does not receive the provider key.

### Local file read/write tools

In both self-host modes, the agent receives sandboxed `list_files`, `read_file`,
and `write_file` tools scoped strictly to `AGENT_FILES_DIR` (default
`DATA_DIR/workspace`). Managed Cloudflare Workers never receive these local tools.

- `AGENT_FILES_ENABLED` defaults to `true` for the self-hosted runtime in both
  `standalone` and `workspace` modes. The tools are local to this process and
  sandboxed to `AGENT_FILES_DIR` (default: `<DATA_DIR>/workspace`). Set it to
  `false` to disable them. Managed Cloudflare Workers do not receive these tools.
- Direct channel agents also have a per-agent `files_enabled` toggle in
  `DATA_DIR/channel-agents.json` or the **Agent** tab at `/chats`. Browser chat
  on the self-hosted runtime uses the process-level setting above.
- Absolute paths, `..` traversal, NUL bytes, backslashes, binary reads, and
  symlinks are refused.
- `list_files` and `read_file` are read-only; `write_file` is classified as a
  sequential write fenced by the run journal (max 48 KiB per call; use
  `append: true` for larger files).
- `read_file` returns only whole lines that fit under its 256 KiB window; the
  answer carries `returned_lines` (the lines in `content`), `truncated` and
  `next_offset` (`null` at end of file — pass it as the next `offset`). When a
  single first line exceeds the window, its cut head is returned with
  `line_truncated: true` and `returned_lines: 1`, so paging always advances.

### Code Mode (`codemode`)

Off by default. Set `"code_mode_enabled": true` in
`DATA_DIR/channel-agents.json` or tick it in the **Agent** tab at `/chats` to
offer the `codemode` tool. The model then runs a short JavaScript script
(async function body) in a QuickJS sandbox (`@earendil-works/pi-codemode`, a
worker thread with its own wasm VM), calling the turn's other tools as
`await tools.<name>({...})`. Only the script's return value, its `console`
output and a per-call summary come back into the conversation — raw tool output
does not.

- Limits: 16 KiB of code, 20 tool calls, 20 s wall clock, 32 MB VM memory, and
the returned answer is clipped to 8 000 characters; the `error` field comes
first and is bounded to 2 000 characters, then `calls`, `result` and `logs`.
- Every inner call goes through the same journaled dispatch as a direct call,
so a re-dispatched turn answers the earlier record instead of repeating a
write. A truncated read record is re-run instead of answered from its cut head;
a truncated write stays cached and the script throws instead of reading the
partial head. A spent subrequest budget throws inside the script too.
- The script's tools exclude the approval-gated ones (a script cannot park
the turn), the paid tools, `load_skill`, `spawn_subagent`, `generate_image`,
device control (`control_device`, `bulk_control`) and `execute_automation`;
those stay callable directly.
- `codemode` is classified as a sequential write: a script may write, so pi
never overlaps it with another call in the same step. Inside a script, tools
that declare `executionMode: "sequential"` or are in `SEQUENTIAL_TOOLS` share
one slot across the whole script (so parallel `write_file` appends never
overlap), while reads may still overlap.
- A script that ends — timeout, error or an early `return` — aborts every
outstanding inner call and waits up to 5 s for them to settle; calls still
unsettled are reported by count and tool name as unknown and not to be repeated.
A call whose turn or sandbox signal aborted never starts.
- Managed Cloudflare Workers do not have a sandbox binding and never offer
`codemode`.
- A plain checkout resolves pi-codemode's worker entry and `quickjs-wasi` wasm
from `node_modules`. The Docker image bundles instead, so its build emits
`codemode-worker.mjs` and `quickjs.wasm` beside `main.mjs`; the hosts picks
them up when both are present next to the entry.
- On a **workspace** (wake) turn the deployment switch `CODE_MODE_ENABLED=true`
offers `codemode` too (the channel agent's `code_mode_enabled` covers channel
turns). The sandbox host is bound either way; without the switch a managed
Cloudflare Worker offers no `codemode` at all.

### Datasets (`load_dataset`, `query_dataset`)

For weeks or months of sensor readings. Offered automatically when the agent has
workspace MCP tools and the backend provides `export_entity_samples`; the agent
itself never sees that export tool.

- `load_dataset` copies one entity's raw readings for up to 31 days into a SQLite
  file under `DATA_DIR/datasets`. The process follows the backend's cursor, so a
  month costs the model one call, not hundreds. One call loads for at most 90 s;
  the same call again continues from the last stored reading, also in a later turn.
- `query_dataset` runs one read-only `SELECT` on up to five datasets, in a separate
  process that is killed after 20 s. Results are capped at 1 000 rows and 64 KiB,
  and an incomplete dataset is reported with every answer.
- Datasets are private to one agent, are deleted after 7 days, and share a 2 GiB
  limit (oldest removed first). One reading per second for a month is about 110 MB.
  They are copies: deleting `DATA_DIR/datasets` while the agent is stopped is safe.
- Managed Cloudflare Workers have no disk and do not offer these tools.

### Python (`run_python`)

Offered on the self-host runtime when the Pyodide runtime assets are installed
(`node scripts/fetch-pyodide.mjs`, done by the Docker build, the install script
and CI). Without them the tool is not offered and one log line says so. It runs
on the same lanes as the dataset tools, needs no MCP server, and is never given
to an orchestrator (manager) turn.

- The model sends Python code (up to 32 KiB), up to five dataset ids, and an
  optional JSON `input` (up to 256 KiB) exposed as `input_data`. It gets the last
expression or the variable `result` as JSON plus stdout; numpy, pandas, scipy
  and statsmodels are available, nothing else can be installed (no network).
- Each call is a fresh Pyodide child process, killed with SIGKILL after 60 s wall
  clock or on abort. Only one runs at a time (about 550 MB RSS), the next waits
  its turn. State does not persist between calls.
- Helpers: `load(dataset_id, sql=None)` returns the dataset's `samples` as a
  pandas DataFrame indexed by UTC time (negative readings kept, non-numeric in
  `value`); `query(sql)` runs one `SELECT`/`WITH` on this call's datasets (tables
  `samples`, `d1.samples`, ...). Datasets are read in place (`mode=ro&immutable=1`)
  through hard links under `DATA_DIR/datasets/.python`, removed after the call. A
  dataset that is still incomplete, or a filesystem without hard links (exFAT),
  gets a temporary copy instead; another agent's id is refused
  exactly as `query_dataset` refuses it, and a dataset in use is not swept.
- Limits: 32 KiB stdout (cut while reading), 200 DataFrame rows returned (it says
  it was cut), NaN/Infinity become null, ~1 GiB wasm heap (`--wasm-max-mem-pages`).
  A Python error comes back with type, message, user-code line, source line,
  traceback tail and stdout so far. The whole answer is clipped like any tool
  result and says so.
- Isolation: a separate Node child started with `--permission` (read only the
  Pyodide assets and this call's staged dataset files; no write, child process,
  worker or addon), `--disallow-code-generation-from-strings`, an empty
  environment, `process.binding` stubbed to fs constants, net/dgram/dns/tls/http/
  https/http2 throwing with global fetch/WebSocket/XHR removed, and inside
  Python `js`/`pyodide_js` unimportable plus a read-only `open`. Proven in
  `packages/agent-selfhost/tests/python.test.ts`: every host and network route
  fails and a local listener receives nothing. Not promised: it is not a separate
  OS user or container (a Node/wasm engine bug could still escape), and
  `/dev/urandom` stays readable. `run_python` is classified read-only and is
  excluded from `codemode` scripts.
- Assets: `scripts/fetch-pyodide.mjs` pins Pyodide 314.0.8 and fetches the
  runtime plus the numpy/pandas/scipy/statsmodels wheel closure by sha256 into
  `packages/agent-selfhost/pyodide` (gitignored, ~42 MB). The Docker image
  copies them beside `main.mjs`; a bare-metal checkout resolves them under the
  package. The runtime never downloads anything.

### Workspace MCP tools in a channel agent

Off by default for a hand-configured agent: set `"mcp_enabled": true` in
`DATA_DIR/channel-agents.json` or tick it in the **Agent** tab to connect the
agent's workspace MCP server
(device logs and timeseries, alarm events, firmware OTA logs, GPS location
history, automations, devices) to direct channel turns. A wake turn already
connects it when the workspace agent has `mcp_enabled` set on the backend.
Requires a workspace-mode deployment with `WORKER_TOKEN`: the short-lived MCP
token is minted by `/agents/<id>/mcp-token` on the backend, unbound (no run),
so it reads the workspace and cannot change standing work. A standalone
deployment without a Worker token leaves this off.

### Local MCP server (external agents)

Point an MCP client (Claude, ChatGPT, any MCP-compatible client) at this
runtime instead of Firmngin's hosted MCP.

- Set `MCP_TOKEN` (32–256 printable ASCII, no spaces, distinct from the other
  credentials) in `.env` and restart. Requires `DATA_DIR/channel-agents.json`,
  the same local agent the `/chats` console and Discord use.
- Server URL: `POST <origin>/mcp` (the same port as `/chats`), header
  `Authorization: Bearer <MCP_TOKEN>`. Stateless Streamable HTTP: JSON-RPC over
  POST, `GET` answers 405, no session id.
- Tools: `run_agent` (`prompt`, optional `thread` and `id`; omit `thread` for
  `default`; a repeated `id` returns the duplicate notice instead of a second
  turn) and `list_agents`. Every call goes through the channel intake: local
  SQLite history per thread, the workspace's own provider, no Firmngin backend
  request, and no `mcp_enabled` workspace tools.
- The connect page at `/chats/dashboard/always-on/connect` is served by this
  host (it never redirects to `firmngin.dev`) and prints the endpoint and how to
  authenticate. The token itself is not rendered.
- Requests are refused with 401 before any protocol work when the Bearer token
  does not match `MCP_TOKEN`.

Works in workspace mode too: the endpoint runs local turns and reads nothing
from the backend.

**Reach it from another machine.** On a host/client on a private network, keep
port 8787 loopback and publish it over WireGuard or Tailscale:

```bash
# On the runtime host: serve only to the tailnet, never `funnel` (public).
tailscale serve --bg 8787
# Client URL: https://<host>.<tailnet>.ts.net/mcp
```

The client is on the same machine: use `http://127.0.0.1:8787/mcp` directly.
The connect page renders the origin it was opened on, so opening it through the
proxy shows the same URL the client should use. `tailscale funnel` opens the
port to the public internet — only do that if the client cannot join the tailnet,
and then treat `MCP_TOKEN` as a public credential.

The token stays the only auth; a leaked token lets its owner run turns, including
the local file tools when `AGENT_FILES_ENABLED=true`.

Use your local API token. Send
`Authorization: Bearer <local-token>` with requests to
`/local/v1/threads/<thread>/messages`. Keep the API on a private network or
serve it over HTTPS. The token gives access to every HTTP chat on this instance.

- `POST` with JSON `{"id":"client-message-id","content":"Hello"}` returns HTTP
  202 and the saved run ID. Retry with the same ID and content to read the
  existing run. Reusing an ID with different content returns HTTP 409.
- `GET` returns `{"items":[…]}` with the recent messages from SQLite, up to the
  configured history limit. A new thread starts when it receives a message.

Use `GET /local/v1/status` to inspect standalone runtime capabilities without
exposing secrets, `GET /local/v1/threads` to list local HTTP threads with
message counts, and `GET`/`PUT /local/v1/agent` to read or update the local
agent configuration (`name`, `model`, `provider`, `task_prompt`,
`platform_prompt`, `timezone`, `max_steps`, `history_limit`,
`web_tools_enabled`). Updates are validated, persisted atomically to
`DATA_DIR/channel-agents.json`, and applied to subsequent turns without a
restart. `id` and `workspace_id` are immutable so existing local history and
imports remain bound to the same agent.

Use `GET /local/v1/runs/<id>` for run status and `GET /local/v1/runs` for
the latest 50 runs. The queue is persisted in SQLite. On restart, queued runs
can execute and previously running jobs become `interrupted`.

Use `GET /local/v1/schedules` to list schedules and `POST` to create a schedule
with `content`, a five-field `cron` expression and an IANA `timezone`. Use
`DELETE /local/v1/schedules/<id>` to stop future occurrences. The scheduler
coalesces missed occurrences into one run per schedule. Next due times and
queued runs are recorded in one transaction.

The default agent uses `channel-agents.json` until edited through the registry.
To reuse chat history already in the same SQLite database, configure the
original workspace ID and agent ID in that file. Then send an authenticated
`POST /local/v1/threads/<thread>/import` with `{"id":"<conversation-uuid>"}`.
Use an unused thread name. Import links the existing history in place and
can be repeated with the same name and ID. It rejects another alias for the
same conversation and runs without contacting Firmngin.

### Standalone device monitoring

Configure `FIRMNGIN_INTEGRATION_ORIGIN`, a `FIRMNGIN_WORKSPACE_API_TOKEN` with
device data read and device control permissions, and a separate
`LOCAL_APPROVAL_TOKEN`. The monitoring section at `/chats` supports a numeric
threshold and one delayed check. The runtime polls device-origin state logs
through the workspace API and stores the monitor, observed value, follow-up
and approval state in SQLite. It requires fresh device evidence before
offering approval and checks the condition again before dispatch.

The operator approves or rejects with the local API token and the separate
approval token. One approval can attempt one dispatch. A lost response is
recorded as `unknown`; `accepted` means Firmngin accepted the command API call.
The runtime sends only the normal state read and approved device command
requests to Firmngin. Those operations retain their usual Firmngin audit and
device history behavior.

### Importing a legacy workspace snapshot

The backend repository contains operator scripts in `scripts/selfhost-export.sql`
and `scripts/selfhost-freeze.sql`. Export is a read-only PostgreSQL snapshot
for one workspace and agent. Use psql with `-XqAt` and variables `workspace_id`
and `agent_id`. Protect stdout as private data. Keep the original SQLite and
files volume together with the snapshot. Take a backup before importing.

Place the snapshot in `DATA_DIR/workspace-export.json`, configure matching
agent and workspace UUIDs in `channel-agents.json`, and enable
`IMPORT_WORKSPACE=1` in standalone mode. Startup records the raw snapshot
in `workspace_imports` and links chat threads by UUID in a single transaction.
An identical file is safe to import again. A different snapshot for the same
agent is rejected. Use a separate copy of the volume for a rehearsal.

The importer also converts enabled cron, interval and future one-time
schedules when the local model and task prompt match. Recurring schedules
start at the next future occurrence. Results appear in Recent runs.
With the device integration configured, the importer restores threshold,
sustained, availability, flapping and offline reminder monitors. A workspace
availability rule covers devices present at export. Link checks use up to
200 recent records per poll. History gaps can hide transitions. Adaptive
rules use the exported baseline for notifications. Adaptive control and link
rules with actions stay in review.

Simple threshold and sustained rules can start multiple plans. Each plan
tracks its own step, retry count, expiry and action budget. The runtime
checks the condition again before each dispatch and requires fresh local
approval. Already sent commands enter verification only. Ambiguous effects,
missing targets and stale plan versions block cleanup. A queued interactive
turn can resume at the thread head if no dispatch was attempted. For a legacy
tool approval whose original local SQLite volume is present, the runtime
matches the parked checkpoint and full arguments against the exported
checkpoint ID and `tool_args_sha256`. With `LOCAL_API_TOKEN` and
`LOCAL_APPROVAL_TOKEN`, the owner can call
`POST /local/v1/migration/approvals/<id>/inspect` to review the tool,
destination and arguments, then either
`POST /local/v1/migration/approvals/<id>/approve` (with
`X-Approval-Checkpoint`) to run that action once through the run journal, or
`POST /local/v1/migration/approvals/<id>/reject` to cancel it. Monitor and
follow-up deletes run against local SQLite; external MCP tool approvals use
authenticated HTTPS endpoints declared in `DATA_DIR/local-integrations.json`
under `actions`. Checkpoints without a matching local record stay blocked and
can be rejected or allowed to expire.

Use the local chat page to inspect unresolved imports or call
`GET /local/v1/migration`. Reimport the identical file to retry unresolved
rows and regenerate `conversion-report.json`. Previously converted rows are
skipped, including deleted schedules. The report contains counts by state,
the snapshot digest and unresolved IDs. Keep the original volume and export.

#### Source monitoring

All six source monitor kinds evaluate locally and store state and events in
SQLite. The poller reads the five Firmngin-backed sources
(`merchant_transaction`, `revenue`, `report`, `ai_credit` and
`automation_failure`) from `POST /api/saas/v1/business/measurements` on
`FIRMNGIN_INTEGRATION_ORIGIN` using an owner-issued `FIRMNGIN_BUSINESS_TOKEN`
with the `business:read` scope (distinct from `LOCAL_API_TOKEN` and
`LOCAL_APPROVAL_TOKEN`). The endpoint returns raw measurements only and carries
no monitor rules, thresholds, schedules or agent IDs. `external_tool` monitors
poll authenticated HTTPS `GET` endpoints configured by monitor ID in
`DATA_DIR/local-integrations.json`:

```json
{
  "workspace_id": "<workspace-uuid>",
  "agent_id": "<agent-uuid>",
  "observations": {
    "<monitor-uuid>": { "url": "https://source.example/reading", "token": "<secret>" }
  },
  "actions": {
    "<tool-name>": { "url": "https://mcp.example/mcp", "token": "<secret>" }
  }
}
```

A failed or invalid poll marks the target unhealthy (`healthy = 0`), keeps the
monitor in `review` inside `conversion-report.json`, and is never treated as a
zero measurement.

Use `GET /local/v1/sources` to inspect targets and recent reports. A trusted
local integration can also push measurements using the local API bearer token
at `POST /local/v1/sources`. Send the returned `monitor` and `target`, a stable
event `id`, a UTC ISO timestamp `at` ending in Z, and `value`. Deliver observations
in ascending timestamp and ID order. For transactions send the amount, for
revenue send percentage change, for automation failures send the count in
the configured window, for credit send the balance and for external tools
send the observed value. Revenue and reports require a unique `period`.
Reports also require `report` text and the configured metric as `value` when
conditional. Reimport after each target has received healthy data. Verify the
feed continues independently before cleanup. These observations cannot issue
controls.
The optional freeze script installs database write guards for a whole
self-hosted workspace. It requires a maintenance window with all producers
drained, including scheduled dispatch, monitor and follow-up workers.
It affects every agent in the workspace. It retains existing source rows.
To lift the guard remove the workspace entry from `selfhost_local_workspaces`
while writers are stopped. Never activate both schedulers for the same work.

After a verified backup and a successful final import, the operator can use
`scripts/selfhost-cleanup.sql` with psql variables `workspace_id`, `agent_id`
and `report` (the full JSON conversion report). This permanently removes the
selected agent and related workflow data. The transaction checks the frozen
workspace, recomputes the source digest, and blocks on outstanding review
items, live agent tokens, channel references or billing records. Keep all writers stopped
throughout cutover. Treat the report as operator-controlled input.

A chat-app message can drive the agent directly, without Firmngin in the
message path. The agent is defined by a local file, `<DATA_DIR>/channel-agents.json`
(absent = channels off; a present but invalid file fails boot with one line
naming the file and the field):

```json
{
  "agent": {
    "id": "assistant",
    "workspace_id": "optional uuid",
    "name": "Asisten",
    "model": "openai/gpt-4o-mini",
    "provider": "openrouter",
    "task_prompt": "You are a helpful assistant.",
    "platform_prompt": "",
    "timezone": "Asia/Jakarta",
    "skills": [],
    "web_tools_enabled": false,
    "code_mode_enabled": false,
    "max_steps": 8,
    "history_limit": 20
  }
}
```

`model` and `task_prompt` are required; `id` defaults to `local`, `name` to the
id, `history_limit` to 20 (1..200), and `max_steps` left unset uses `MAX_STEPS`
(or 8).

Set `DISCORD_BOT_TOKEN` to switch on the Discord gateway adapter (outbound
WebSocket only — no public URL). `DISCORD_CHANNEL_IDS` is an optional
comma-separated allowlist of channel ids that may talk to the bot without
mentioning it; DMs and messages that `@mention` the bot are always answered.
Replies go through Discord's REST API with a reference to the triggering
message. When the token is absent the adapter is simply not created.

Conversation history lives only in the local `chat.sqlite` (`chat_messages`, the
same JSON body shape as backend-written chat storage, plus the channel binding
and message dedupe tables). The path never calls Firmngin for message content,
queue or history: each turn runs against the deployment's own provider key, and
the local `recall_thread`/`memory` tools read that same table. A failed turn
answers one short sentence instead of throwing, and the user's message stays
stored.

## Analytics

The self-hosted runtime includes a built-in analytics dashboard at
`http://localhost:8787/ui/analytics` (also `/analytics` redirects there) and a
JSON API at `/ui/analytics/api/overview?range=7d` (`1h`, `24h`, `7d`, `30d`,
`90d`; default `7d`). The page splits the dashboard into two contexts:
**Hardware** (CPU, memory and disk cards plus their usage charts) and
**Tokens** (token and OpenRouter credit cards, stacked token usage and request
volume by model or agent, and a tokens-per-agent table).
Everything is collected locally in `DATA_DIR/analytics.sqlite`; no data leaves
the host. The dashboard is served by the runtime itself (no external CDN or
assets) and is independent of the chat UI image. It embeds Plus Jakarta Sans
(the same font as the dashboard) inline as a data URI; the page CSP allows only
`font-src data:`. It has the same access model as
`/ui/config` and the chat shell: loopback-only by default, so put TLS and auth in
front if you publish the port.

When `MODEL_PROVIDER=openrouter`, the dashboard also shows an OpenRouter credit
card. The runtime fetches `GET https://openrouter.ai/api/v1/credits` server-side
with the deployment's provider key (the key is never sent to the browser),
caches the answer for 60 seconds (failures included) and serves it at
`/ui/analytics/api/credits` with the same access model as the page. A failed
lookup shows the card as unavailable; every other provider hides the card. That
lookup is the only outbound call analytics makes.

What is recorded:

- CPU/RAM/disk samples (with uptime) every `ANALYTICS_SAMPLE_INTERVAL_MS`.
- Token usage from each completed model answer (prompt/completion counts,
  duration, agent, conversation, model) — never per streaming delta.

Retention is enforced inside SQLite: rows older than `ANALYTICS_RETENTION_DAYS`
are deleted, and if the file (including its WAL) exceeds `ANALYTICS_MAX_BYTES`
oldest rows are rotated in batches until it fits. Deletes run incremental
vacuum and a `TRUNCATE` WAL checkpoint so the file actually shrinks. Only one
log line is written when a prune removes data.

| Variable | Default | Meaning |
|---|---|---|
| `ANALYTICS_ENABLED` | `true` | Set to `false` to disable the store, sampling and UI routes (no `analytics.sqlite` is created). |
| `ANALYTICS_SAMPLE_INTERVAL_MS` | `30000` | System sample interval, 5000..3600000 ms. |
| `ANALYTICS_RETENTION_DAYS` | `90` | Age limit for samples and usage events, 1..3650 days. |
| `ANALYTICS_MAX_BYTES` | `104857600` (100 MiB) | File size cap (DB + WAL), 1 MiB..10 GiB; oldest rows are removed first. |
| `APP_BUILD` | empty | Optional build commit shown by health (`build`), `/ui/config` and the analytics page; the image build supplies it automatically. |

All analytics settings stay in the process and are not forwarded to the Worker
env. When analytics is enabled, `/ui/config` also returns `version`,
`build` (when set) and `analytics_url: "/ui/analytics"`. The dashboard is
reachable from the chat UI's self-hosted server menu (Analytics) or directly at
`/ui/analytics`.

## Versioning

There is one version source: `APP_VERSION` in
`packages/worker-cf/src/runtime/version.ts`. The Worker derives
`WORKER_VERSION` (`firmngin-data-agent-worker/<version>`) from it, and both
`package.json` files carry the same version.

- GitHub Releases are tagged `worker-<sha12>` (backend contract) and titled
  `Worker v<version> (<short sha>)`; release notes include `version: v<version>`.
- The self-host image carries OCI label `org.opencontainers.image.version` and
  passes the commit as `APP_BUILD` (exposed in the container as `APP_BUILD`,
  forwarded to the Worker env as `BUILD_SHA`).
- The running version/build appears in the boot log, health JSON
  (`GET /` returns `version` and `build` when set), `/ui/config`, and the
  analytics page badge.

## 4. Verify in Firmngin

The runtime sends its pairing payload as the first frame on the socket
(`hello`), so Firmngin knows it is there without calling anything. **Setup
Selfhosted** refreshes the connection status automatically: the deployment reads
`connected` while the socket is up and `degraded` when it drops, with wakes
queued until it reconnects.

If it stays `pending`, the log names the reason. The socket dials
`wss://api.firmngin.dev/api/v1/agent-runtime/worker/connect` with the Worker token
and reports the pairing result on that connection (`data_agent.runtime.connect.*`
lines on the backend, `runtime connected to backend (outbound)` on your server).

What arrives on the socket, and what comes back:

| Route | Method | What happens |
|---|---|---|
| `/v1/wake` | `POST`, signed | claims the turn and streams the run: `accepted`, deltas and tool calls as they happen, `{type:"heartbeat"}` every 15s, then `complete` or `error`. `503 WAKE_NOT_CONFIGURED` means the token settings are wrong. |
| `/v1/schedules` | `POST`, signed | the backend's push naming the agents whose schedule set changed |
| `/v1/steer` | `POST`, signed | the owner's mid-turn message, bound to its own path so a wake signature cannot be replayed here |
| `/v1/chat-storage` | `POST`, signed | the backend's read relay for conversations |
| `/` | `GET` | health JSON (or the landing page for `Accept: text/html`); never claims, syncs or starts a turn. Local only in outbound mode. |

Every one of them is the same signed request inbound mode serves: the frame
carries the method, path, headers and body, so the signature check, the run
journal and the steering rules are the code paths that were already there. A
dropped socket cuts a running stream exactly like a dropped HTTP connection; the
run journal's fence decides what may execute again, and the backend's dispatch
outbox retries the wake once the socket is back. On shutdown the runtime drains
in-flight turns for up to 30s: a new `/v1/wake` on the socket is answered
`runtime draining` while `/v1/steer` and the other routes are still served, then
what is left is aborted and the socket closes.

In inbound mode the wake response is a live stream, so nothing between the
backend and this process may buffer it. Cloudflare Tunnel and ngrok pass it
through; a reverse proxy may not (Caddy, for one, buffers by default and only
auto-flushes `Content-Type: text/event-stream`, while this stream is
`application/x-ndjson`). If deltas only arrive when the turn ends, a buffering
hop is in the way. Outbound mode has no such hop.

## 5. Scheduling caveat

Schedules belong to the process, so a stop, a restart or a reboot pauses them.

At boot the runtime fires **at most once** for a schedule that came due while it
was down, and only when the gap is inside `SCHEDULE_CATCHUP_MAX`
(milliseconds, default `3600000` = one hour). Beyond that window the occurrence
is skipped and logged as `{ event: 'schedule.skipped', gap }`. Missed
occurrences are never backfilled — the next one is computed from the previous
occurrence, so the phase never drifts. Otherwise: a weekend of downtime means a
weekend of work that does not run, which is deliberate — replaying a hundred
stale turns is worse than replaying none. Raise `SCHEDULE_CATCHUP_MAX` only if
you want a longer outage to resume with one catch-up run instead of waiting for
the next occurrence.

A cron schedule authored on the owner's clock is a **chain of dated
occurrences**, not a platform cron: `syncSchedules` arms the next instant, and
`enqueueDueRun` arms the one after it *before* it calls the backend — so a failed
enqueue, a retry, or an occurrence skipped as too stale never ends the chain. The
arithmetic is the same code on both hosts (`runtime/timezone.ts` and
`durable/object-core.ts`); Cloudflare's alarm firing late and this process being
off only change *when* the occurrence runs, never whether the schedule survives.

## 5a. Timezones: the owner's clock, not the server's

The container runs in UTC and its owner usually does not. Three things follow,
and none of them reads `process.env.TZ` or the host clock's zone:

- **A schedule is authored in an IANA zone.** `agent_schedules.timezone` travels
  to the runtime with the cron expression (`/v1/schedules` → `syncSchedules`) and
the expression is evaluated on that wall clock, DST-correct: a `0 9 * * *` in
`Asia/Jakarta` fires at 02:00Z every day; the same in `America/New_York` fires at
14:00Z before the change and 13:00Z after it, still 09:00 locally. A local time
that a spring-forward skips does not run at all (cron semantics, not "shifted");
a local time that happens twice fires once, at the earlier instant. An interval
is a duration and a `once` row is an absolute instant, so neither carries a zone.
- **The clock the model reads is the owner's.** The claim carries the owner's
  profile zone; the system prompt renders `Now: …[Asia/Jakarta] — Thursday — UTC
  …` and says which zone every time it shows must be in — while everything it
stores or sends stays UTC ISO-8601.
- **UTC is the stated fallback.** No zone, an empty one, or a name the platform's
  zone database does not know renders as `UTC` *and says so* in the prompt, rather
  than letting the model assume the container's zone is the owner's.

Pointers that are cheaper to read than to rediscover: `runtime/timezone.ts`
(zone math, cron in a zone), `durable/object-core.ts` `syncSchedules` /
`armNextCronOccurrence`, and `pi/prompt.ts` (`promptClock`).

## 6. Backup

`chat.sqlite` runs in WAL mode, so copying the single file is not a consistent
snapshot. Two safe options for the database (the compose project's volume is
`<project>_data` — `always-on-agent_data`, since compose names it after the
folder — unless you renamed the
directory or set `COMPOSE_PROJECT_NAME`):

**Live snapshot, no downtime** — SQLite's online backup API, shipped inside the
image (no extra tooling, no second writer — `node:sqlite` needs a database
object, not a path):

```bash
mkdir -p backups
docker compose exec agent node -e \
  "const s=require('node:sqlite');s.backup(new s.DatabaseSync('/data/chat.sqlite'),'/data/chat-backup.sqlite')" \
  && echo snapshot written
docker cp "$(docker compose ps -q agent):/data/chat-backup.sqlite" backups/chat-$(date +%F).sqlite
docker compose exec agent rm /data/chat-backup.sqlite
```

The `sqlite3` CLI equivalent is `sqlite3 /data/chat.sqlite ".backup <dest>"` —
`.backup` is the same API, so use whichever you have.

**Attachments** — `/data/files` is a plain directory tree; copy it with
`rsync` when the volume path is readable on the host (Linux):

```bash
sudo rsync -a /var/lib/docker/volumes/always-on-agent_data/_data/files/ backups/files/
```

or through a throwaway container anywhere (macOS, remote hosts):

```bash
docker run --rm -v always-on-agent_data:/data:ro \
  -v "$PWD/backups:/backup" alpine:3 cp -a /data/files /backup/
```

**Offline copy** — `docker compose stop agent`, copy the whole volume, start
again. The lock is a kernel-held SQLite transaction on `.lock.sqlite`, not
stored ownership: copying the volume carries no stale lock and the copy boots
normally. A leftover `.lock` file from an older version is ignored and does not
need to be deleted.

**Restore** — stop the agent, write `chat.sqlite` and `files/` back into the
volume, start the agent. No lock file needs to be removed: the kernel releases
it when the process dies. Restoring over a *running* agent is data loss: two
processes, one file.

## 7. Upgrade

```bash
docker compose pull
docker compose up -d
```

That fetches the image named in `docker-compose.yml` — `latest` by default, so
edit the tag there to a `sha-…` one if you want upgrades to be deliberate. If you
build locally
(`docker compose up -d --build`), the equivalent is:

```bash
docker compose build --pull && docker compose up -d
```

Either way compose replaces the container on the same volume: the old process
drains in-flight streams for up to 30s (`stop_grace_period: 40s`), closes SQLite
and releases the lock, then the new one takes it. **One writer only** — never run
a second agent container against the same volume and never
`docker compose up --scale agent=2`; the process refuses to start twice, by
design. Keep the `data` volume named and reused across upgrades; a new project
name means a new, empty volume.

## 8. Troubleshooting

| Symptom | Cause |
|---|---|
| `self-host: missing required environment: …` in the log, container restarting | `.env` missing, or a required variable empty (the compose `env_file` is optional on purpose, so the process — not compose — reports what is wrong) |
| `data directory /data is already in use (lock: /data/.lock.sqlite)` | another live agent process or container on the same volume. The lock is a kernel-held SQLite exclusive transaction, so a crashed process (SIGKILL, OOM, power loss) releases it automatically and a restart succeeds with no file to delete. Check `docker compose ps` for a second instance |
| `runtime connected to backend (outbound)` never appears | no outbound HTTPS to `URL_SERVICES`, or the token is a placeholder: the socket is the only thing that has to work |
| the deployment reads `degraded` after a restart | expected while the process is down: wakes are queued and delivered when it dials in again. Still `degraded` with the process up means the socket is not completing the handshake — check its log line |
| tunnel/proxy answers `502` (inbound mode only) | the agent is not up or not healthy: `docker compose logs agent`, `docker compose ps`; the tunnel must target `http://localhost:8787` |
| `503 WAKE_NOT_CONFIGURED` on `/v1/wake` (inbound mode) | `WORKER_BASE_URL` / `WAKE_CALLBACK_URL` rejected at boot, or the token is a placeholder |
| signed wakes all rejected | `WORKER_TOKEN` is not the real `fng_aow_…` token — the signing key is derived from it, on both transports. Fix it and restart |
| deltas and heartbeats only arrive when the turn ends (inbound mode only) | a buffering proxy: keep `flush_interval -1` on the reverse proxy, and disable any compression in front of `/v1/wake` |
| `fngin` reports the port or data directory is "already in use" | the agent is already running on this machine: the lock allows one process per data directory. Check with `fngin status`, and use `fngin restart` to apply changes or `fngin stop` first. Do not start a second copy |

## Logging

Container logs are one JSON object per line; `LOG_LEVEL` in `.env` controls how
much is written and defaults to `info`:

| Level | What it shows |
|---|---|
| `error` | failures that need action (invalid configuration, failed runs, rejected registrations) |
| `warn` | degraded but surviving paths (unconfirmed reports, compaction fallbacks, dropped stream chunks) |
| `info` (default) | startup line, run start/finish one-liners, schedule sync, warnings and errors |
| `debug` | per-run stage timings (`mcp_preflight`, `provider_first_delta`, `first_delta_backend_flush`, `engine_summary`) and successful invocation/handshake/heartbeat traces |
| `off` | nothing |

The 65-second health registration probe is silent at `info`: its invocation,
handshake start and handshake response lines are `debug`. Repeated identical
registration/handshake failures collapse to one line per 5 minutes with a
`repeated` count, and lines are capped at 4000 characters. Set
`LOG_LEVEL=debug` temporarily when diagnosing a turn; no token, prompt or
request body is ever logged at any level.

**Optional: OTLP tracing.** Set `OTEL_EXPORTER_OTLP_ENDPOINT` to a valid
`https` traces URL (e.g. `https://collector.example.com/v1/traces`) to export
one OTLP/HTTP JSON trace per run — a root `invoke_agent` span with `chat` and
`execute_tool` children using the GenAI attribute names; `OTEL_SERVICE_NAME`
defaults to `always-on-agent`. The process reads the same variables as the
Worker (`agent-selfhost/src/env.ts` forwards them), sends one best-effort
export at turn end after the terminal report, and carries no key, token,
prompt text or tool arguments in the spans. Unset (or not `https`) disables it,
with no extra request.

## 9. Notes on the image

- The build context is the repository root; `.dockerignore` keeps `.env` and
  `.env.production` out of it, but `node_modules/` and `.git/` are still uploaded
  on a local build (`docker compose up -d --build`) — build from a clean checkout
  if that matters. The published image is built in CI from a fresh checkout.
- `npm ci` runs against the single workspace lockfile, so the same
  `package-lock.json` produces the same dependency tree and the same bundle. Pin
  `node:22-bookworm-slim` by digest if you want bit-reproducible images.
- The runtime image contains no `node_modules` at all: one bundle, Node,
  `/data` and the small `/ui` SPA tree. `HEALTHCHECK` is `GET /` on `$PORT`
  through Node's own `fetch` with `Accept: application/json`, so it always
  reaches the Worker health route (not the UI) and the image needs no `curl`.

## 10. One writer, and when to split the database

`chat.sqlite` has exactly one writer at a time. That is not a bug to tune away:
Durable Objects give each agent a single-threaded strand, and the runtime
reproduces it with one in-process mutex per agent, so a turn's transactions are
already serialized. Reads are not blocked (WAL), and every model call happens
*outside* a transaction, so the write lock is held for milliseconds, not seconds.

Two facts worth knowing before you reach for a bigger hammer:

- **One connection per process, by design.** `node:sqlite` is synchronous: a
  `BEGIN IMMEDIATE` that waits for the lock blocks the event loop, so nothing in
  this process can run the COMMIT that would release it. A second handle to the
  same file does not queue — it stalls, then fails when the timeout expires. That
  is why the process opens one connection and shares it, and why the single-instance
  lock refuses a second process on the same data directory.
- **`SQLITE_BUSY_TIMEOUT_MS` is about other processes.** Default `5000`. It is the
  wait a `sqlite3 .backup`, a CLI, or your own maintenance script gets while the
  runtime holds the write lock. Raise it if a backup keeps tripping it.

**Escalation trigger for one database per agent.** Do not split preemptively; split
when the numbers say so. Split when either is true for a full day:

1. you see `sqlite: database is locked` in the logs (it names this section), or
2. p95 time-to-first-token for a turn grows with the number of *concurrently
   active* agents rather than with model latency.

The seam already exists: object state is scoped by `durableObjectName()`, so moving
each agent's state to its own file is a change in `storage.ts`, not in the object
logic. What it costs is real, which is why it is not done now: a backup becomes N
files instead of one, and any query that spans agents has to be rewritten.

## 11. Without Docker

The runtime is a Node 22 process; Compose only packages it. Two ways to
run it on a host, and both were verified to answer `GET /` with `200`:

**From source.** Needs the workspace's `node_modules` (`npm ci` at the repository
root, one lockfile for the whole workspace):

```bash
node --experimental-transform-types --disable-warning=ExperimentalWarning \
  --import ./packages/agent-selfhost/src/register-node-loader.mjs \
  packages/agent-selfhost/src/main.ts
```

`--experimental-transform-types` is required for a source run: `object-core.ts`
uses a TypeScript parameter property, which strip-only mode refuses. The loader
resolves the Worker's extensionless relative imports and maps its Cloudflare
runtime module to the self-host stub.

**As one bundle.** No `node_modules` at runtime, nothing to compile on the
server, and the same bytes the image runs:

```bash
npm ci
node_modules/.bin/esbuild packages/agent-selfhost/src/main.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --alias:cloudflare:workers=./packages/worker-cf/tests/support/cloudflare-workers-stub.mjs \
  --outfile=main.mjs
node --disable-warning=ExperimentalWarning main.mjs
```

Put both `main.mjs` and the environment on the host. `systemd` then owns the
process (one unit, one `DATA_DIR`):

```ini
[Unit]
Description=Firmngin always-on agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=agent
WorkingDirectory=/srv/agent
EnvironmentFile=/etc/agent.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning /srv/agent/main.mjs
Restart=always
RestartSec=2
# The process drains in-flight waitUntil work for up to 30s before exiting.
KillSignal=SIGTERM
TimeoutStopSec=40
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/agent/data

[Install]
WantedBy=multi-user.target
```

`EnvironmentFile` is not a shell script: write `NAME=value` lines, no `export`,
no quotes. Reserve the data directory for one process, because the runtime holds
an exclusive SQLite lock file and a second start refuses immediately.

TLS is only the tunnel's or reverse proxy's job in inbound mode. With Caddy, for
example:

```
agent.example.com {
	reverse_proxy 127.0.0.1:8787 {
		# /v1/wake answers with SSE and a 15s heartbeat; buffering breaks it.
		flush_interval -1
	}
}
```
