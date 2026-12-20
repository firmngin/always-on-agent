# Steering and durable turns (Worker 2.7.0)

Status: implemented in the Worker (`src/index.ts`, `src/runtime/steer*.ts`,
`src/runtime/tool-journal.ts`, `src/runtime/model-cache.ts`, `src/durable/agent.ts`). The backend side of
§2 is **not** implemented yet: until it relays steers, `POST /v1/steer` is
simply never called and every turn runs exactly as it did in 2.6.0 — except for
the journal's failure policy (§4.2), which is live.

Two capabilities, one Durable Object (`w:{workspace_id}:a:{agent_id}`):

| Capability | What it is | What it is not |
|---|---|---|
| **Steer** | the owner's message that arrives *while* a turn is running, ordered and deduped in the object, drained by the turn that accepted it at a model boundary | not a second queue, no polling, nothing stored on the Firmngin side, never forwarded to another turn |
| **Run journal** | durable progress for one run: tool intents written before effects, completed results, the paid `request_id`, the owner's stop | not chat history, not a transcript, no arguments, no tokens |

Everything below is what the Worker does. The only backend obligation is §2.

---

## 1. Where a steer goes

```
owner sends a message mid-turn
        │
        ▼
Firmngin (auth, ownership, plan)  ──signed POST /v1/steer──►  Worker
        │   stateless: keeps nothing                 1 verify signature (path-bound)
        │   of the steer itself                      2 validate identity + workspace
        ▼                                            3 DO.acceptSteer  (ordered, deduped)
Firmngin gives the owner the answer                  4 200 {accepted:true,id} | 409
                                                              │
                                     (the accepting turn) ────┘
                                     drains at the next model boundary,
                                     injects the owner's words as a user
                                     message, oldest first
```

`GET /` and the existing routes are unchanged. The inbound signed surface is now
`/v1/wake`, `/v1/schedules`, `/v1/chat-storage`, `/v1/steer`.

## 2. Wire contract — `POST /v1/steer`

Signed exactly like `POST /v1/wake` (`src/runtime/wake-auth.ts`), with the same
key: `WAKE_SECRET` when set, otherwise `HMAC-SHA-256(WORKER_TOKEN, "firmngin/data-agent/wake-signing-key/v1")`.

### Headers

| Header | Value |
|---|---|
| `X-Firmngin-Timestamp` | unix seconds; ±300 s of the Worker's clock |
| `X-Firmngin-Nonce` | `[A-Za-z0-9_-]{16,128}` (fresh per request) |
| `X-Firmngin-Deployment-ID` | uuid of the deployment |
| `X-Firmngin-Workspace-ID` | uuid of the workspace |
| `X-Firmngin-Body-SHA256` | lowercase hex SHA-256 of the exact body bytes |
| `X-Firmngin-Signature` | `v1=<hex HMAC-SHA-256>` |
| `Content-Type` | `application/json` |

### Canonical string (byte-identical to the wake verifier)

```
POST\n
/v1/steer\n
<X-Firmngin-Timestamp>\n
<X-Firmngin-Nonce>\n
<body sha256, lowercase hex>\n
<X-Firmngin-Deployment-ID>\n
<X-Firmngin-Workspace-ID>
```
HMAC-SHA-256 keyed with the signing key, hex-encoded, prefixed `v1=`.

Because the path is inside the canonical string, a signature made for
`/v1/wake` **cannot** be spent on `/v1/steer`, and a query string is not part of
the contract (a request with `?…` is `404`).

### Body

```json
{
  "workspace_id": "7492252c-72a3-4d68-befb-07da8484cc23",
  "agent_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  "conversation_id": "99999999-2222-3333-4444-555555555555",
  "run_id": "11111111-2222-3333-4444-555555555555",
  "client_message_id": "cm-7f3a",
  "content": "check the garage door, not the pump"
}
```

