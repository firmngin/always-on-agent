# Self-hosting the Always-On Agent

The self-hosted runtime is the same Worker source, unchanged, running as a Node
22 process: `node:http` takes the place of the Worker's `fetch`, `node:sqlite`
takes the place of D1, a directory takes the place of R2, and the process's own
scheduler takes the place of Durable Object alarms. Firmngin still drives it —
it pushes each queued data-agent turn to a signed `POST /v1/wake` — but the
process and your data live on your machine.

| Path | What lives there |
|---|---|
| `Dockerfile` | two stages: one `npm ci` over the workspace, one esbuild bundle, and a runtime image of Node plus that one file |
| `docker-compose.yml` | `agent` (no published port) + `caddy` (TLS, the only ingress), one named volume for `/data` |
| `Caddyfile` | Let's Encrypt for one hostname, un-buffered reverse proxy to `agent:8787` |
| `.env.example` | every variable the process reads, with the required ones marked |

Nothing under `packages/` was changed to make this work: the image builds
`packages/agent-selfhost/src/main.ts` into a single `main.mjs` at build time
(esbuild, pinned through the lockfile) instead of shipping
`--experimental-transform-types`, because the sources use TypeScript parameter
properties, which Node's strip-only mode rejects.

## 1. Prerequisites

- Docker Engine with the Compose v2 plugin (`docker compose version`). The
  standalone `docker-compose` v2 binary works the same — substitute it below.
- A DNS name for the runtime (an `A`/`AAAA` record) pointing at this machine,
  with TCP 80 and 443 reachable. Caddy needs 80 for the ACME challenge and the
  https redirect; that is the only reason 80 is published.
- The workspace token from the Firmngin deploy card (AI Agents → Always-On
  Agent → Deploy Worker) and an API key for your model provider (BYOK).

Then put the repository on that host:

```bash
git clone https://github.com/firmngin/cloudflare-always-on-agent.git
cd cloudflare-always-on-agent
```

## 2. Configure

```bash
cp .env.example .env
chmod 600 .env            # it holds your provider key and workspace token
$EDITOR .env
```

Four values are required and checked at boot; the process refuses to start with
one line naming everything that is missing, instead of serving and failing every
run later:

| Variable | Notes |
|---|---|
| `WORKER_TOKEN` | the real `fng_aow_…` token: the wake signing key is derived from it |
| `PROVIDER_MODEL_API_KEY` | or the legacy `MODEL_API_KEY` |
| `URL_BACKEND` | `https://api.firmngin.dev` for production |
| `WORKER_BASE_URL` | **a bare https origin**, e.g. `https://agent.example.com` — no path, no trailing slash, no query; anything else is rejected at boot. `WAKE_CALLBACK_URL=https://<host>/v1/wake` is the legacy alternative |

`DATA_DIR` and `PORT` are pinned in `docker-compose.yml` (`/data`, `8787`)
because the volume mount and Caddy's upstream assume them; `.env.example` shows
the same values for a bare-metal `node main.mjs` run. Everything else in the
file is optional and commented.

## 3. Deploy

```bash
docker compose up -d --build
docker compose ps                    # agent should reach (healthy)
docker compose logs -f agent         # self-host: listening on … data=/data
docker compose logs -f caddy         # certificate obtained on the first https request
```

`/data` is the only writable path in the agent container (the root filesystem is
read-only and the process runs as the unprivileged `node` user). It holds
`chat.sqlite`, `files/` and `.lock`.

Smoke test — `GET /` is the health route and answers JSON:

```bash
curl -s https://agent.example.com/ | python3 -m json.tool
```

```json
{ "ok": true, "version": "firmngin-data-agent-worker/2.7.0", "environment": "production",
  "backend": "https://api.firmngin.dev", "token_configured": true, "configured": true,
  "model_provider": "openrouter", "wake_configured": true,
  "chat_storage_ready": true, "wake_url_source": "worker_base_url" }
```

`chat_storage_ready` should be `true` in the self-hosted deployment: SQLite and
the files directory are always bound. `wake_configured: false` means
`WORKER_BASE_URL` was rejected or is empty.

## 4. Point Firmngin at it

The signed ingress URL is:

```text
https://<AGENT_HOSTNAME>/v1/wake
```

The runtime derives that from `WORKER_BASE_URL` — you never type the path. To
register it, send the handshake: **one `GET /`** on the public hostname. Every
health request (throttled to at most once a minute per process) makes a
best-effort `POST {URL_BACKEND}/api/v1/agent-runtime/worker/handshake` with
`Authorization: Bearer <WORKER_TOKEN>`, carrying the runtime version, a nonce,
the selected provider and — once the wake URL resolves — `wake_url` together
with `wake_secret`, the signing key derived from your workspace token. That is
how the Firmngin backend learns both the URL and the key, so the `curl` above
is also the last setup step. The response body of `GET /` reports what was
registered (`wake_url_source`), not whether the backend accepted it — the
outcome is in the logs as `runtime.handshake.response`.

Signatures are **path-bound**: the backend signs `/v1/wake` exactly, so the
public URL must be `https://<host>/v1/wake` with nothing stripped or added. A
proxy that rewrites the path or appends a query string breaks every wake.

What Firmngin calls, and what it gets back:

