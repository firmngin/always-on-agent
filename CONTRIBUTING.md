# Contributing

Thanks for taking a look. This repo is the Always-On Agent runtime: one source, two hosts. Read [AGENTS.md](AGENTS.md) before changing code; it is the working contract for this repository.

## Setup

You need Node.js 22.13 or newer and npm 11 (the version pinned in `packageManager` in `package.json` owns the lockfile).

```bash
npm ci
```

The tests use TypeScript parameter properties and `.ts` import specifiers, so the `--import` loader is required when running them directly.

## Tests

Run unit tests for both packages from the root:

```bash
npm test
```

That runs `npm test --workspaces --if-present`; per package the command is:

```bash
node --experimental-transform-types --import ./tests/support/register-ts.mjs --test 'tests/*.test.ts'
```

Parity is not part of `npm test` because it lives outside `packages/`. Run it after touching either host, either engine, or the object core:

```bash
node --experimental-transform-types --import ./packages/worker-cf/tests/support/register-ts.mjs --test 'tests/parity/*.test.ts'
```

A parity scenario is compared line by line, except the ones marked `unordered` (`two-subagents`, `two-agents`): those compare the set of requests and the set of events instead of the batches. A scenario may also declare `schedules` (armed through `/v1/schedules`, with `run_at_in_ms` resolved by the harness) and `turns` (extra wakes dispatched together).

End-to-end turn tests go through `packages/worker-cf/tests/support/worker-harness.ts` (mock backend, provider and MCP on `globalThis.fetch`) and assert on the request bodies the model was offered, not on internals. Self-host tests use `packages/agent-selfhost/tests/support/harness.ts`.

## Project layout

| Path | What lives there |
|---|---|
| `packages/worker-cf/src/index.ts` | Worker entrypoint, wake gate, turn runner, MCP client, HTTP seams |
| `packages/worker-cf/src/durable/object-core.ts` | Platform-free object decisions: wake gate, steer inbox, journal fence, schedule sync |
| `packages/worker-cf/src/durable/agent.ts` | The Cloudflare half: `DurableObject`, SDK scheduler, `ctx.storage` |
| `packages/worker-cf/src/pi/*` | The pi loop engine, prompt assembly, skills, permanent tools, sub-agents |
| `packages/worker-cf/src/runtime/*` | Journal, steering, compaction, recall, budgets, chat storage, context bounding, tool progress |
| `packages/agent-selfhost/src/*` | The Node half: boot, object, storage, SQLite (D1), files (R2), schedules, lock, UI |
| `tests/parity/*` | Miniflare trace vs self-host trace, diffed; `out/` is generated and ignored |
| `docs/*` | Guides for self-hosting, Cloudflare, deploy modes, providers, steering and durability |

## Invariants that matter

The full list is in [AGENTS.md](AGENTS.md#invariants-breaking-one-is-a-bug-not-a-style-choice). The ones a change most often breaks:

1. **A tool name is a contract.** The backend, the journal replay key, the price catalogue and the paid endpoints key on the internal tool ids. Renaming one is a data migration, not an edit. The paid tools are called by the model under their public aliases (`data_reader`, `decision_assistant`); the ids stay the wire and journal contract.
2. **Every tool call is fenced by the run journal before its effect.** New tools must be classified in `effectClassFor` / `READ_ONLY_TOOLS`. A call that would spend credit and cannot be journaled is refused, not sent.
3. **Steering and naming stay alive.** The turn drains its steer inbox at each loop boundary and closes intake on the last boundary. Undelivered inputs stay in the durable inbox, never dropped early.
4. **Lane decides writes.** Only an interactive turn may change a standing task; the backend re-checks it on the token.
5. **Independent calls overlap, but the fence is per call.** A `sequential` tool makes its whole batch run one call at a time. A sub-agent gets its own scope.
6. **Time is the owner's.** A cron expression travels with its IANA zone and is evaluated on that wall clock, DST-correct. Stored and wire values stay UTC ISO-8601. Nothing reads `process.env.TZ`.
7. **Read the code, not the comments.** A comment is a claim, not a spec. Understand a function by its body, its callers and its tests.

Both hosts must stay in agreement. A fix in `packages/worker-cf` lands in both, because `packages/agent-selfhost` imports the same entrypoint and object core.

## Pull requests

- Keep the change focused and explain what it changes and why.
- Add or update a test for non-trivial logic, and run `npm test` plus the parity command above when you touch either host, either engine, or the object core.
- Do not commit release bundles. Releases are built by `.github/workflows/release.yml` on merge to `main` and attached to a GitHub Release.
- Do not deploy (`wrangler deploy`) or start the self-host stack from an agent turn; deploys are the owner's.
- Never include real credentials, `.env` contents or tokens in a PR, an issue or a commit.
- Report security issues as described in [SECURITY.md](SECURITY.md), not in a public issue with details.