| Field | Rule |
|---|---|
| `workspace_id`, `agent_id`, `conversation_id`, `run_id` | uuid; all four required (`isUuid`, same check as the wake's ids) |
| `client_message_id` | 1–128 chars; **the idempotency key of this path** |
| `content` | trimmed; non-empty; ≤ 4096 UTF-8 **bytes** (≈ one spoken paragraph) |

`workspace_id` must equal the signed `X-Firmngin-Workspace-ID` (case-insensitive)
or the request is `403` — the signature says who sent it, the body still has to
belong to the workspace the key is bound to.

The whole body is bounded at 16 KiB (`STEER_BODY_LIMIT_BYTES`), read with a
streaming limit before the signature is verified.

### Responses

| Status | Body | Meaning |
|---|---|---|
| 200 | `{"accepted":true,"id":"<uuid>"}` | accepted for `run_id`; `id` is the inbox item (`crypto.randomUUID()`, so always a UUID). **The same `client_message_id` answers the same `id` and stores nothing new** — even after the run that accepted it ended. |
| 409 | `{"accepted":false,"error":"NOT_ACTIVE"}` | no live interactive turn for that conversation (not started, or its lease ran out) |
| 409 | `{"accepted":false,"error":"STALE_RUN"}` | the thread's live turn is a different run, this run already closed intake, or this `client_message_id` was already answered for another run |
| 409 | `{"accepted":false,"error":"INBOX_FULL"}` | 12 undelivered inputs already held for this agent |
| 400 | `{"accepted":false,"error":"INVALID_STEER_BODY"}` | not an object, or an id/key missing or malformed |
| 400 | `{"accepted":false,"error":"STEER_CONTENT_EMPTY"}` | `content` is blank |
| 401 | `{"accepted":false,"error":"INVALID_STEER_SIGNATURE"}` | bad signature, stale timestamp, body-hash mismatch, replay-window failure |
| 403 | `{"accepted":false,"error":"STEER_BINDING_MISMATCH"}` | body workspace ≠ signed workspace |
| 413 | `{"accepted":false,"error":"STEER_CONTENT_TOO_LARGE"}` / `"BODY_TOO_LARGE"` | content over 4 KiB / body over 16 KiB |
| 503 | `{"accepted":false,"error":"STEER_NOT_CONFIGURED"}` | no signing key or no `WORKSPACE_AGENT` binding |
| 503 | `{"accepted":false,"error":"STEER_UNAVAILABLE"}` + `Retry-After: 2` | the object could not be reached; **not** a refusal — retry the relay |

The backend obligations, in one line each:

1. Sign `/v1/steer` with the same signer it uses for `/v1/wake`.
2. Send the four uuid ids and the owner's text; keep `client_message_id` **stable
   across retries** (it is what makes the retry idempotent).
3. `200` → the run named by `run_id` has the message. Do not also queue it.
4. `409` → **final for that message**: nothing entered the run, and the relay
   never replays it. The text is not lost — the refusal is the cue for the
   *dashboard* to send the same content as the thread's next turn (a new POST, a
   new `client_message_id`, no `mode`/`target_run_id`). The relay itself stays
   stateless and never queues anything.
5. `503 STEER_UNAVAILABLE` → retry the same signed request.
6. Store no steer state of its own. The Worker's object is the only ordered copy.

A retried relay gets the same answer it got the first time — the same `id` for an
accepted message, the same refusal for a refused one — for the 30-minute dedupe
window. That is why 4 is safe to state so bluntly: the relay can never be holding
a "maybe".

## 3. Inbox semantics (the object)

Key `steer_inbox_v1`, one JSON value per agent:

```ts
{ next_seq,
  active: { [conversation_id]: { conversation_id, run_id, lane, opened_at, expires_at, closed_at? } },
  items:  [ { id, seq, conversation_id, run_id, client_message_id, content, accepted_at } ],
  seen:   { [client_message_id]: { id, at, run_id, accepted, error? } } }
```