| Route | Method | What happens |
|---|---|---|
| `/v1/wake` | `POST`, signed | claims the turn and streams the run: `accepted`, deltas and tool calls as they happen, `{type:"heartbeat"}` every 15s, then `complete` or `error`. `503 WAKE_NOT_CONFIGURED` means the URL settings are wrong. |
| `/v1/schedules` | `POST`, signed | the backend's push naming the agents whose schedule set changed |
| `/v1/steer` | `POST`, signed | the owner's mid-turn message, bound to its own path so a wake signature cannot be replayed here |
| `/v1/chat-storage` | `POST`, signed | the backend's read relay for conversations |
| `/` | `GET` | health JSON (or the landing page for `Accept: text/html`); never claims, syncs or starts a turn |

The wake response is a live stream, so nothing between the backend and this
process may buffer it. The `Caddyfile` sets `flush_interval -1` for exactly that
reason: Caddy buffers by default and only auto-flushes
`Content-Type: text/event-stream`, while this stream is `application/x-ndjson`.
If deltas only arrive when the turn ends, a buffering hop is in the way.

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

## 6. Backup

`chat.sqlite` runs in WAL mode, so copying the single file is not a consistent
snapshot. Two safe options for the database (the compose project's volume is
`<project>_data` — `cloudflare-always-on-agent_data` unless you renamed the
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
sudo rsync -a /var/lib/docker/volumes/cloudflare-always-on-agent_data/_data/files/ backups/files/
```

or through a throwaway container anywhere (macOS, remote hosts):

```bash
docker run --rm -v cloudflare-always-on-agent_data:/data:ro \
  -v "$PWD/backups:/backup" alpine:3 cp -a /data/files /backup/
```

**Offline copy** — `docker compose stop agent`, copy the whole volume, start
again. A whole-volume copy contains `.lock`; delete it before that copy is
booted, or the process refuses to start with the pid that held it.

**Restore** — stop the agent, write `chat.sqlite` and `files/` back into the
volume, remove any `.lock`, start the agent. Restoring over a *running* agent is
data loss: two processes, one file.

## 7. Upgrade

```bash
docker compose pull          # when AGENT_IMAGE names a registry tag you push to
docker compose up -d
```

With the locally built default tag, replace those two lines with:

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
| `data directory /data is already in use by pid N` | a second container on the volume, or a `.lock` left by `SIGKILL`. Confirm no other container uses the volume, then remove `/data/.lock` |
| Caddy answers `502` | the agent is not up or not healthy: `docker compose logs agent`, `docker compose ps` |
| no certificate / ACME errors in the Caddy log | `AGENT_HOSTNAME` does not resolve to this machine, or 80/443 are not reachable |
| `503 WAKE_NOT_CONFIGURED` on `/v1/wake` | `WORKER_BASE_URL` / `WAKE_CALLBACK_URL` rejected at boot, or the token is a placeholder |
| signed wakes all rejected | `WORKER_TOKEN` is not the real `fng_aow_…` token — the signing key is derived from it. Fix it, restart, then `curl https://<host>/` once to re-register the new key |
| deltas and heartbeats only arrive when the turn ends | a buffering proxy: keep `flush_interval -1` on the reverse proxy, and disable any compression in front of `/v1/wake` |

## 9. Notes on the image

- The build context is the repository root and no `.dockerignore` is committed,
  so `node_modules/` and `.git/` are uploaded on every build. Add one
  (`node_modules`, `.git`, `backups`, `data`) or build from a clean checkout.
- `npm ci` runs against the single workspace lockfile, so the same
  `package-lock.json` produces the same dependency tree and the same bundle. Pin
  `node:22-bookworm-slim` by digest if you want bit-reproducible images.
- The runtime image contains no `node_modules` at all: one bundle, Node, and
  `/data`. `HEALTHCHECK` is `GET /` on `$PORT` through Node's own `fetch`, so the
  image needs no `curl`.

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

The runtime is a Node 22 process; Compose only packages it with Caddy. Two ways to
run it on a host, and both were verified to answer `GET /` with `200`:

**From source.** Needs the workspace's `node_modules` (`npm ci` at the repository
root, one lockfile for the whole workspace):

```bash
node --experimental-transform-types packages/agent-selfhost/src/main.ts
```

`--experimental-transform-types` is required for a source run: `object-core.ts`
uses a TypeScript parameter property, which strip-only mode refuses.

**As one bundle.** No `node_modules` at runtime, nothing to compile on the
server, and the same bytes the image runs:

```bash
npm ci
node_modules/.bin/esbuild packages/agent-selfhost/src/main.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --alias:cloudflare:workers=./packages/worker-cf/tests/support/cloudflare-workers-stub.mjs \
  --outfile=main.mjs
node main.mjs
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
ExecStart=/usr/bin/node /srv/agent/main.mjs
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
no quotes. Reserve the data directory for one process, because the runtime takes
a lock file and a second start refuses with the holding pid.

TLS is then the reverse proxy's job. With Caddy, the same directives the shipped
Caddyfile uses:

```
agent.example.com {
	reverse_proxy 127.0.0.1:8787 {
		# /v1/wake answers with SSE and a 15s heartbeat; buffering breaks it.
		flush_interval -1
	}
}
```
