# cloudflare-always-on-agent — agent instructions

The Always-On Worker: Firmngin pushes every queued data-agent turn here as a
signed `POST /v1/wake`; the Worker claims it, runs it against the workspace's own
model provider (BYOK), streams deltas/tool calls back, and reports the terminal
state. One deployment serves a whole workspace.

Read before editing:

- [`docs/steer-and-durability.md`](docs/steer-and-durability.md) — the steer
  inbox and the run journal (intent before effect, tool results fenced).
- [`README.md`](README.md) — deploy, bindings, provider matrix.

## Shape

| Path | What lives there |
|---|---|
| `src/index.ts` | Worker entrypoint, wake gate, **builtin** step engine, MCP client, runtime HTTP seams |
| `src/pi/engine.ts` | the **pi** loop engine (`runAgentLoop` from `@earendil-works/pi-agent-core`) |
| `src/pi/prompt.ts` | one system-prompt assembly for both engines |
| `src/pi/skills.ts` | claim skills: index, `load_skill`, and the tools a skill unlocks |
| `src/pi/agent-tools.ts` | permanent tools (paid, monitoring, follow-ups, resume, rename, recall) |
| `src/pi/subagent.ts` | `spawn_subagent`, one level deep |
| `src/runtime/*` | journal, steering, compaction, recall, budgets, chat storage |

**Two engines must agree.** `AGENT_ENGINE=pi|builtin` selects the loop; every
tool, lane rule, and refusal has to behave the same in both, and the harness runs
both. A change to one engine is a change to the other until a test says otherwise.

## Invariants (breaking one is a bug, not a style choice)

1. **A tool name is a contract.** The backend, the journal's replay key
   (`<tool>:sha256(args)`), the price catalogue and the paid endpoints all key on
   the internal ids (`clairic_extract`, `jev_decide`, `manage_agent_monitors`, …).
   Renaming one is a data migration, not an edit. The two paid tools are the one
   exception in the other direction: the model calls their public aliases
   (`data_reader`, `decision_assistant`) while the ids above stay the wire contract.
2. **Every tool call is fenced by the run journal** before its effect
   (`journalToolCall` in `src/runtime/tool-journal.ts`). A paid call's
   `request_id` is pinned per call before the request leaves; a monitor write
   carries no idempotency key and is therefore sent exactly once.
   New tools **must** be classified in `effectClassFor` / `READ_ONLY_TOOLS`.
3. **Steering and naming stay alive.** `getSteeringMessages` is drained at each
   loop boundary (both engines) and intake closes on the last one; the first
   interactive turn of a thread is also the one that names it. A turn that stops
   draining, or closes late, breaks both silently.
4. **Lane decides writes, not the Worker.** Only an interactive turn may change a
   standing task, and the backend re-checks it on the token (`turnWritesAllowed`).
5. **Fail closed on money.** A call that would spend credit and cannot be
   journaled is refused, not sent; a tool the turn was not granted is not
   registered at all.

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

- The mapping is `SKILL_UNLOCKS` in `src/pi/agent-tools.ts`, left column to middle.
  The claim gains no field: **the skill is the switch** — a switch that is off is a
  skill that is not sent, and a tool that then cannot be called at all.
- The right-hand column is what the tool's own POST path, the price catalogue and
  the journal's replay key use, and it never follows the alias. Both engines
  canonicalise the call (`canonicalToolName`) before journaling and classifying the
  effect, so a run recorded before the alias existed still matches its fence, and a
  paid call still classifies as paid.
- Nothing the model reads carries the id or the vendor: tool descriptions, the
  `load_skill` result, refusals and tool results all say `data_reader` /
  `decision_assistant`. A runtime answer that echoes the stored id (a deferred
  step's `tool` field, for one) is rewritten by `publicToolText`.
- `createLoadSkillTool(skills, { unlocks, unlock })` registers the unlocked tool into
  **the turn's own tool array**. That array is the one thing a loop reads before
  every request (pi declares `context.tools` to the transcript as
  `toolsAdded`/`toolsRemoved`; the builtin loop re-sends its list every step), so a
  push shows up at the **next** step and never at step 0. A call made in the same
  response as its load is refused (`sameStepUnlockText`): the builtin engine
  snapshots the offered names once per request, pi gates with `prepareRequest` +
  `beforeToolCall`.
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

Both engines, both lanes: the builtin engine parses the same skills, renders the
same index and offers the same `load_skill`.

## Working agreements

- **Do not** `go build`-equivalent blindly: run `npm test` (node's test runner),
  never `wrangler deploy`, from an agent turn; deploys are the owner's.
- Tests are `node --experimental-transform-types --test 'tests/*.test.ts'`.
  End-to-end turn tests go through `tests/support/worker-harness.ts` (mock
  backend + provider + MCP on `globalThis.fetch`), and assert on the request
  bodies the model was offered, not on internals.
- `releases/` holds the old commit-based bundles; never edit or regenerate one. New
  releases are built by `.github/workflows/release.yml` on every merge to `main` and
  attached to a GitHub Release (`worker-<sha12>`) with `scripts/build-release.mjs` —
  never committed here.