| Rule | Behaviour |
|---|---|
| **Register before accepting** | A turn calls `openSteerTurn` after its claim and before its first model request. Only the `interactive` lane opens intake; a background/scheduled run never does, so a steer to it is `NOT_ACTIVE`. |
| **An item belongs to one run** | accept requires `active[conversation].run_id === body.run_id`; drain requires the live run **and** `item.run_id`. A turn that lost the thread cannot consume a newer run's inputs, and a newer run cannot consume an older run's. |
| **No forwarding** | An item accepted and never drained is dropped by its own run's close (`closeSteerTurn`), by the owner's stop (`cancelSteerTurn`), and by a takeover (`openSteerTurn` for a different run of the thread). The run it was written for is the only run it can serve; a later turn is answering a different message. |
| **Order** | `seq` is the object's own counter. Drains are `seq ASC`, so retried relays can never reorder the owner's corrections. |
| **Dedupe is per message, both verdicts** | `seen[client_message_id]` records the answer that was given and the run it was about. A retry of an accepted message answers its `id` and stores nothing; a retry of a refused message answers the same refusal — even if a different turn of the thread has opened intake since; a message id that was answered for a different `run_id` is refused `STALE_RUN`. TTL 30 min, bounded to 32 keys. |
| **Takeover** | A different run of the same conversation takes the thread and drops the predecessor's undelivered items. The backend serializes a thread, so a turn running run B proves run A is gone; making B wait out A's 12-minute lease would block the owner's next correction. |
| **Close = last safe boundary** | The engine closes intake when the loop decides no further request will be made (pi: `finishTurn` returning `end` after the final tool-less answer when `MAX_STEPS` or repeated tool failures end the tool loop) **and the turn closes it again the moment the engine returns** — the tail (final delta batch, terminal report, thread title) can take seconds and no boundary survives it. It also closes once in the turn's `finally`. After that: `STALE_RUN`, and undrained items are gone. While undelivered items remain the loop keeps polling at each boundary instead of closing. |
| **Drain = delivery** | An item leaves the object when the loop is about to send it to the model. How many one boundary may take is `STEERING_MODE` / `FOLLOWUP_MODE`: `one-at-a-time` (the default, pi's own `steeringMode`/`followUpMode`) takes the oldest and leaves the rest in the inbox for the following boundaries; `all` takes up to 4 (`MAX_STEER_DRAIN`). Either way an item not yet drained is durable and unreported, and its order is kept for the next boundary — of the same run. |
| **Lease** | `expires_at = open + 12 min` (`STEER_TURN_LEASE_MS`, vs the 4-minute turn cap). A turn that dies without closing stops accepting once the lease passes. |
| **TTL** | Undelivered items expire 30 min after acceptance (`STEER_ITEM_TTL_MS`); they are corrections to an answer, not mail. |
| **Deletion** | `deleteSteerState({conversation_id})` drops one thread's fence and items; without an id, every steer this agent holds. Dedupe keys are left to their TTL (they hold no content, and forgetting one early would let a retry enqueue a duplicate). Pruning runs on every entry point. |
| **Bounds** | 12 items (`MAX_STEER_ITEMS`), 4 KiB content each, 32 dedupe keys — worst case ≈ 60 KiB of the 128 KiB value cap. |

Consequence, stated plainly: an item is delivered at the boundary its own run
reaches, or the run refuses it. A steer that arrives while the reply is being
written is delivered — pi polls its inbox after every completed turn and answers
what it finds — so "the answer was already the last one" no longer decides it. A steer
that arrives once the loop can make no further request is refused `STALE_RUN`,
which is a fact the client can act on: the dashboard sends the same text as the
thread's next turn. Neither path drops the owner's words.

### Where a drained steer lands in the turn

* **pi engine** — `getSteeringMessages`, pi's own seam: called before the first
  request and again after each turn's tool calls. `getFollowUpMessages` is wired
  to the same inbox and polled once the turn would otherwise stop, so a steer
  accepted while the last answer was streaming is answered in the same run.
  Steering messages are appended to the transcript as `user` messages by the loop
  itself.
The loop resolves `STEERING_MODE` / `FOLLOWUP_MODE` the same way for every turn
(`queueMode` in `runtime/turn-durability.ts`): anything other than `all` is
`one-at-a-time`, so a deployment that sets nothing behaves like the library
default. `one-at-a-time` is what keeps a burst of corrections from landing on the
model as one wall of text: each boundary answers the oldest, and the rest waits
in the durable inbox for the boundary that answer opens.

A steer is never injected *between* an assistant message and its tool results
(the provider contract forbids it), so "mid-turn" means *the next model boundary
after the tool batch* — not the instant the owner pressed send.

## 4. Run journal (the object)

### 4.1 Layout

Split per run and per call, because a call's result is bounded but a run's is not:

| Key | Value |
|---|---|
| `run_journal_v2:index` | `{ [run_id]: updated_at }` — the TTL sweep only |
| `run_journal_v2:run:{run_id}` | `{ run_id, conversation_id, turns, cancelled_at?, started_at, updated_at, calls: string[] }` |
| `run_journal_v2:call:{run_id}:{key}` | `{ key, call_id, tool, status: 'intent'\|'done'\|'failed', attempt_id, request_id?, result?, result_truncated?, is_error?, at }` |

No single value can approach the 128 KiB object value cap (a call record is at
most ≈ 4 KiB of result plus a few hundred bytes), so a long run cannot make the
journal unwritable. Runs are swept by TTL (2 h), and sweeping deletes the header
and every record it lists. A full run (`MAX_JOURNAL_CALLS`, 64 records) refuses a
**new** effect (`blocked`, reason `full`) instead of evicting a record: dropping
a completed record would let the call it describes execute a second time, and
dropping a live fence would lose an effect in flight.

Each turn generates an `attempt_id`. Only a record from a **previous** attempt is
a replay; a record this attempt wrote is this attempt's own work (the model asked
again inside one live turn). Within one attempt the model's own `call_id` tells the
two apart: the same `call_id` twice is one call delivered twice and answers from the
record, while a new `call_id` with the same arguments is a second request and runs.

