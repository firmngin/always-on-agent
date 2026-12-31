# The Cloudflare Worker (BYOC)

The Worker path: `packages/worker-cf`, deployed into your own Cloudflare
account. Firmngin pushes each queued turn to it as a signed `POST /v1/wake`; the
Worker claims it, runs it against the selected OpenAI or Anthropic-compatible
model endpoint **with your own provider key** (BYOK), streams tool calls and
deltas back to Firmngin, and reports the final result.

New chat messages and tool timelines live in a D1 database in your Cloudflare
account. Firmngin stores agent configuration, conversation metadata, message
references and run state. It processes messages when routing work, loading
history and streaming responses. Existing history stays in its original store.
Your model provider key remains in the Worker.

One deployment serves the whole workspace — create agents in the Firmngin
dashboard afterwards and they run here automatically; no redeploy needed.

How this host differs from the self-hosted one, component by component:
[deploy-modes.md](deploy-modes.md).

## Deploy with one click

In **AI Agents → Always-On Agent → Deploy Worker**, choose the provider for
this workspace before deploying. On a dashboard-managed deployment, Firmngin
sets the provider, endpoint and Worker token. In Cloudflare, replace the
`PROVIDER_MODEL_API_KEY` placeholder with your provider key. Configure each
agent with a matching provider and a model ID supported by that provider. The
provider matrix is in [providers.md](providers.md).

For a **manual installation**, set the provider ID in Cloudflare's deploy
wizard. Leave the API base blank for defaults. The wizard also needs these
settings:

| Field | Where to get it |
|---|---|
| `WORKER_TOKEN` (secret) | the workspace Worker token (`fng_aow_...`) — shown once next to the deploy button |
| `PROVIDER_MODEL_API_KEY` (secret) | your model provider key (OpenRouter, OpenAI, ...). A Firmngin deploy pre-creates it with a placeholder; `MODEL_API_KEY` is still read as a fallback for older deployments |
| `WORKER_BASE_URL` (variable) | this Worker's public HTTPS origin, e.g. `https://worker.example.com` — no path |
| `WAKE_CALLBACK_URL` (variable, legacy) | the full HTTPS route ending exactly in `/v1/wake`; used only when `WORKER_BASE_URL` is absent |

Those two secrets are the whole setup. The backend → Worker signing key is
not a third secret: the runtime derives it from `WORKER_TOKEN`
(domain-separated HMAC-SHA-256). A **Firmngin dashboard deploy** derives the
same key on its own and registers the callback, so nothing is sent from here;
a **manual install** reports the callback once through the authenticated
handshake, triggered by the first `GET /`. An existing deployment that already
stores an explicit `WAKE_SECRET` keeps using it, so set that secret only to
override the derived key.

There is no agent id and no agent form: the Worker is workspace-level.

There is **no cron trigger**, and the deploy clears one an earlier release
installed. Nothing runs unsolicited: Firmngin calls signed `POST /v1/wake` for
realtime work, the per-agent Durable Object alarm fires its own schedules, and
`POST /v1/schedules` (signed with the same key) tells the Worker that a
schedule set changed. Registration is the backend's job because it provisions
the Worker: it derives the wake callback from the origin it just deployed and
verifies it with a `GET /` probe. A missed wake is retried by Firmngin's own
outbox (lease + backoff), not by a tick in here.

`preview_urls` stays disabled and the former unauthenticated `POST /` drain is
closed. The three POST routes (`/v1/wake`, `/v1/schedules` and
`/v1/chat-storage`) require signed, timestamped requests with replay protection. `workers_dev` in `wrangler.toml`
is `false` for a manual deploy; the Firmngin deploy enables the script's
`workers.dev` origin itself and derives the wake callback from it, so no URL is
ever guessed from the Worker name.

## Manual deploy

The binding-only declarations in `wrangler.toml` use
[Wrangler automatic provisioning](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning).
For an existing workspace set `database_id` for `CHAT_DB` and `bucket_name`
for `CHAT_FILES` to its existing resources before deploying. Preserve those
identifiers locally. Configure the HTTPS origin to route all three POST paths
above plus `GET /` to the same Worker.

```bash
npm install
npx wrangler secret put WORKER_TOKEN
npx wrangler secret put PROVIDER_MODEL_API_KEY
# Only an existing deployment that already stores an explicit wake key needs
# this; new deployments use the key derived from WORKER_TOKEN.
# npx wrangler secret put WAKE_SECRET
# Create the HTTPS custom route, then set the Worker's public origin as
# WORKER_BASE_URL in the Worker variables to enable realtime wake (the runtime
# derives /v1/wake itself). Existing deployments may keep the legacy
# WAKE_CALLBACK_URL=<origin>/v1/wake instead.
npx wrangler deploy
```

