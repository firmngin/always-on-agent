# Two ways to run the same runtime

This repository ships one agent runtime that runs on two hosts. The Cloudflare
Worker is `packages/worker-cf`; the self-hosted Node service is
`packages/agent-selfhost`, and it runs **that same source** rather than a copy of
it. A fix to the agent loop, a tool, a skill, the journal or the object core
lands in both, because there is only one of each.

Deploy instructions live in [README.md](../README.md) for Cloudflare and in
[self-host.md](self-host.md) for a VPS. This page is the comparison: what is the
same, what is genuinely different, and when to pick which.

## What is identical

| Concern | Where it lives | Why it cannot drift |
|---|---|---|
| Signed protocol (`POST /v1/wake`, `/v1/schedules`, `/v1/chat-storage`, `GET /`) | `packages/worker-cf/src/runtime/wake-{auth,route,security}.ts` | byte-identical v1 contract; the backend is not modified to talk to either |
| Wake signing key | derived from `WORKER_TOKEN` (HMAC, domain-separated) | one derivation, both hosts |
| Agent loop, both engines (`pi`, `builtin`) | `packages/worker-cf/src/pi/*` | same files |
| Tool registry, paid-tool aliases, skill unlocks | `packages/worker-cf/src/pi/{agent-tools,skills}.ts` | same files; a tool name is a wire contract |
| Wake gate, steer inbox, run journal fence, pending reports, schedule sync | `packages/worker-cf/src/durable/object-core.ts` | one object core, two thin adapters (`durable/agent.ts`, `agent-selfhost/src/object.ts`) |
| Compaction, recall, context budget | `packages/worker-cf/src/runtime/*` | same files |
| Prompts and skill text | `packages/worker-cf/src/pi/prompt.ts` | same file |

`tests/parity/` is the proof, not the argument: it runs a scenario under
Miniflare (the real Worker, its Durable Object, D1 and R2) and under the real
self-host runtime, records every outbound request as a normalised JSONL line, and
asserts the two traces are equal. Three scenarios are covered today — a plain
turn (6 steps), a turn where the model calls an MCP tool (15), and a steered turn
(8). Run it after touching either host, either engine, or the object core:

```bash
node --experimental-transform-types \
  --import ./packages/worker-cf/tests/support/register-ts.mjs \
  --test 'tests/parity/*.test.ts'
```

## What is genuinely different

| Concern | Cloudflare Worker | Self-hosted Node |
|---|---|---|
| Compute | an isolate per invocation, scaled by Cloudflare | one Node 22 process on one machine |
| Agent state | Durable Object, `ctx.storage.transaction` | one SQLite file, `BEGIN IMMEDIATE`, one in-process mutex per agent |
| Chat storage | D1 (`CHAT_DB`) | the same SQLite file, through a D1-shaped driver |
| File objects | R2 bucket (`CHAT_FILES`) | `<DATA_DIR>/files/<workspace>/<conversation>/<key>` |
| Schedules | Durable Object alarm + the `agents` Scheduler, durable across eviction | an in-process timer over a `cf_agents_schedules`-shaped table |
| A schedule missed while down | the alarm fires late | fires **once** if the gap is within `SCHEDULE_CATCHUP_MAX` (default 1 hour), otherwise skipped and logged; occurrences are never backfilled |
| Concurrency across agents | real parallelism — one object each | writes serialize on the single writer; reads are concurrent (WAL), and every model call happens outside a transaction |
| Ingress and TLS | `workers.dev` or a custom route, certificate managed | your own reverse proxy and certificate (the shipped `Caddyfile` gets one from Let's Encrypt) |
| Secrets | `wrangler secret` / the deploy card | `.env`, read at boot, `chmod 600` |
| Per-invocation subrequest cap | 50 on Workers Free, 10,000 on Paid | no platform cap, but the Worker's own `SUBREQUEST_BUDGET` still defaults to the Free floor of 50 — set it |
| Deploy | one click, or `wrangler deploy` | `docker compose up -d` |
| Upgrade | the backend installs a pinned release bundle and redeploys | `docker compose pull && docker compose up -d` |
| Backup | D1 snapshots and the R2 bucket | `sqlite3 .backup` plus `rsync` of `/data/files` |
| Scaling | automatic | vertical, one container per data volume — never two |
| Cost | Cloudflare quotas, D1 and R2 charges | a VPS bill and your own operations time |
| Failure domain | Cloudflare's | your machine's |

Two consequences worth stating plainly:

- **Latency is not symmetric.** A Worker runs near the caller; a single VPS runs
  near one region. Since the backend signs a wake and waits for the stream, the
  backend-to-runtime hop dominates. Put the box near the backend, not near users.
- **One writer is the ceiling, and it is deliberate.** Splitting the database per
  agent buys parallel writes at the cost of N files to back up and rewritten
  cross-agent queries. The two measurable conditions that justify it are in
  [self-host.md § 10](self-host.md).

## How the backend finds either one

Both modes are one row per workspace (`agent_deployments`), and the mode is the
difference:

| Mode | Registered by | Wake URL |
|---|---|---|
| `customer_byoc` | the Cloudflare OAuth deploy | derived from the Worker it just uploaded |
| `selfhost` | the setup wizard creates a token, then the runtime reports its public URL | `<origin>/v1/wake` |

A `selfhost` row is only `connected` after the backend's `GET /` probe answers
with `ok:true`, `wake_configured:true`, and its own `backend` URL. That proves the
origin is live and pointed at this backend. It does **not** prove workspace
ownership — the probe returns no workspace id — so binding happens when the
runtime pairs with its token, and the deployment stays `pending` until verification succeeds.

Switching a live workspace between modes is a `409`: delete the deployment first.
History is unaffected — existing conversations stay in the store that served them.

## Choosing

Pick **Cloudflare** when you would rather not run a server: no backups to
remember, no certificate to renew, no capacity planning, bursty traffic absorbed,
and you accept the Cloudflare account and its charges.

Pick **self-host** when the turn data must stay on infrastructure you control,
when a single file you can copy is the backup story you want, when the cost must
be predictable, or when Cloudflare is not an option for the region or the
customer. You take on the VPS, the certificate, the backup schedule, and the
single-writer rule.

Both give you the same agent: the same wake gate, the same tools, the same skills,
the same journal fence, and a parity test that fails when they stop agreeing.
