# always-on-agent — agent instructions

The Always-On Worker: Firmngin pushes every queued data-agent turn here as a
signed `POST /v1/wake`; the runtime claims it, runs it against the workspace's own
model provider (BYOK), streams deltas/tool calls back, and reports the terminal
state. One deployment serves a whole workspace.

Read before editing:

- [`docs/steer-and-durability.md`](docs/steer-and-durability.md) — the steer
  inbox and the run journal (intent before effect, tool results fenced).
- [`docs/self-host.md`](docs/self-host.md) — the same source on Node: Docker,
  tunnel/proxy in front, the env the process reads.
- [`README.md`](README.md) — deploy, bindings, provider matrix.

## One source, two hosts

`packages/worker-cf` is the Worker. `packages/agent-selfhost` runs **that same
source** as a Node 22 process: `node:http` in place of `fetch`, `node:sqlite` in
place of D1, a directory in place of R2. It imports
`worker-cf/src/index.ts` (the entrypoint) and `worker-cf/src/durable/object-core.ts`
(the agent object's decisions) and supplies only the platform half, so a fix in
`worker-cf` lands in both. `tests/parity/` runs each scenario under Miniflare and
under the real self-host runtime and diffs the traces line by line — the two
hosts must agree.

| Path | What lives there |
|---|---|
| `packages/worker-cf/src/index.ts` | Worker entrypoint, wake gate, turn runner, MCP client, runtime HTTP seams |
| `packages/worker-cf/src/durable/object-core.ts` | the agent object's platform-free decisions: wake gate, steer inbox, journal fence, schedule sync, `enqueueDueRun` |
| `packages/worker-cf/src/durable/agent.ts` | the Cloudflare half of that object: `DurableObject`, SDK `Scheduler`, `ctx.storage` |
| `packages/worker-cf/src/pi/engine.ts` | the **pi** loop engine (`runAgentLoop` from `@earendil-works/pi-agent-core`) |
| `packages/worker-cf/src/pi/prompt.ts` | the system-prompt assembly |
| `packages/worker-cf/src/pi/skills.ts` | claim skills: index, `load_skill`, and the tools a skill unlocks |
| `packages/worker-cf/src/pi/agent-tools.ts` | permanent tools (paid, monitoring, follow-ups, resume, rename, recall) |
| `packages/worker-cf/src/pi/expression.ts` | `set_expression`: local mascot mood tool (name, expression list, schema, validation) |
| `packages/worker-cf/src/pi/findings.ts` | `report_findings`: local structured findings tool (limits, schema, validation, `finding_key`) |
| `packages/worker-cf/src/pi/subagent.ts` | `spawn_subagent`, one level deep |
| `packages/worker-cf/src/runtime/*` | journal, steering, compaction, recall, budgets, chat storage, context bounding, tool progress |
| `packages/worker-cf/src/runtime/attachments.ts` | image sniffing, content-based text detection, bounded inline text budget (water-filling, cuts stated) |
| `packages/worker-cf/src/runtime/attachment-tools.ts` | `list_attachments`, `read_attachment`, `search_attachment` over one conversation's `CHAT_FILES` prefix |
| `packages/agent-selfhost/src/*` | the Node half: `main.ts` boots the Worker entrypoint, `object.ts`/`namespace.ts`/`storage.ts`, `sqlite.ts` (D1), `files.ts` (R2), `schedules.ts`, `lock.ts` |
| `packages/agent-selfhost/src/ui.ts` | bundled chat UI: static SPA from `UI_DIR`, `/ui/login/*` PKCE broker, same-origin `/api/v1/*` reverse proxy in front of the Worker |
| `tests/parity/*` | the Miniflare trace vs the self-host trace, diffed; `out/` is generated (`tests/parity/.gitignore`) |

**One loop: pi.** The turn engine is `runAgentLoop` from
`@earendil-works/pi-agent-core` (`packages/worker-cf/src/pi/engine.ts`); there is
no second loop. Every tool, lane rule, and refusal is exercised through the pi
engine on both hosts, and the parity suite compares the hosts' traces.

## Invariants (breaking one is a bug, not a style choice)

1. **A tool name is a contract.** The backend, the journal's replay key
   (`<tool>:sha256(args)`), the price catalogue and the paid endpoints all key on
   the internal ids (`clairic_extract`, `jev_decide`, `manage_agent_monitors`, …).
   Renaming one is a data migration, not an edit. The two paid tools are the one
   exception in the other direction: the model calls their public aliases
   (`data_reader`, `decision_assistant`) while the ids above stay the wire contract.
2. **Every tool call is fenced by the run journal** before its effect
   (`journalToolCall` in `packages/worker-cf/src/runtime/tool-journal.ts`). A paid
   call's `request_id` is pinned per call before the request leaves; a monitor write
   carries no idempotency key and is therefore sent exactly once.
   New tools **must** be classified in `effectClassFor` / `READ_ONLY_TOOLS`.
3. **Steering and naming stay alive.** The turn drains its steer inbox at each loop
   boundary — `getSteeringMessages` / `getFollowUpMessages` in the pi engine, wired
   to `drainSteering` / `closeSteering` (`runtime/turn-durability.ts`) and each
   host's object core — and intake closes on the last one. How many queued inputs a boundary
   takes is `STEERING_MODE` / `FOLLOWUP_MODE` (`one-at-a-time` by default, or
   `all`); what it does not take stays in the durable inbox, never dropped early,
   and intake does not close while items are still undelivered. The first
   interactive turn of a thread is also the one that names it. A turn that stops
   draining, or closes late, breaks both silently.
4. **Lane decides writes, not the Worker.** Only an interactive turn may change a
   standing task, and the backend re-checks it on the token (`turnWritesAllowed`).
5. **Fail closed on money.** A call that would spend credit and cannot be
   journaled is refused, not sent; a tool the turn was not granted is not
   registered at all.
6. **Independent calls overlap; the fence is still per call.** One step's tool
   calls run at once up to `TOOL_CONCURRENCY` (default 4, `runtime/tool-scope.ts`);
   a tool whose effect must not overlap another (`executionMode: "sequential"`, the
   write tools in `SEQUENTIAL_TOOLS`) makes its whole batch run one call at a time.
   Two orders, and they are not the same one: the **model** reads the results in
   the order it asked (the transcript keeps source order), while the **wire**
   reports each `tool.result` the moment that call finishes (completion order,
   with its `duration_ms`). Each call is still claimed and recorded on its own
   journal key, so two overlapping calls are two fenced calls, never one unfenced
   pair. A sub-agent gets its own scope: a spawn holds a slot of the parent's for
   its whole lifetime, so a child reading from that scope would wait for the spawn
   that is waiting for it.
7. **Time is the owner's, never the machine's.** The container runs in UTC and
   the owner usually does not. A cron expression travels with its IANA zone and is
   evaluated on that wall clock, DST-correct (`runtime/timezone.ts`); the system
   prompt's clock renders in the owner's zone and names it; stored and wire values
   stay UTC ISO-8601, and a missing or unknown zone falls back to `UTC` *and says
   so* instead of assuming the host's. Nothing reads `process.env.TZ`.

## Paid tools as skills (the switch contract)

`clairic_extract` and `jev_decide` are **not** part of a turn's tool list. The
backend turns each owner switch into a **skill** on the claim:

```json
"skills": [
  { "name": "data_reader",        "description": "…", "content": "…" },
  { "name": "decision_assistant", "description": "…", "content": "…" }
]
```

| Skill (public, model-facing) | Unlocks (name the model calls) | Wire id (internal) |
|---|---|---|
| `data_reader` | `data_reader` | `clairic_extract` |
| `decision_assistant` | `decision_assistant` | `jev_decide` |

- The mapping is `SKILL_UNLOCKS` in `packages/worker-cf/src/pi/agent-tools.ts`,
  left column to middle. The claim gains no field: **the skill is the switch** — a
  switch that is off is a skill that is not sent, and a tool that then cannot be
  called at all.
- The right-hand column is what the tool's own POST path, the price catalogue and
  the journal's replay key use, and it never follows the alias. The runtime
  canonicalises the call (`canonicalToolName`) before journaling and classifying the
  effect, so a run recorded before the alias existed still matches its fence, and a
  paid call still classifies as paid.
- Nothing the model reads carries the id or the vendor: tool descriptions, the
  `load_skill` result, refusals and tool results all say `data_reader` /
  `decision_assistant`. A runtime answer that echoes the stored id (a deferred
  step's `tool` field, for one) is rewritten by `publicToolText`.
- `createLoadSkillTool(skills, { unlocks, unlock })` registers the unlocked tool into
  **the turn's own tool array**. That array is the one thing a loop reads before
  every request (pi declares `context.tools` to the transcript as
  `toolsAdded`/`toolsRemoved`), so a push shows up at the **next** step and never
  at step 0. A call made in the same response as its load is refused
  (`sameStepUnlockText`): pi snapshots the offered names once per request via
  `prepareRequest` and gates with `beforeToolCall`.
- Sub-agents may unlock for themselves: `createSubagentRunner` builds a fresh list,
  a fresh `load_skill` and a fresh gate **per spawn**, so a child's unlock reaches
  neither the parent nor a second spawn.
- A name outside the offered set never reaches the MCP client. Membership in the
  offered list is the check — not "is it locked" — because a hallucinated name must be
  refused instead of being answered by a workspace server.
- Locked names stay **reserved** (`withoutInternalNames`) under **both** names: a
  workspace MCP server cannot stand behind `data_reader` while the real tool waits for
  its skill, nor behind `clairic_extract` (the id a historical journal keyed on).
- Vendor words (`Clairic`, `Jev`) never appear in text the model reads. The aliases
  are what the model must call; the ids only reach the wire, the journal and the
  price catalogue.

Both lanes, both hosts: the pi engine parses the same skills, renders the same
index and offers the same `load_skill`.

- **Attachments are read on demand, never cut silently.** Text is decided by content (`runtime/attachments.ts`), up to 20 attachments per message, images bounded at 4 MiB each and 16 MiB per message; inline text shares 60,000 chars per message / 20,000 per file, every cut naming the file and how to continue. `list_attachments`, `read_attachment` and `search_attachment` (`runtime/attachment-tools.ts`) read only one conversation's `CHAT_FILES` prefix, are read-only and reserved, and are offered only when the conversation has attachments (never on a manager turn). `run_python` stages named attachments, text or binary, read-only under `/attachments/` for one call.

## Working agreements

- Run `npm test` at the root: it is `npm test --workspaces --if-present`, so both
  packages run. Per package the command is `node --experimental-transform-types
  --import ./tests/support/register-ts.mjs --test 'tests/*.test.ts'` — the
  `--import` loader is **required** (TS parameter properties, `.ts` import
  specifiers).
- **Parity is not part of `npm test`** (it lives outside `packages/`). Run it
  explicitly after touching either host, either engine, or the object core:
  `node --experimental-transform-types --import ./packages/worker-cf/tests/support/register-ts.mjs --test 'tests/parity/*.test.ts'`
  A scenario is compared line by line, except the ones marked `unordered`
  (`two-subagents`, `two-agents`): two independent turns reaching the provider in
  a fixed order is not behaviour either host promises, so those compare the set of
  requests and the set of events (`ParityRun.events`) instead of the batches. A
  scenario may also declare `schedules` (armed through `/v1/schedules`, with
  `run_at_in_ms` resolved by the harness) and `turns` (extra wakes dispatched
  together).
- End-to-end turn tests go through
  `packages/worker-cf/tests/support/worker-harness.ts` (mock backend + provider +
  MCP on `globalThis.fetch`), and assert on the request bodies the model was
  offered, not on internals. Self-host tests use
  `packages/agent-selfhost/tests/support/harness.ts`.
- **Bots are managed through the orchestrator.** `packages/worker-cf/src/pi/manage-bots.ts`
  holds `create_bot` / `update_bot` / `delete_bot`, offered only on a manager turn
  with a grant: the local console's (`manager.agents`) or a backend claim's
  `manage_bots`, always on the interactive lane and never on a scheduled run. They
  are writes classified in `effectClassFor`, listed in `SEQUENTIAL_TOOLS` and
  `RESERVED_TOOL_NAMES`, and fenced by the run journal. Only `create_bot` is
  replay-safe: its id derives from the run id plus the journal-pinned `request_id`; `delete_bot` requires the exact name and refuses
  after a delegate result was read. A backend turn sends only the fields its
  endpoint accepts (no timezone, files or code mode) and keeps a turn-local
  directory in sync so a bot created in the turn is delegatable in it.
- **Read the code, not the comments.** A comment is a claim, not a spec: it can
  describe a version of the function that no longer exists. Understand a function by
  reading its body, its callers and its tests, and never cite a comment as the reason
  to trust a behavior. (A `shortcut:` comment states a known limit — verify the limit
  in the code too.)
- **Never** `wrangler deploy` (or start the self-host stack) from an agent turn;
  deploys are the owner's.
- A release is built by `.github/workflows/release.yml` on every merge to `main`
  (paths-filtered: `packages/**`, the root lockfile, the build script) and attached
  to a GitHub Release (`worker-<sha12>`) with `scripts/build-release.mjs`. Bundles
  are never committed here; the old `releases/<sha>/` directories live only in Git
  history. The self-host image is built by `Dockerfile` + `docker-compose.yml`,
  documented in `docs/self-host.md`.