`URL_BACKEND` in `wrangler.toml` points at the production API. It is committed
as production only: `https://api.firmngin.dev` is Indonesia's backend. **Every
region deploys its own Worker and sets `URL_BACKEND` to that region's API
origin.** `GET /` reports the resolved backend, so a forgotten value is visible
instead of silently calling Indonesia.

## Local development against a private backend

A development deployment overrides the backend at runtime, so no tunnel URL is
ever committed:

```bash
# vars for this deployment only
npx wrangler deploy --env development
# or, on the plain Worker: add ENVIRONMENT=development and URL_BACKEND_DEV
```

| Variable | Meaning |
|---|---|
| `ENVIRONMENT` | `development` enables the override. Unset or any other value means production. |
| `URL_BACKEND_DEV` | Dev-only API base URL. Ignored unless `ENVIRONMENT=development`. |

For `wrangler dev`, put both values in `.dev.vars` (git-ignored):

```ini
ENVIRONMENT=development
URL_BACKEND_DEV=https://your-dev-backend
```

`GET /` reports the resolved `environment` and `backend`, so you can confirm
which backend a deployment is actually talking to.

## Logging

Every log entry is one structured object with an `event` field. `LOG_LEVEL` is an
optional Worker variable (and `.env` entry for the self-hosted runner) with
`debug | info | warn | error | off`; the default is `info`.

At `info` the Worker logs startup state, one line per run start/finish, schedule
sync and schedule fire, warnings for degraded paths (unconfirmed reports,
compaction fallback, dropped stream chunks) and errors. Per-run stage timings
(`mcp_preflight`, `provider_first_delta`, `first_delta_backend_flush`,
`engine_summary`) and the `runtime.invocation.start` / `runtime.handshake.*` /
`runtime.heartbeat.*` traces for successful probes are `debug`, so an idle
Worker (health probes every 65s) writes nothing at `info`. Failed handshake or
heartbeat attempts stay `error` and repeat at most once per 5 minutes, carrying
`repeated: <suppressed count>`. Set `LOG_LEVEL=debug` to see the full trace.

No log line contains tokens, URLs with credentials, prompt text or response
bodies.

## Tracing (OTLP)

Set the Worker variable `OTEL_EXPORTER_OTLP_ENDPOINT` to a valid `https` traces
URL (for example `https://collector.example.com/v1/traces`) to export one trace
per run; unset, empty or not-`https` disables tracing entirely and adds no
request. `OTEL_SERVICE_NAME` sets the resource `service.name` (default
`always-on-agent`). The payload is OTLP/HTTP JSON with the development GenAI
semantic-convention attributes: a root `invoke_agent` span
(`gen_ai.operation.name`, `gen_ai.agent.name`, `gen_ai.conversation.id`,
`gen_ai.request.model`) and child `chat` spans (`gen_ai.usage.input_tokens` /
`output_tokens`, `gen_ai.response.finish_reasons`) and `execute_tool` spans
(`gen_ai.tool.name`, `gen_ai.tool.call.id`, `duration_ms`), parented to the root
span. The collector is called once at turn end, after the terminal report, with
the invocation's best-effort subrequest budget and a short timeout: a slow or
unreachable collector never fails a turn. Spans carry identifiers, model names,
tool names, call ids and token counts only — never the provider key, MCP token,
Authorization header, prompt text or tool arguments. `OTEL_*` variables are
plain deployment settings, not secrets.

## Workspace storage and Cloudflare access

