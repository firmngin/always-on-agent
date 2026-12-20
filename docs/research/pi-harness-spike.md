# Spike: Cloudflare Agents SDK `PiHarness` / Pi Durable vs this repo's hand-rolled pi runtime

No repo files were modified. Evidence fetched 2026-12-20 via curl: Agents docs
(`developers.cloudflare.com/agents/...`), the Pi Durable post (`earendil.com/posts/pi-durable/`),
`@earendil-works/pi-durable@1.10.0` README (`unpkg.com/@earendil-works/pi-durable@1.10.0/README.md`),
npm registry metadata, and installed `node_modules/agents@0.36.0`. Repo facts from `AGENTS.md`,
`packages/worker-cf/src/{index.ts,pi/engine.ts,durable/*,runtime/*}`, `wrangler.toml`,
`tests/parity`, `docs/self-host.md`. Labels: **[E]** = direct evidence (quote/read), **[I]** = inference.

## 1. What PiHarness / Pi Durable is — [E]

- **Harness loop**: "Pi runs the agent loop: the transcript, the inbox of follow-ups and steers,
  model calls, tools, retries, and crash recovery. `PiHarness` gives Pi storage in the Durable
  Object's SQLite database, and wakes the object when Pi has work to finish."
  — https://developers.cloudflare.com/agents/harnesses/pi/
- **Storage**: "Pi keeps its transcripts, inbox, and tasks in its own tables in the object's SQLite
  database. The table names start with `pi_`, so they do not collide with your own tables."
  Installed types: pi's "conversations, entries, tasks, submissions, and documents live in pi's own
  schema, created and migrated by pi's portable `SqliteStorage` through pi's own Durable Object
  adapter"; `openPiSessionStore(storage: DurableObjectStorage)` defaults prefix `pi_` (`_cf_`
  reserved). README: DO adapter is `openDurableObjectSqliteStorage(ctx.storage)`; "Changing the
  prefix does not migrate existing data."
- **Wake-up / job queue**: "PiHarness schedules one Lifecycle job for the object, driven by Pi's
  `wake()`. The job keeps a heartbeat while Pi works, is due when Pi's next sleeping task wakes, and
  completes when Pi has nothing to do. If the object is evicted mid-run, the job's alarm restarts
  it, Pi reopens its storage, and the run continues." Queue is `cf_agents_jobs`; "`Scheduler` and
  `PiHarness` store their future work as jobs, so they share the one alarm without overwriting each
  other." (https://developers.cloudflare.com/agents/runtime/lifecycle/job-queue/) Installed
  `dist/harness/pi/index.js` pushes the wake job with `singleflight: true, recoveryLoop: true`;
  "Do not call `ctx.storage.setAlarm()` on an object that uses the Lifecycle."
- **Crash recovery**: "Each call runs as its own durable task. Its intent is committed before
  `execute()` runs. If the process dies mid-call, the tool reruns on reopen only when it is declared
  `replay: "safe"`; otherwise the model gets an `interrupted` error result" (README). Recovery table:
  a streaming model request is retried under `settings.retry`, else ends `interrupted`; a
  `replay: "safe"` tool reruns; "Any other tool was running — Pi does not run it again." Crash loops
  end at `settings.restartLimit` (default 5); streams persist at latest after
  `settings.progress.persistWithinMs` (default 1,000 ms).
- **Steer/inbox**: `submit(input, { operationId, whenBusy: "steer"|"followUp"|"reject", whenIdle:
  "reject", onAbort, entry, notify })`; "An `operationId` makes a submission idempotent";
  `session.steer()` joins running work after the current tool round; `pending()` lists
  `queued`/`running`; `abort`/`continue`/`reset`/`fork`/`watch`/`entries` exist. "Session ids are
  Pi's conversation ids, so you cannot choose them. To give each user or chat its own agent, use one
  Durable Object per conversation and the root session in each."
- **Approvals (not built in)**: "`PiHarness` has no built-in approval step for tool calls. To hold a
  call for a person's approval, park it with a `beforeTool` hook and deliver the answer with
  `harness.signal()`." Tool parks (`{ kind: "sleep"|"wait" }`) re-run the whole `execute()` after
  wake; "a restart while a call is parked runs no tool code".
- **Limitations (verbatim)**: approvals; `abort()` waits until the session is idle; long model calls
  (alarm runs up to 15 minutes, harness hands off every 10; a >15 min model request can be cut off);
  background tasks noticed up to 30 s late; graceful eviction does not drain while Pi runs; "Pi
  Durable cannot delete a conversation yet."