### 4.2 What the dispatch wrapper does

| Situation | Decision |
|---|---|
| no record | `execute`: the intent is written first, in the same transaction |
| `done` from an earlier attempt | `cached`: answer with the recorded result; **no execution** |
| `failed` from an earlier attempt | `cached`: report the recorded failure as a tool error; **no execution** |
| `intent` from an earlier attempt + `request_id` + replay-safe tool | `resend`: execute with the recorded `request_id` substituted — the credit spend is settled once |
| `intent` from an earlier attempt, anything else | `blocked` (`ambiguous`): the model is told the effect may already have landed, and the call is not repeated |
| `done`/`failed` in this attempt, **same `call_id`** | `cached`: one call delivered twice, so it answers instead of running a second write |
| `done`/`failed` in this attempt, new `call_id` | `execute`: a second request the model really made (its pinned `request_id` is kept) |
| the arguments cannot be identified (`unsupported` / `oversized`) | `blocked` for a write or a paid call; `execute` for a read |
| the fence cannot be read, a subrequest was refused, or there is no object | `blocked` (`unavailable`) for a write or a paid call; `execute` for a read |
| the run is full | `blocked` (`full`) for a write or a paid call; `execute` for a read |

**Fails closed before an effect.** A missing Durable Object, an unreadable
journal, a refused subrequest charge, a failed intent write and a hand-off with no
journal at all all mean the same thing: the run cannot prove the call was never
sent, so a call that could land an effect is refused and the model is told so. Only
a classified read degrades — it has no effect to fence, and refusing it would lose
the answer for a bookkeeping failure.

**Atomic decision.** The read, the decision and the intent write happen inside the
object's storage transaction (`RunJournalStorage.claim`), and the answer returned
is the decision that was taken. Two turns claiming the same call — a re-dispatch
racing a slow original, or a duplicate delivery from the backend — see one
`execute` and one `blocked`, never two executions.

**Atomic per-call paid id.** Each paid tool mints a `request_id` inside the tool;
`preparePaidBody` pins it through the object (`pinToolRequestId`) before the
request leaves, keyed by the *call* it belongs to (the model's `call_id`, passed
through the runtime tool request seam). The pin answers the id already recorded
for that call, so a concurrent duplicate sends the same id and is settled once;
a pin that cannot be recorded throws and the request is not sent at all.

* **Replay-safe** is `tool.replay === "safe"`, or the paid tools
  `clairic_extract`, `jev_decide`, `resume_deferred_step`, which carry an id the
  backend settles. Those first two are the tool's internal ids: the model calls
  them as `data_reader` / `decision_assistant`, and the engine canonicalises the
  name before the fence sees it, so the classification and the replay key are the
  ones a run wrote before the aliases existed. Everything else — monitor and
  follow-up writes, MCP tools, `spawn_subagent` — fails closed.
* **Read classification** is by tool and action: `list_devices`, `load_skill`,
  `recall_thread`, and the `list`/`get`/`events`/`strategy` actions of
  `manage_agent_monitors` and the `list`/`get` actions of
  `manage_agent_followups`. Everything else, including every MCP tool, is a
  write. That is conservative in the right direction: an unknown MCP read is
  refused when the journal is unreachable.