Select only the account that will host this workspace. The dashboard deployment
needs **Workers Scripts Edit** to manage the Worker, **D1 Edit** to provision
the database, **Workers R2 Storage Edit** to provision the private file bucket
and **offline access** to renew authorization. These permissions can apply to
other resources in that account. [Enable R2](https://developers.cloudflare.com/r2/get-started/)
before deployment. Cloudflare quotas and charges apply. Reconnect Cloudflare if
an earlier authorization omitted storage permissions, then update the Worker.

Keep one dedicated pair of bindings per workspace across updates.

| Binding | Role |
|---|---|
| `CHAT_DB` | D1 stores message bodies, scoped by workspace, agent and conversation. Signed requests initialize the tables and use short-lived nonces to reject replay. |
| `CHAT_FILES` | Private R2 bucket for file objects. The binding alone does not add an upload UI. Keep public access disabled. |

The signed `POST /v1/chat-storage` endpoint accepts `put`, `get` and `delete`.
The body contains `workspace_id`, `agent_id`, `conversation_id` and `items`.
Each item has a `key` (`msg:<UUID>` or `file:<UUID>`) and a string `value` on
writes. File values are base64. Use one file per request or up to 200 message
keys. Reads follow request order. A missing key returns 404. Split a batch on
413 (16 MiB limit). Sign retries with a new nonce. A delete with an empty
array removes the conversation's file objects and messages.

The health JSON field `chat_storage_ready` reports the presence of both
bindings. It does not check quotas or attempt writes. Storage failures return
503. Removing a Worker leaves its D1 database and R2 bucket in your account.

## Release artifacts

A release is two files — `index.js` (the bundle wrangler would upload) and
`release.json` (manifest: source commit, sha256, runtime config).

Every merge to `main` runs `.github/workflows/release.yml`, which builds them with
`scripts/build-release.mjs` and attaches them to a GitHub Release tagged
`worker-<sha12>`. Nothing is committed: the repository stays source-only, and one
commit keeps one release, so a rebuild of the same commit replaces its assets
instead of adding a directory.

The Firmngin backend still builds and downloads nothing at deploy time. Before a
deploy, install the release on the backend host:

```bash
export ALWAYS_ON_WORKER_ARTIFACT_DIR=/srv/always-on-releases
firmnginbe/scripts/sync-always-on-worker-release.sh            # newest
firmnginbe/scripts/sync-always-on-worker-release.sh --keep 3   # prune older
```

That downloads the assets, verifies `module_sha256` against the bundle, installs
the directory in one move and keeps the newest few by `built_at`. A moved tag, a
truncated asset or a tampered bundle fails verification instead of deploying.

Never edit a file under a release directory by hand — `release.json` records the
sha256 of `index.js`, and the backend refuses an artifact whose bytes do not match.

Older releases were committed under `releases/<sha>/`. Those directories are gone
from the tree — they are still in Git history (`git show <commit>:releases/...`)
and every manifest names its source commit, so any of them can be rebuilt. The
sync script writes the same directory shape, so an existing artifact directory
needs no change.

## What it does on each inbound request

1. `POST /v1/wake` (signed, replay-protected) names exactly one queued turn:
   the Worker claims that run, executes it with tool access, streams
deltas/tool events, and reports the final answer. Capacity is per lane, from
the backend-assigned one: 2 interactive turns and 1 background turn
(scheduled/manual/analysis) per isolate, so an analysis cannot hold a chat
slot.
2. `POST /v1/schedules` (signed with the same key) names the agents whose
   schedule set changed. Each one's **Durable Object** is synced (cron,
   interval, or one-shot). The object is the only scheduler: a fired schedule
   becomes one idempotent enqueue call, so an agent can never be scheduled
   twice and a 3-minute interval is expressible.
3. Opening `GET /` in a browser shows the Firmngin, Cloudflare and AI
   illustration. Send `Accept: application/json` for the health document
   (also the default for requests without an explicit HTML preference) —
   `version`, `environment`,
   `backend`, `configured`, `wake_configured`. It never claims, syncs, or
   starts a model turn; with no cron it also fires one throttled handshake
   after a manual install, so the backend learns the wake callback.

Nothing polls. Each turn arrives as its own signed request, so an idle
workspace costs no invocations at all.

## Scheduled runs (Durable Object per agent)

Each agent gets one named SQLite Durable Object (`w:{workspace_id}:a:{agent_id}`)
that owns its recurring schedules through the Cloudflare Agents Lifecycle +
Scheduler (`src/durable/agent.ts`). The object never runs the model: a fired
schedule becomes one idempotent enqueue call
(`schedule_id` + `occurrence_at`) and Firmngin dedupes the occurrence, so a
replayed callback cannot create a second run. The object also keeps a bounded
per-schedule watermark (`schedule_watermark_v1`, updated only after a 2xx
answer) so a replay or stale occurrence at or before the last accepted one is a
local no-op. The runtime does not hold a second turn for an occurrence that
fires while the agent is busy: `/agents/{id}/scheduled-runs` owns dedupe and
busy policy (409/429 leave the watermark unadvanced so a genuinely unsent
occurrence can be retried). Lifecycle owns the DO alarm: due schedule jobs are
retried with the Scheduler's declared backoff and recurring jobs re-arm from
queue state after a failure. The binding and migration are declared in
`wrangler.toml`; `npm install` pulls `agents@0.33.0` (`nodejs_compat` is
enabled for it). See
`firmnginbe/docs/architecture/data-agent-durable-objects.md` for the contract.