- **Experimental status**: "Pi Durable is experimental and its API can change in minor releases, so
  each `agents` release supports one Pi minor version." README: "**Experimental.** The API changes
  without notice between releases." Post: "we are shipping an experimental new package called Pi
  Durable." One-way format: "The first time a Durable Object starts on Pi 1.8, Pi changes the format
  of the session data it stores in that object. Pi 1.6 and Pi 1.7 cannot open the new format... To
  fix a bad deploy, deploy a fix on Agents SDK 0.35.0 or later instead of rolling back."
- **Design assumptions**: "One process writes a storage at a time; there is no cross-process
  locking." (README) "Pi Durable has no built-in subagents, but they take a few lines of code to
  build" (post; child conversation owned by the tool task). pi-durable ships `pi-images` + Cloudflare
  processors and `fitImage(...)` for host attachments (README); `agents` ships `agents/skills`,
  `websearch/pi`, `browser/pi`, `webfetch/pi` as Pi extensions.

## 2. Availability and status in THIS repo — [E]

- Installed `agents` is **0.36.0**; it already exports `./harness/pi`, `./observability/pi`,
  `./lifecycle`, `./mcp/client`, `./websearch/pi`, `./browser/pi`, `./webfetch/pi`, `./skills`.
- `agents@0.36.0` optional peers: `@earendil-works/{pi-ai,pi-schema,pi-telemetry,chord,pi-durable}`
  at `~1.9.0`. **`@earendil-works/pi-durable` is not installed**; npm latest is 1.10.0
  (`engines.node >=22.19.0`, MIT; deps include chord, pi-codemode, pi-images, photon).
- Repo pins `pi-agent-core`/`pi-ai`/`pi-schema` at 1.10.0 (worker-cf resolves 1.10.0). npm latest
  `agents` is **0.37.1**, peers `~1.9.0 || ~1.10.0`. Adopting PiHarness at 0.36.0 needs
  `pi-durable@~1.9.0` beside Pi 1.10 (peer skew) or a bump to `agents` 0.37.x. The docs page still
  says peers are "~1.8.0" / "Agents SDK 0.35 uses Pi 1.8" — docs lag npm.
- Pi tracing via `tracing`/`piTracing()` is documented as requiring **`agents` 0.37.0+** though
  0.36.0's dist already contains a tracing code path.
- Repo uses `agents/lifecycle` + `agents/schedules` only in the Cloudflare DO half
  (`durable/agent.ts:20-21`); self-host supplies its own 4-method Scheduler shim
  (`agent-selfhost/src/schedules.ts`) and object core. The loop and model inference run in the
  Worker invocation: `runTurn` → `executeTurnPi` → `runAgentLoop` (`index.ts:1162,1318`,
  `pi/engine.ts:176,654`). `wrangler.toml`: "chat long-poll and model inference stay on the Worker";
  DO "only turns a fired schedule into an idempotent enqueue call to Firmngin".

## 3. Replace vs NOT cover

Would replace (if the loop moved into the DO under `PiHarness`) — [I]:
- Turn loop/runner: `runAgentLoop`/`runAgentLoopContinue` + turn result assembly (`pi/engine.ts`)
  → `Harness.prompt/submit/wait` + wake job.