* **Replay key** = `tool` + SHA-256 of the full canonical arguments (sorted keys,
  every level kept), taken with the platform's `crypto.subtle.digest` rather than a
  hand-rolled implementation: the key is a security fence, and a digest bug in it
  would silently let two different calls share one. The model's call id is
  deliberately not part of it: a re-dispatched turn regenerates its call ids, so
  keying on them would make every replay look new. The key is bounded: arguments
  over 64 KiB (`MAX_JOURNAL_ARGUMENT_BYTES`), nesting past 64 levels
  (`MAX_JOURNAL_ARGUMENT_DEPTH`), a non-finite number or any non-JSON value have no
  key at all, and an effect carrying them is refused before dispatch instead of
  being identified by a truncated shape. Arguments themselves are never stored —
  only the digest. The 64 KiB bound is not free choice: one paid call is up to
  24,000 UTF-8 bytes of `state` plus a payload JSON, which
  `services/data_agent_tool_service.go` sums into 60,000 bytes and
  `controller/data_agent_tool_controller.go` reads as a body of up to 64 KiB, and
  the canonical form escapes rather than stores, so a bound at the wire size would
  make a valid paid call unidentifiable — it could never be journaled, so it could
  never run.
* **Both suspension points are stop points.** Computing the key and claiming the
  intent are both `await`s. A run the owner stopped during either one sends
  nothing: an abort checked after the claim leaves the intent it recorded (an
  abort is not an outcome), and a stop already known before the dispatch writes
  no fence at all, so a later attempt is free to make the call.
* **An abort is not an outcome.** A call stopped mid-flight leaves its `intent`
  record instead of a fabricated `failed`: the owner's stop says nothing about
  whether the effect landed, and recording a failure would let a re-dispatch
  report an outcome nobody observed.
* **Completed result** is the model-facing text, bounded to 4 KiB per call. A
  result too large to keep is stored as a marked head and replayed with an
  explicit truncation note — never passed off as the whole answer.
* **Progress** is `turns` (assistant turns completed), monotonic, written once per
  turn: a durable, structured record of how far the run got.
* **The owner's stop.** A turn that observes the cancel marks the run
  (`cancelled_at`) and drops that run's undelivered steers. A wake re-dispatched
  for that run reads the marker and returns the cancel **without calling the
  model** — the "no re-execution after cancel" fence.
* **TTL / deletion.** Runs expire 2 h after their last write; `deleteRunJournal`
  is the explicit hook and takes the header and every record.
* **Privacy.** No provider key, no MCP token, no `Authorization` header, no
  argument values, no event content. The journal stores tool names, call ids,
  argument hashes, idempotency ids, the attempt id and bounded result text; steer
  content is the owner's own message in the owner's own object. Neither path logs
  content.

## 5. Risks and limits

1. **Subrequest cost.** Every DO RPC counts as a subrequest. A turn now spends
   `1 open + 1 journal read + 1 claim + 1 outcome per tool call (+1 pin per paid
   call) + 1 progress per assistant turn + 1 close` on top of claims, model steps,
   MCP calls, event batches and the report. On the Workers Free floor (50) a busy
   8-step run can exhaust the budget; the claim then refuses writes and paid calls
   (that is the point — the report and the model steps still have their own
   reservations) and the turn answers with tool errors instead of unreported
   effects. Paid-plan deployments should raise `SUBREQUEST_BUDGET` together with
   `[limits] subrequests`.
2. **A refused effect costs an answer, not a duplicate.** Failing closed means a
   busy or briefly unavailable object turns a monitor write into a tool error the
   model must report. That is deliberate; a monitor write has no idempotency key,
   so a duplicate is worse than a refusal.
3. **A journal written last is a journal lost** — and now a *blocked* call. A crash
   between the effect and the outcome write leaves an `intent`; the next attempt
   refuses it and tells the model the outcome is unknown. A crashed write may need
   the owner to ask again.
4. **New deployments without the object cannot write.** A deployment with no
   `WORKSPACE_AGENT` binding gets a journal with no sink: reads work, writes and
   paid calls are refused. `wrangler.toml` always declares the object, so this only
   affects a hand-built deployment that removed it.