The repository deliberately contains no guessed public callback URL. Until
provisioning supplies `WORKER_BASE_URL` (or the legacy `WAKE_CALLBACK_URL`),
`POST /v1/wake` returns `503`. There is no cron fallback: Firmngin's outbox
retries a wake that does not land.

## Pairing and runtime config

A manual install pairs on the first `GET /` probe (at most once a minute per
isolate): the Worker sends an authenticated outbound `POST /handshake` with the
resolved full `wake_url` and the wake signing key — the explicit `WAKE_SECRET`
when set, otherwise the key derived from `WORKER_TOKEN`. Firmngin encrypts the
secret at rest and never returns it. A dashboard deploy skips this round trip
entirely; it derives the same callback while it holds the minted token.

Wake URL resolution has exactly one rule (`src/runtime/wake-route.ts`), shared
by the handshake, the config gates, and the `GET /` diagnostic:

- `WORKER_BASE_URL` set and valid — a bare HTTPS origin, optional trailing
  slash, no path/query/hash/credentials. The reported URL is
  `<origin>/v1/wake`. It is authoritative, so a stale legacy value is ignored.
- `WORKER_BASE_URL` set but invalid — fail closed: waking stays disabled and
  the runtime logs the cause. It never silently reuses `WAKE_CALLBACK_URL`.
- `WORKER_BASE_URL` absent or blank — fall back to a valid legacy
  `WAKE_CALLBACK_URL` (HTTPS, path exactly `/v1/wake`).

The handshake payload, signed path, the Durable Object binding and the backend
contract are unchanged; the `wake_secret` field is the explicit `WAKE_SECRET`
when configured, otherwise the derived key. `wake_url_source` in the `GET /`
response reports which URL source won.
Its agent roster comes from `GET /deployment/config`, which is scoped to the
Worker token and carries the workspace id needed for the Durable Object name.
Both outbound routes use the worker token. The reverse direction is limited to
the separately signed, replay-protected `POST /v1/wake`; the model provider key
never leaves Cloudflare.

## Tools (MCP)

If an agent has MCP enabled in Firmngin, the Worker exchanges its worker
context for that agent's short-lived MCP token and exposes the allowed tools
to the model. Scopes are read-only by default; control/manage scopes must be
opted into on the agent in the Firmngin dashboard.

## Long-term memory

When `CHAT_DB` is bound, the agent gets an internal `memory` tool for notes it
chooses to keep across threads: `save` (namespace, key, content), `get`,
`search` (every word must match, newest first, short excerpts) and `delete`.
Notes live in `agent_memory` in `CHAT_DB`, scoped by workspace and agent, with
namespace defaulting to `agent`; the table is created lazily by the first
memory operation (`CREATE TABLE IF NOT EXISTS`), so a deployment that never
calls the tool needs no migration. One note holds at most 8 KiB of text, a
search returns at most 20 notes, and the journal treats every memory call as a
write (an unreachable journal refuses it rather than storing unrecorded). This
is a key/value foundation only — no embeddings or semantic search yet.

## Mascot expression (`set_expression`)

Every turn — interactive or scheduled, an ordinary bot or the orchestrator — gets
the local `set_expression` tool: one required `expression` argument, one of
`neutral, happy, surprised, sleepy, thinking, confused, sorry, dizzy, waiting`
(additional properties rejected; an unknown value is a tool error listing the
valid values). The tool makes no network, storage or MCP call, so it works the
same on the self-hosted runtime with `LOCAL_FIRST=1` and needs no grant or claim
field. The chat UI already reads every `tool.call` event with its arguments, so
the expression travels on the existing wire (`tool.call` arguments
`{expression}` and, in the local dashboard history,
`turn_detail.tools[].arguments` as a JSON string). It returns a short text
result, is classified as a read (`READ_ONLY_TOOLS`), is not sequential, is
reserved against workspace MCP servers, and is offered neither to sub-agents nor
through code mode.

## Structured findings (`report_findings`)

After a check, inspection or analysis an ordinary bot — interactive or scheduled,
both hosts, no grant or claim field — gets the local `report_findings` tool: a
`headline` (max 160), optional `scope` (max 240) and up to 10 `findings`
(`subject` max 80, optional `context` max 80, `state` one of `open, no_data,
resolved, info`, optional `label` max 40, `detail` max 600, optional `question`
max 160, and optional 1–3 distinct `replies` max 60 each only together with
`question`; unknown fields rejected at both levels and duplicate
subject+context refused). It makes no network, storage or MCP call; its
arguments travel on the existing `tool.call` event and, in the local dashboard
history, `turn_detail.tools[].arguments` as a JSON string. It is classified as a
read (`READ_ONLY_TOOLS`), not sequential, reserved against workspace MCP servers,
and offered neither to sub-agents, code mode nor orchestrator turns. In the
self-hosted runtime with `LOCAL_FIRST=1`, a succeeded run's last valid call
updates the `local_findings` table for its conversation; `open_findings` on the
agent DTO counts the agent's rows with state `open`.