- Steer inbox (`runtime/steer-inbox.ts`, `steer.ts`, object-core steer methods) → Pi inbox
  (`whenBusy: "steer"`, `drain` gone; `one-at-a-time`/`all` is Pi's queue mode).
- Run journal checkpointing → Pi task intent/checkpoint + `replay: "safe"`.
- Scheduler: already `agents` Lifecycle+Scheduler; PiHarness would share the same job queue/alarm,
  not add a second one. Session storage: Pi `pi_*` SQLite tables (today: backend claim + `CHAT_DB`
  D1 messages + `CHAT_FILES` R2 — `runtime/chat-storage.ts`, wrangler bindings).

Would NOT cover (must stay ours, reimplemented as Pi extensions/hooks or kept outside) — [E]+[I]:
- **Approval gate**: `waiting_approval` park/resume, `approval.requested` seq idempotency, checkpoint
  TTL/caps (`runtime/approval.ts`). PiHarness has no approval step; `beforeTool` park + `signal()` is
  a different mechanism from backend re-dispatch, and `signal()` needs an inbound request into the
  DO (no such route exists today).
- **Journal fence semantics**: per-call `<tool>:sha256(args)` key, `pinRequestId`, exactly-once
  monitor writes, fail-closed on unreadable/ambiguous intents (`runtime/tool-journal.ts`, `AGENTS.md`
  invariants 2 & 5). `replay: "safe"` is a static per-tool flag, not the pinned paid `request_id` or
  the journal replay key; Pi's default unsafe-tool outcome is an `interrupted` result to the model,
  not the repo's refusal policy (`afterFailedRun` default `keep` also differs from re-dispatch).
- **Multimodal + image events**: `attachments.ts`, `image-generation.ts`, `image-tool.ts`,
  `generate_image` tool and `image` wire events (contract v2). Pi Durable has image blocks/fitting,
  not this contract; Agents tracing "Session replay does not display images".
- **Custom tool contracts & paid skills**: tool names are wire contracts; `SKILL_UNLOCKS`,
  `canonicalToolName`, reserved names, same-step unlock refusal, `load_skill` (`pi/agent-tools.ts`,
  `pi/skills.ts`). `agents/skills` is generic activation, not this switch contract; renaming is a
  data migration (`AGENTS.md` invariant 1).
- **Self-host Node parity**: PiHarness is a DO `LifecycleCapability` over `DurableObjectStorage`
  (`ctx.storage.sql`) + Lifecycle alarms. Self-host has no Lifecycle/alarm and imports no
  `durable/agent.ts`. Adoption either forks CF-only behaviour (breaks "one source, two hosts" and
  the 9-scenario line-by-line parity suite) or requires a Node Lifecycle + DO-SQLite alarm emulation.
- **Owner timezone clock/prompt** (`runtime/timezone.ts`, invariant 7), **paid tool unlock**,
  **subagent limits/scope** (one depth, parent-slot scope, per-spawn unlock isolation,
  `pi/subagent.ts`; Pi has no built-in subagents), **contract event stream** (`tool.call.delta`,
  `tool.progress`, `tool.result` in completion order; `contracts/runtime-contract.json` v2).
- **Subrequest budget**: `runtime/subrequest-budget.ts` budgets per `/v1/wake` invocation and
  reserves the terminal report before claiming; a DO alarm loop has different invocation/subrequest
  accounting, `/v1/wake` becomes an admission call, and the SSE stream would have to be fed from
  Pi's `watch()`/`pi.live` (view ops, not our event contract).

## 4. Risks / blockers — [I] on [E] quotes

1. **Experimental API + one-way storage.** Breaking changes allowed in minor releases; one Pi minor
   per `agents` release; a Pi upgrade rewrites stored session format and rolling back breaks object
   startup. This repo deploys per merge (`AGENTS.md`), so a rollback would strand agent objects.
2. **Architecture inversion.** Documented boundary ("model inference stays on the Worker"; DO owns
   schedules + small state) would reverse; PiHarness runs the loop under DO alarms. That touches
   subrequest budgeting, BYOK provider env in the DO, streaming to Firmngin, DO CPU/wall limits.
3. **Storage split/migration.** Transcripts currently span D1/R2/backend claims; Pi stores its own
   transcript in DO SQLite. Import needs `sessions.create({ init })` seeding (User/Assistant/
   ToolResult entries, zero usage) — a one-way copy; "cannot delete a conversation yet" conflicts
   with any deletion expectation; in-flight runs re-dispatched during cutover would hit empty pi
   storage (needs drain/refuse plan).
4. **Invariants at risk.** Journal fence, tool-name/paid-skill contract, approval checkpoint, owner
   timezone, parity are custom; rebuilding them as Pi hooks/wrappers adds code and new failure modes
   while upstream API is unstable. Invariant 2/5 fails closed on unknown outcomes; Pi's default is
   an interrupted result to the model — a behaviour change needing explicit re-derivation.
5. **Alarm limits.** >15 min single model request cut off; 10-min handoff; 30 s heartbeat/background
   detection lag; `abort()` cannot preempt a stuck tool; graceful eviction does not drain.
6. **Parity suite cost.** 9 scenarios diff Worker (Miniflare) vs Node self-host line by line,
   including `scheduled-fire`, `steered-*`, `two-subagents`. A CF-only PiHarness path cannot pass; a
   Node emulation is a new subsystem to build and keep in sync.
7. **Version skew now.** 0.36.0 peers `pi-durable@~1.9.0` vs repo Pi 1.10.0: adoption starts with a
   bump (`agents` 0.37.1+) and new transitive deps (pi-durable, chord, pi-codemode, pi-images, photon).

## 5. Additive adoption WITHOUT PiHarness

- **OTLP / Agents-view tracing** [E]: tracing doc supports custom harnesses: "send OpenTelemetry GenAI spans to the `otlp` binding with `env.OTLP.ingest()`" (`invoke_agent`/`chat`/`execute_tool`, `gen_ai.*`); Pi needs `agents` 0.37.0+. Repo already has a dependency-free OTLP/HTTP JSON exporter (`runtime/tracing.ts`, `OTEL_EXPORTER_OTLP_ENDPOINT`, bounded spans, no content); additive option is an `otlp` binding sink for the Agents view. Risks: "Content is recorded by default" (set `content: false`), 7-day retention, payload truncation, CF-account-scoped only.
- **Lifecycle job queue** [E]: already installed (`Lifecycle.install(this).use(this.scheduler)`); `lifecycle.jobs` adds retry/backoff/singleflight/memory-limit-protected work (`cf_agents_jobs`), but self-host's shim mirrors only Scheduler → extra job types are CF-only or need Node emulation.
- **MCPClientManager** (`agents/mcp/client`) [E]: DO capability, OAuth, reconnection, tool listing; repo already has its own Worker MCP client with per-claim auth (`index.ts`, `shouldConnectMcp`). Moving MCP into the DO crosses the Worker/DO split, adds `@modelcontextprotocol/client@2.3.1` and parity work; skip unless MCP OAuth/elicitation is needed.
- **web_search / web_fetch / browser tools** [I]: built for Pi harnesses; wrappable as `AgentTool`s, but each is a new tool name (catalog/price/effect-class/allowlist) needing Cloudflare bindings + self-host stubs — a separate feature spike, not a runtime migration.

## 6. Recommendation [I]

**Keep the hand-rolled runtime; do not adopt PiHarness now.** It is experimental, has one-way
storage upgrades, inverts the Worker/DO boundary, and would replace invariant-bearing code (journal
fence, steer modes, approval park/resume, paid skills, event contract) with a framework that
explicitly lacks approvals, deletion, and Node parity. Revisit only when ALL hold: (a) upstream drops
the experimental / one-minor-per-release regime for ≥2 consecutive releases; (b) a concrete product
need requires durable tool parking/forking beyond backend re-dispatch (e.g. approvals waiting without
a re-wake, or session forks); (c) owner accepts dropping Node parity or funding a Node Lifecycle +
DO-storage emulation.

If a spike branch is ever opened, gates before any merge:
- `tests/parity/*.test.ts`: all 9 scenarios (line-by-line; `two-subagents`/`two-agents` sets).
- Journal: worker + self-host `journal.test.ts` (fail-closed ambiguous intent, `pinRequestId`,
  exactly-once monitor write, cancel) + a crash-injection test (evict mid-tool call) proving a paid
  call is never sent twice.
- `approval-checkpoint.test.ts`, `approval-state.test.ts`; `multimodal.test.ts`;
  `child-replay.test.ts`, `spawn-subagent.test.ts`; `steer-turn.test.ts`, `steer.test.ts`;
  `timezone.test.ts`; `contract.test.ts` (contract v2); self-host `schedules.test.ts`,
  `lock.test.ts`, `schedules-push.test.ts`; root `npm test`.
- A written migration plan for existing `CHAT_DB`/`CHAT_FILES` history and in-flight runs.
Any gate failing rejects adoption; keep additive pieces only.

## 7. Scale decision note (already documented) [E]

`docs/self-host.md` §10 states the single-writer scale decision: one writer at a time by design
(single-instance lock refuses a second process; synchronous `node:sqlite` `BEGIN IMMEDIATE` blocks
the event loop), split to one DB per agent only when `sqlite: database is locked` appears in a day's
logs or p95 TTFT grows with concurrently active agents, seam in `storage.ts`. Pi Durable assumes the
same single-writer model ("One process writes a storage at a time"), so it changes nothing here.

## 8. Unverified

- Whether `agents/lifecycle` + `PiHarness` run under the Node self-host runtime at all (pi-durable's SQLite core is portable; DO adapter/alarms are platform APIs).
- Exact DO alarm subrequest accounting vs the repo's per-invocation budget (50 free floor); whether `agents@0.36.0`'s PiHarness tracing works before 0.37.0 despite the code present.
- Whether `pi-images` Cloudflare processors work in Workers; pi-durable fit within DO value/size limits for this repo's transcripts (no load test); exact mapping from Pi `watch()`/`pi.live` to the repo's SSE event contract (not attempted).
- Docs page's Pi 1.8 / peer ~1.8.0 vs npm 0.36.0/~1.9.0 and 0.37.1/~1.10.0 — treated as docs lag; no CHANGELOG in the installed package to confirm.
- No real-world benchmarks or postmortems of Pi Durable were found in fetched sources.