5. **Truncated replays.** A completed result larger than 4 KiB is replayed as its
   head plus a marker. The alternative — re-executing, or dropping the call — is
   worse; the marker is visible to the model and to the owner.
6. **A late steer is refused, not swallowed.** The close sits as close to the
   loop's last boundary as the platform allows, but it is still a separate call: a
   steer accepted in the window between pi's final poll and that close is stored
   and then dropped by the close. The window is a couple of round trips, not the
   seconds of tail work it used to be, and it only shrinks. A steer that misses it
   is refused, and the dashboard turns the refusal into a queued turn.
7. **One live turn per conversation** is assumed. It is enforced by the backend's
   CAS claim and the active-run partial unique index; the object additionally keeps
   the last registered run as the fence, so a second *executing* run would take the
   fence and the first would stop draining. Nothing else assumes exclusivity.
8. **Steer display is the backend's step.** The Worker does not emit a new event
   type for a drained steer (the event contract is unchanged), so the dashboard
   can only show it if the backend renders the relayed `client_message_id` it
   already knows. Otherwise the owner sees the agent act on a message that is not
   in the transcript panel.
9. **Sub-agent calls share the parent's fence, not a namespace of their own.**
   `spawn_subagent` is one journaled effect, and every tool the child calls is the
   same journaled dispatch, so a re-dispatched spawn cannot make the child repeat a
   nested write: its intent and outcome are recorded under this run. One consequence
   is worth naming: an identical call (same tool, same arguments) made by the parent
   and by the child is one key, so in a *later* attempt the second is a replay of the
   first. Inside one attempt the call ids keep them apart (see §4.1). What this
   looks like end to end is `tests/child-replay.test.ts`: a child's mutating MCP
   call lands once, and a second wake of the same run whose spawn prompt was worded
   differently — a new spawn key — is answered `cached` for the nested write
   instead of writing again.
10. **The read/write classification is a table, not a property of the tool.** A
    read-only MCP tool that is not named in `READ_ONLY_TOOLS` is treated as a write
    and refused when the journal is unreachable. Add it to the table if that turns
    out to matter.
11. **No cross-isolate coordination beyond the object.** Two isolates handling two
    different runs on one agent share the object correctly (per-run headers, per-run
    records); nothing here coordinates capacity.
12. **`INBOX_FULL` is a 409 like every other refusal**, and final for that message.
    A backend that retries it as a queued turn would deliver a late correction out
    of context; a backend that drops it silently loses the owner's words. It has to
    surface it.

## 6. Tests (written, not run in this change)

| File | Covers |
|---|---|
| `tests/steer.test.ts` | route classification, body validation and limits, admission (register-before-accept, background lane, stale run, closed intake, lease, full inbox), ordering, bounded drain, strict run binding (no forwarding on close/takeover/stop), sticky dedupe for both verdicts, TTL, deletion |
| `tests/tool-journal.test.ts` | replay key stability (canonical SHA-256 via `crypto.subtle.digest`, deep arguments told apart, unidentifiable arguments refused, one whole backend request fits and only its digest is kept), the decisions per situation (including a duplicate `call_id` answered instead of run again), atomic claim (concurrent duplicates), per-run isolation, per-call paid pinning (including two calls in flight at once), fail-closed on an unreachable/refused/missing journal with reads degrading, abort leaves the intent (including a stop that arrives while the key or the claim is being written), capacity refuses instead of evicting, truncation, TTL and deletion |
| `tests/child-replay.test.ts` | the genuine fence across two wakes of one run: a sub-agent's mutating MCP call lands once, a recovered spawn with a re-worded prompt is a new effect while the nested write replays `cached`, and the write's outcome is recorded once |
| `tests/steer-turn.test.ts` | the signed endpoint end to end (200/409/401/403/400/413/503/405, path-bound signature), a drained steer reaching the first model request, a completed call answered from the object, a refused write never reaching the tool, a sub-agent's call fenced by the same run journal (cached and blocked), claim-before-outcome ordering in the loop, and a cancelled run never reaching the model |
| `tests/model-cache.test.ts` | the request digest (clock normalisation via `composeSystemPrompt`, canonical tools, sensitivity to prompt/messages/steer/tools/model/protocol, non-semantic fields ignored), state TTL and step/per-message/total bounds, the object core get/record/clear/delete methods, an end-to-end re-dispatch that makes no second provider request and no second MCP effect while reporting the cached answer, and a changed prompt that misses the cache while the journal still answers the tool call |
| `packages/agent-selfhost/tests/object.test.ts` | the self-hosted object's RPC surface carries the model-cache methods, and a recorded step round-trips, is bounded, and is cleared with its run journal |