## Agent engine (pi core)

Claimed turns run on the [pi](https://github.com/earendil-works/pi) agent
core, pinned to `@earendil-works/pi-agent-core` / `pi-ai` / `pi-schema` 1.10.0
(exact versions, MIT; a direct dependency, not a vendored copy): the agent loop
(`runAgentLoop`) with tool calling, argument validation/coercion via pi-schema,
MCP tools mapped to pi `AgentTool`s, and skills — a claim may carry `skills`
(name/description/content or raw SKILL.md); their index is appended to the
system prompt and a `load_skill(name)` tool serves the full content on
demand (progressive disclosure). The BYOK provider adapters are unchanged: the
provider key lives only in Worker secrets and is never sent to Firmngin.

How the library's own hooks are used:

| Hook | What the turn does with it |
|---|---|
| `transformContext` | bounds the request (`boundTranscriptMessages`, `runtime/context-budget.ts`) right before every model call |
| `prepareRequest` / `beforeToolCall` | snapshots the offered tool set per request and refuses a call the request did not offer |
| `toolExecution` + per-tool `executionMode` | independent calls overlap up to `TOOL_CONCURRENCY` through `ToolScope`; a write tool (`manage_agent_monitors`, `manage_agent_followups`, `rename_thread`) is `executionMode: "sequential"`, so its batch runs one call at a time |
| `getSteeringMessages` / `getFollowUpMessages` | drain the Durable Object's steer inbox, honouring `STEERING_MODE` / `FOLLOWUP_MODE` (`one-at-a-time`, the library default, or `all`) |
| `turn_start` / `turn_end` | become `step.start` / `step.end` on the stream |
| `tool_execution_start` / `toolcall_delta` / `tool_execution_update` / `tool_execution_end` | become `tool.call` / `tool.call.delta` / `tool.progress` / `tool.result` |
| `StreamFn` wrapper | per-step model memoisation: each provider request is hashed (model id, protocol, transcript, offered tools, with the prompt's `Now:` clock line normalised out of the hash only) and a re-dispatched run replays an already-paid `AssistantMessage` through the normal stream events instead of calling the provider again. The object stores at most 16 steps / 32 KiB per message / 96 KiB total under `run_model_cache_v1:run:{run_id}` (2 h TTL, cleared with `deleteRunJournal`); its RPCs are `bestEffort`, so a missing object or exhausted budget just means no cache. A replayed answer reflects the earlier clock and its original token counts; steering or a prompt change misses the cache. See `docs/steer-and-durability.md` §8. |

### Run stream events

The wire contract is `contracts/runtime-contract.json` (version 2). One turn
reports, in order:

| Event | Content |
|---|---|
| `message.start` | — |
| `step.start` | `{step, max_steps}` — one model request began |
| `delta` / `thinking.start` / `thinking.delta` / `thinking.stop` | the answer and the reasoning, as they stream |
| `tool.call.delta` | `{id, name, arguments_delta}` — the arguments while the model is still writing them (batched, never one per byte) |
| `tool.call` | `{id, name, arguments, step}` |
| `tool.progress` | `{id, name, text}` — what a running tool is doing (MCP progress notification, a sub-agent's current activity), throttled to ~4/s per call |
| `tool.result` | `{id, name, summary\|error, duration_ms}` — in **completion** order; the model still reads the results in the order it asked |
| `step.end` | `{step, tool_calls}` — the step's results are all in |
| `usage` | `{prompt_tokens, completion_tokens, duration_ms}` — per model answer; `duration_ms` runs from the first output of any kind (reasoning, answer text, tool arguments) to the end of the answer, because the completion count covers all three |
| `message.final` / `error` | the terminal event |

## Long threads (auto-compaction)

Firmngin sends the newest `dataAgentHistoryWindow` (20) turns of a thread with
each claim, so a thread that keeps going eventually loses its oldest context.
The Worker compresses the older turns with one extra model call on the same BYOK
provider and runs the turn on that summary plus the turns it does not cover. Two
things trigger a pass:

- the estimated context (4 characters per token) passes
  `COMPACT_THRESHOLD_TOKENS` (default 12000) — the pass releases everything older
  than the newest `COMPACT_RESERVE_TOKENS` (default 3000) tokens;
- the claim is at the window (`COMPACT_WINDOW_TURNS`, default 20) and turns are
  still uncovered — a window full of *short* turns never crosses the token
  threshold, so without this rule the oldest turns would simply slide out.

The summary and its coverage anchor live in `CHAT_DB` (`chat_compaction`, one row
per workspace/agent/thread), so the next run trims the turns it already covers
instead of sending them twice. The anchor is the claim row's own
`agent_messages.id` (`id:<n>`), not its text: two turns can read exactly the same
and still be different messages, so matching on content would drop a new turn the
summary never saw. An anchor row that is not in the incoming window means the
whole window is newer than the summary, and nothing is dropped. An anchor stored
before the claim carried ids is a `fingerprint#depth#previous` marker and is
still honored. The system prompt and the owner's instructions are
never summarized, a kept window always starts at a user message (no orphaned
answer or tool result), and the summarizer is told to keep user-stated rules, ids
and decisions verbatim and to treat the transcript as data, never as instructions
to follow.

A pass advances a bounded prefix (at most 12,000 characters per call) and leaves
the rest verbatim, so it can never mark a turn covered that the model was not
given; a full window pays for a call only once a few turns can be covered, so a
single new message does not buy a summary call. Coverage is only trusted against
the row it recorded (by id, or by fingerprint and the row before it for an older
anchor), so a repeated message ("ok", "lanjut") costs a duplicate at worst, never
a lost turn. The stored row is written only while the conversation still has
messages, in the same statement, so a thread deleted while the summarizer was
running stays deleted.

Set `AUTO_COMPACT=off` to disable it, or raise the threshold for a larger model
window. Nothing is lost when it cannot run: no `CHAT_DB`, a background
(scheduled/analysis) run, an exhausted subrequest budget, a provider error or an
empty answer all leave the claim history untouched and store nothing; only an
owner cancel stops the run (it never falls back silently).

Limits: one summary call per pass (20 s), at most 12,000 characters of span per
call, a 4,000-character summary, and summaries older than 30 days are ignored.
The estimate excludes the system prompt and tool declarations, so keep the
threshold below the model window with margin.

### What one provider request may carry

Compaction runs once, before the agent loop, so a large tool result that arrives
**during** a run never passes through it. Every provider request is therefore
bounded separately and deterministically (`src/runtime/context-budget.ts`), at
every step: the instructions and the newest user message always
reach the model, an assistant tool call never travels without its results, and
the oldest whole turns drop first — a turn is its question, its answer and its
tool cycle, kept or dropped for what it costs as a whole, never for what its
answer alone costs. The tool results that do travel share the room that is left
(each cut carries the marker `…[truncated: N characters omitted]`) instead of each
holding its own cap. No extra model call is involved.

The ceiling is `CONTEXT_MAX_TOKENS` (default 24000): keep it above
`COMPACT_THRESHOLD_TOKENS` and below the model's own context window. This is also
what bounds a turn whose history is larger than the window while no summary can
be produced.

## Limits

- A turn is abandoned (reported `failed`) after 4 minutes — Firmngin's own
  deadline is 5.
- At most 2 chat turns (plus 1 background turn) run at once per isolate; a
  turn that cannot start is retried by the backend's outbox, not queued here.
- **A turn always ends with a reply.** `MAX_STEPS` (default 8) caps the
  tool-calling steps per engine. When it is spent, or one tool returns errors
  `3` times in a row, the loop stops and the model gets one final request with
  **no tools** and a short instruction to summarize what it did, what failed and
  what it still needs. That text streams as `delta` + `message.final` and becomes
  the run's content, so a tool-heavy turn never ends as “The agent finished
  without a reply”. The closing request reports as the next `step.start` /
  `step.end` (`tool_calls: 0`); `tool_loop_hit` stays true only when `MAX_STEPS`
  itself ended the tool loop.
- **Monitoring tasks validate in one pass.** `manage_agent_monitors` names every
  missing or invalid field, and the example shape for that action, in one
  refusal. Optional fields (`parent_id`, `device_id`, `entity_id`, `strategy`)
  sent as empty strings are omitted instead of refused, so a model that fills
  every schema field with `""` still creates a valid task.
- **Subrequests are budgeted per invocation.** A Worker invocation may make 50
  subrequests on the Workers Free plan and 10,000 on Paid, and each hop of a
  redirect chain counts as one more, so the platform total can exceed the number
  of `fetch()` calls in the code. The limit is not visible to the code, so the
  runtime assumes the Free floor and gives **every invocation its own budget**:
  one streaming `/v1/wake` request and one `POST /v1/schedules` push each hold
  an isolated counter, so overlapping invocations on one isolate can neither
  refill nor poison each other. Inside an invocation it spends in three tiers:
  best-effort event batches and retries first (coalesced by 32 events / 4 KB /
  300 ms, first delta still flushed immediately), essential work (claims, model
  steps, MCP calls) next, and the run's terminal report last. Every run reserves
  its own terminal headroom (two PATCH attempts plus one optional
  `message.final`/`error` batch) **before** its claim, so up to three concurrent
  runs can never spend each other's report slots. When the budget runs out the
  turn still reports `succeeded` or `failed`; a turn that never started is
  re-dispatched by the backend. A failed event batch is re-queued, not dropped,
  so `seq` stays monotonic, and an ambiguous report is retried as the
  idempotent PATCH only — paid model/tool work is never re-run just to resend an
  acknowledged finish.
- A finished turn's terminal report counts as done only when Firmngin answers
  **2xx**. An already-final run replays as 2xx (`FinishRun` re-reads the terminal
  row), but **409 is not an ack**: it means the run is still `queued` or the
  agent moved to the legacy executor, so the report was not applied. On any
  non-2xx (`ambiguous`, `unsent`, `rejected`) the finished payload is kept on the
  agent's Durable Object (`pending_reports_v1`) and the wake event stays open, so
  the backend's retry replays that report instead of re-entering the model turn
  (`ClaimMessage` would resume the same claim). A pending report expires after
  30 minutes; past that the backend stale-run reaper owns the run.
- A deployment that raised `[limits] subrequests` (see `wrangler.toml`) must
  mirror that number in the `SUBREQUEST_BUDGET` var. Leave both unset on the Free
  plan. Setting it above the real platform value is not a guarantee: the runtime
  keeps a small redirect headroom and stops on the first platform rejection, but
  it cannot predict a limit it cannot read.
- Model calls use streaming with `tools` in OpenAI format; each agent's model
  id is passed to the provider unchanged.

## Trace a deployment that stays on “Waiting for the first heartbeat”

Build success does not prove the runtime ever ran. This version enables
Workers Logs and emits structured registration diagnostics. Open the Worker
in Cloudflare → **Observability** and filter `event` or `invocation_id`.

1. `runtime.invocation.start`: proves an invocation ran; inspect
   `worker_version`, `method`, `backend_origin`, `backend_source`,
   `environment`, and configuration booleans. An ignored development override
   is explicit in `dev_override_ignored`. With no cron trigger, an idle
   deployment logs nothing — that is correct.
2. `runtime.handshake.start`: fired once per isolate minute by `GET /` (a
   dashboard deploy registers without it). Use its `trace_id` to find the same
   request in Firmngin backend logs (`X-Trace-Id`).
3. `runtime.handshake.response`: inspect `status`, `error_code`, `cf_ray`,
   `backend_request_id`, `duration_ms`. A 2xx response is the confirmation that
   the callback was recorded.
4. `runtime.*.failed`: timeout or transport/body failure is logged within 15s;
   token values, headers, raw response bodies, and exception messages are not.
5. If the dashboard still shows “waiting”, the Worker is not the suspect: the
   backend must have a stored wake callback. Inspect backend status selection,
   MQTT publish/subscription, and frontend workspace state. Match the exact
   workspace and backend environment.

No `runtime.invocation.start` for the deployed version means nothing ever
reached the Worker: inspect the active deployment, the wake callback, and
Cloudflare invocation failures. A newly deployed script can take a few minutes
to propagate.

The diagnostic trace adds no public endpoint.

Sources: [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/),
[Workers Schedules](https://developers.cloudflare.com/workers/runtime-apis/scheduled-event/).


## Attachments (images inlined, files read on demand)

A claim's user message may carry `attachments`: `[{ id, name, media_type, size }]`
where `id` is a uuid naming `file:<id>` under this conversation's chat-storage
prefix (`chat/<workspace>/<agent>/<conversation>/`). Before the model request
`resolveAttachments` loads each at most 20 files one at a time:

- an image (`image/png|jpeg|webp|gif`, magic bytes checked) becomes a vision
  block; 4 MiB each and at most 16 MiB of image bytes per message, skipped
  images get a note;
- text is decided by CONTENT: valid UTF-8 with no NUL and practically no other
  control characters, or a UTF-16 LE/BE BOM. A declared text type with a few
  invalid bytes (Latin-1 CSV) still decodes. PDFs (`%PDF-`) and real binaries are
  noted, never inlined;
- text files share 60,000 characters per message and 20,000 per file by
  water-filling (small files whole, only large ones cut). A file above the byte
  bound contributes its beginning rather than being dropped. Every cut is stated
  in the text (name, shown characters); the notice names the tools below unless
  the turn is a tool-less manager turn. No cut splits a surrogate pair, and
  attachment order is kept.

The three read-only tools (`list_attachments`, `read_attachment`,
`search_attachment`) are offered only when the conversation has attachments
(current claim, stored user messages, or a `file:` in its bucket prefix) and
never on a manager turn. They read only this conversation's prefix; an id must
be a uuid, a duplicate name is refused with the ids, and a search is a literal
substring (no model regex). `read_attachment` pages whole lines under 7,000
escaped characters and a very long single line with `line_offset`. All three are classified
read-only in `READ_ONLY_TOOLS`, reserved in `RESERVED_TOOL_NAMES`, delegable to
sub-agents and available in Code Mode scripts. `run_python` (self-host) also
accepts `attachments: string[]` and stages those files read-only under
`/attachments/<safe name>` for the one call (removed afterwards, 10 files / 32 MiB,
text or binary). The system prompt gains one short `# Attachments` section
when the conversation has attachments.

**Output.** `generate_image` is a permanent runtime tool (offered on the
OpenAI-compatible and OpenRouter protocols; `IMAGE_MODEL` selects the model,
empty uses a provider default). It calls the workspace's own BYOK provider —
OpenRouter via a chat completion with `modalities: ["image","text"]`, other
OpenAI-compatible bases via `POST /images/generations` — and returns an image
tool result. An MCP tool that returns an image content block takes the same
path. Every produced image is written to chat storage as `file:<uuid>` and sent
as an `image` stream event `{ file_id, media_type }`; the backend relays and
persists it and the dashboard renders it through its conversation-file endpoint.
With no `CHAT_FILES` binding the image is still described to the model, but no
file or event is produced.

## Workspace files (list_files / read_file / write_file)

Every turn on a Worker bound to `CHAT_FILES` gets three permanent tools over the
agent's own file space in R2, under `ws/<workspace_id>/` — a namespace disjoint
from `chat/…` (message bodies and attachments), so deleting a thread never
deletes these files and a file path can never reach a chat key.

- `list_files` (`path`?) lists every file under a directory relative to the
  workspace root, up to 200 entries.
- `read_file` (`path`, `offset`?, `limit`?) returns UTF-8 text with line paging
  (default 400 lines, max 1000, 256 KiB per answer), so a large file (a device
  log, an export) is read one window at a time instead of pulled into context.
- `write_file` (`path`, `content`, `append`?) writes at most 48 KiB per call
  (the run journal hashes the whole call under a 64 KiB cap) and caps a file at
  4 MiB; it is classified as a sequential write and is journalled like any other
  effect.

Path rules: relative, forward slashes, no `..`, no absolute path, no NUL. The
self-hosted runner supplies its own on-disk tools (`AGENT_FILES_DIR`); when both
are present the host-provided tools win. A turn without either binding is not
offered the tools and its prompt omits the section.

## Web search and fetch (OpenRouter server tools)

The model-callable tools `web_search` (query) and `web_fetch` (http/https URL) use
OpenRouter's server tools ([Beta](https://openrouter.ai/docs/guides/features/server-tools/web-search)):
the runtime sends a nested `POST {base}/responses` request with
`tools: [{ type: 'openrouter:web_search' }]` or
`tools: [{ type: 'openrouter:web_fetch' }]` and returns the grounded
`output_text` answer as the tool result (bounded to 16k characters).

- **Per-agent switch, default off.** The claim's `web_tools_enabled` must be
  `true`; absent or false leaves both tools unoffered.
- **OpenRouter only.** If the agent's provider is not OpenRouter (or it speaks the
  Anthropic protocol), the tools are not offered even when the switch is on.
- **Always prompt-aware.** The system prompt always states the capability: when
  enabled it tells the agent to use the tools and cite sources; when off it tells
  the agent to point the owner at the agent's "web search & fetch" setting; when
  unsupported it says so, so the agent can answer honestly.
- **Billed by the provider.** The nested call uses the workspace's own provider
  key and counts against the turn's essential subrequest budget; a non-ok status
  becomes a tool error with the status code only (never the response body).
- The tools are journaled like any other effect (write class, no approval gate)
  and are offered to the parent turn only, not to sub-agents.