---

## 7. Approval checkpoint (suspend and resume)

An MCP tool the server marks `annotations.destructiveHint === true` does not run
directly: the turn stops at a checkpoint, the backend parks the run in
`waiting_approval` and asks the owner, and an approve re-queues the same run.
The backend half is `firmnginbe/docs/architecture/data-agent-runtime-contract.md §18`;
this section is the runtime half.

| Rule | Behaviour |
|---|---|
| **Which calls ask** | MCP tools whose `tools/list` entry carries `annotations.destructiveHint: true`, plus the internal destructive actions `manage_agent_monitors` and `manage_agent_followups` with `action: "delete"` (their list/get/runs/create/update/pause/resume actions stay ungated). Annotations are untrusted hints, believed only in the safe direction (more approval, never less fencing). Destructive tools also run `sequential` so two cannot race the checkpoint. The owner is asked about the exact canonical arguments (`toolCallIdentity`), and the checkpoint id is derived from that identity (`ckpt-<sha256>`). |
| **Only an interactive turn can ask** | `claim.lane === interactive` and not a scheduled run (`run_source` `cloudflare_cron`/`manual`). Any other turn cannot park: the call is refused with a tool error the model reads, and nothing is sent. |
| **Checkpoint before event** | The object stores `approval_checkpoints_v1[run_id] = { checkpoint_id, tool, call_name, args, call_id, seq, created_at }` before the `approval.requested` event leaves, with `seq` = the next event seq (`approvalEventContent`: `{checkpoint_id, tool_name, tool_args}`). TTL 2 h, 16 entries, 16 KiB args cap. |
| **Park = release, not complete** | After the event batch is accepted the turn ends without a terminal report, `releaseWake` (never `completeWake`) leaves the wake event re-usable, and `step.end` is not emitted so `approval.requested` stays the highest seq. A run that cannot record or deliver the request refuses the call instead of parking. |
| **Resume proof** | On the next claim of a run that holds a checkpoint, the runtime seeds the event stream at `checkpoint.seq - 1` and re-emits `approval.requested` at the same seq. The backend drops `seq <= lastSeq` as a duplicate and answers `{accepted: 0}`: a fresh accept (`accepted > 0`, or no count) means the run was not parked yet and parks again; `accepted: 0` means the question was already recorded and approved, so the turn resumes. |
| **Resume execution** | The approved call runs once with the checkpoint's exact `args` through the same journaled dispatch (the journal still fences it), its `tool.result` is emitted under the original `call_id`, and the loop continues with `runAgentLoopContinue` from `[system, ...history, user, assistant(toolCall), toolResult]` — the model is not asked to choose the call again. The checkpoint is cleared once the turn ends; a crash mid-resume replays from the journal without executing the effect twice. |
| **Limits** | The resumed invocation gets its own 4-minute turn / `MAX_STEPS` budget; `seq` continues above the checkpoint so the backend accepts the new events. |

Tests: `tests/approval-state.test.ts` (state machine, checkpoint id, event
content), `tests/approval-checkpoint.test.ts` (park, approved resume once,
retried park, non-interactive refusal, non-destructive control, internal
delete approval and refusal), and
`packages/agent-selfhost/tests/object.test.ts` (checkpoint parked, read and
cleared through the object RPC on the Node host).

---

## 8. Long-running work: per-step memoisation (implemented) + Workflows (remaining)

What exists today: the run journal fences each tool effect (intent before effect,
cached outcome on a re-dispatch), the steer inbox, the approval checkpoint, a
4-minute turn cap / `MAX_STEPS`, and per-step model response memoisation. A
crashed or re-dispatched run resumes both its *tool* work and its completed
assistant steps instead of re-spending them. Workflows (below) is still not
implemented.

### Per-step model memoisation (implemented)

- **Storage.** One durable key per run beside the journal header,
  `run_model_cache_v1:run:<run_id>`, holding
  `{ run_id, created_at, steps: [{ digest, message: AssistantMessage }] }` —
  never the raw prompt. Object core methods `getRunModelCache`,
  `recordRunModelStep`, `clearRunModelCache` (TTL 2 h = `RUN_JOURNAL_TTL_MS`);
  `deleteRunJournal` and the journal's expired-run sweep clear the cache key
  with the journal (`RunJournalStorage` takes the extra per-run key). `agent.ts`
  delegates the three methods, so the self-hosted Node object exposes them
  through the same prototype.
- **Bounds.** At most 16 steps per run, 32 KiB of JSON per cached message (a
  larger reply is skipped, never truncated), and 96 KiB total state so the value
  stays under the Durable Object's 128 KiB cap. A duplicate digest is skipped; a
  full cache refuses new steps rather than evicting one a replay needs.
- **Digest.** SHA-256 hex (`crypto.subtle.digest`) over canonical JSON (object
  keys sorted at every level) of the model id, provider protocol, the transcript
  the request is built from, and the offered tool declarations
  (name/description/parameters). Transcript normalisation: system prompt text,
  user text plus image `{mimeType, data}`, assistant text plus tool calls
  `{name, arguments}`, tool result `{toolName, content, isError}`. Timestamps,
  usage, duration, response ids, diagnostics, provider call ids, thinking
  blocks, tool-result `details` and system `sections`/tool-delta declarations are
  not hashed (they are bookkeeping, not part of the provider request, or are
  regenerated per attempt).
- **Clock normalisation.** `composeSystemPrompt` embeds `promptClock(Date.now())`
  down to the second. For hashing only, the `Now:` line inside the `# Current
  time` block is replaced by a fixed placeholder (`normalizePromptClockForDigest`),
  so a re-dispatch seconds or minutes later hashes the same when only the clock
  moved. The model still reads the real clock; a replayed answer was produced
  under an earlier clock, which is accepted here (the same run, same request
  semantics). The rest of the clock block (owner zone, UTC-storage rules) stays
  in the digest.
- **Engine seam.** `openTurnDurability` builds a `ModelCacheChannel` whose
  `load`/`record` RPCs are charged `bestEffort`; a refused charge or a failed
  call degrades to no cache, and a missing/partial object yields `modelCache =
  null` — the turn never fails because the cache is unavailable. `engine.ts`
  loads the steps once at turn start into an in-memory map plus live recordings;
  `stream-fn.ts` computes the digest after `getCurrentTools`/`toChatMessages`,
  looks it up, and on a hit replays the cached `AssistantMessage` through the
  same stream event protocol (`start`, per-block `text`/`thinking`/`toolcall`
  start/delta/end, `done`) with no provider call. Tool calls still go through
  `journalToolCall`, so a repeated call is answered from the journal. A live
  success (`stop`/`toolUse`) is recorded before the loop sees `done`.
- **Limits.** A replayed answer reflects the earlier clock and its original
  token counts (the cached `usage` is re-emitted). Steering or any prompt/message
  change alters the transcript digest and misses the cache — correct, but hits
  are limited to steps whose transcript was untouched. Sub-agent steps are not
  memoised (only the parent loop is handed the cache); a cache miss simply calls
  the provider. Tests: `tests/model-cache.test.ts` (digest/clock stability,
  sensitivity, state bounds/TTL, object core, end-to-end replay and changed
  prompt miss) and `packages/agent-selfhost/tests/object.test.ts` (RPC surface
  and persisted round-trip on Node).

### Workflows (the rest of the gap — still remaining)

None of this lifts the 4-minute turn cap or `MAX_STEPS`. Multi-step work longer
than one invocation belongs on Cloudflare Workflows (`step.do` per model/tool
step, `step.sleep` up to 365 days, `step.waitForEvent` for approvals, step-level
retries and state). The runtime's seams already point at it: the journal is the
effect fence, the model cache memoises completed steps, the approval checkpoint
is the park/resume state, and the object core is platform-free. Unsupported
today: Workflows deployment/binding, moving `runAgentLoop` onto `step`, waiting
days without keeping an invocation alive, and an alarm/scheduler path that
re-arms before returning (O2 in the gap research).

Next step: push long turns / waits onto Workflows behind a deployment flag.
