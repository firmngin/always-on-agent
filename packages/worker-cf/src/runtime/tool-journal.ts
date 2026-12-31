/**
 * Durable progress for one run: what this turn set out to do, what it finished,
 * and what it must never do twice.
 *
 * A Worker turn is paid work on the owner's own provider key and, through the
 * paid tools, on their own AI credit. If the invocation dies mid-turn (eviction,
 * a disconnected stream, a crash) the backend re-dispatches the same run, and a
 * fresh turn starts with the same claim — free to spend all of it again. Three
 * fences stop that here, and all three travel through the agent's Durable Object
 * because it is the only durable place this deployment has:
 *
 *   - **Intent before effects, and fail closed on ambiguity.** Each call's intent
 *     is recorded *before* it is sent, by the object, atomically with the decision
 *     that it may run at all (`RunJournalStorage.claim`). An entry with no outcome
 *     means the effect may or may not have landed: it is refused rather than
 *     resent, unless the tool names an idempotency key it can replay
 *     (`replay_safe` — the paid tools, whose `request_id` the backend settles
 *     once). "Probably fine" is not good enough for a monitor write or a credit
 *     spend.
 *   - **A fence that cannot be read is not a fence.** No object, an unreadable
 *     journal, a refused subrequest or a failed intent write all mean the same
 *     thing: an effect cannot be proven un-sent, so a write or a paid call is
 *     refused (`blockedEffectText`). A read-only call degrades instead — it has
 *     no effect worth fencing, and refusing it would break the answer for a
 *     bookkeeping failure.
 *   - **The owner's stop.** A cancelled run is marked durably, so the re-dispatched
 *     wake reports the cancel instead of running the model again.
 *
 * Two claims of the same call never both execute. The decision is taken inside
 * the object's transaction and returned as the answer (`execute` / `cached` /
 * `resend` / `blocked`), so two turns of the same run — a re-dispatch racing a
 * slow original — see one winner and one refusal instead of two effects. The paid
 * idempotency id is pinned the same way, per call (`pinRequestId`), so two calls
 * cannot borrow each other's id even when they run concurrently.
 *
 * Storage is split per run and per call, and nothing live is ever evicted: a run's
 * header and each call record are separate values (no single value can approach
 * the 128 KiB object value cap), expired runs are pruned by TTL, and a full run
 * refuses a new intent rather than dropping a fence whose effect may be in flight.
 *
 * Nothing secret enters the journal: no provider key, no MCP token, no
 * Authorization header. The arguments themselves are never stored — only a
 * SHA-256 of their canonical form, which is what a replay keys on.
 */

export type ToolCallStatus = 'intent' | 'done' | 'failed'

/**
 * What a call may do to the world, which is what decides its failure mode.
 *
 *   read  - a query. Re-running it is harmless, so it degrades when the journal
 *           is unreachable instead of failing the turn.
 *   write - an effect with no idempotency key (a monitor write, an MCP tool, a
 *           sub-agent). Ambiguous means blocked, always.
 *   paid  - an effect on the owner's AI credit that carries a `request_id` the
 *           backend settles once. Replay-safe, but never sent without a pinned id.
 */
export type EffectClass = 'read' | 'write' | 'paid'

export interface JournalCallRecord {
  /** `tool` + the SHA-256 of its canonical arguments: the replay key. */
  key: string
  /** The model's own id for the call, kept as the durable record of what ran. */
  call_id: string
  tool: string
  status: ToolCallStatus
  /** The turn attempt that wrote this record. Only a *previous* attempt can be replayed. */
  attempt_id: string
  /**
   * The idempotency key this call sent to a paid endpoint. With it, a resend is
   * settled by the backend instead of charged twice.
   */
  request_id?: string
  /** The completed result (bounded); the model-facing text of a finished call. */
  result?: string
  /** True when `result` is the stored head of a larger answer. */
  result_truncated?: boolean
  is_error?: boolean
  at: number
}

/**
 * One run's header. The call records live beside it, one value each, so no single
 * value can grow past the object's cap and a fence cannot be lost to a bound on
 * the run as a whole.
 */
export interface RunJournal {
  run_id: string
  conversation_id: string
  /** Assistant turns this run completed: durable structured progress. */
  turns: number
  /** Set once the owner stopped the run; a later wake must not re-execute it. */
  cancelled_at?: number
  started_at: number
  updated_at: number
  /** Call-record keys this run owns, oldest first, so a run can be deleted whole. */
  calls: string[]
}

/** What the object answered about one call: run it, answer it, resend it, refuse it. */
export type IntentDecision =
  | { action: 'execute' }
  | { action: 'cached', text: string, is_error: boolean, truncated?: true }
  | { action: 'resend', request_id: string }
  | { action: 'blocked', reason: IntentBlockedReason }

export type IntentBlockedReason = 'ambiguous' | 'unavailable' | 'full' | 'unsupported' | 'oversized'

/** One call as it is claimed. The attempt id is what keeps turns from sharing a fence. */
export interface ToolEffectClaim {
  key: string
  call_id: string
  tool: string
  attempt_id: string
  /** The tool tolerates a resend under the id it recorded (paid tools, `replay: "safe"`). */
  replay_safe: boolean
  effect: EffectClass
}

/** A claim addressed to one run: what the storage needs to find the run it belongs to. */
export interface JournalClaim extends ToolEffectClaim {
  run_id: string
  conversation_id?: string
}

/**
 * Longer than any turn plus the backend's re-dispatch backoff, short enough that
 * a journal never outlives the run it describes.
 */
export const RUN_JOURNAL_TTL_MS = 2 * 60 * 60_000
/**
 * Call records kept per run before new intents are refused. Each record is its own
 * value, so this is a storage bound, not a value-size bound: at the limit a new
 * effect is refused (`full`) instead of evicting a record — dropping one could make
 * a replayed call execute a second time, which is the one thing this journal exists
 * to prevent.
 */
export const MAX_JOURNAL_CALLS = 64
/**
 * Reads are recorded only while the run holds fewer than this many call records;
 * beyond it they execute unrecorded so they cannot take the slots writes need.
 */
export const MAX_JOURNAL_READ_SLOTS = MAX_JOURNAL_CALLS / 2
/** Result head kept per call. A Durable Object value is capped at 128 KiB. */
export const JOURNAL_RESULT_BYTES = 4 * 1024
/**
 * The largest argument tree a call may carry and still be identified. A key is
 * computed on every dispatch and the arguments are hashed, never stored, so this
 * bounds the work one call can ask for without bounding what a tool may be given:
 * a larger call is refused instead of identified by a truncated shape.
 *
 * One whole paid request has to fit: services/data_agent_tool_service.go sums
 * 24,000 possible UTF-8 bytes of `state` with the payload's JSON into a 60,000-byte
 * cap, and the controller reads the body under 64 KiB, while the canonical form
 * escapes rather than stores — so the same call is larger here than on the wire.
 * Refusing at the wire bound would make a valid paid call unidentifiable — it could
 * never be journaled, so it could never run.
 */
export const MAX_JOURNAL_ARGUMENT_BYTES = 64 * 1024
/**
 * Deepest argument nesting a call may have. Deeper is refused rather than folded:
 * two different deep calls must never share a key.
 */
export const MAX_JOURNAL_ARGUMENT_DEPTH = 64

/** The sweep index: run id -> `updated_at`, so expired runs can be dropped whole. */
export const RUN_JOURNAL_INDEX_KEY = 'run_journal_v2:index'
export const RUN_JOURNAL_HEADER_PREFIX = 'run_journal_v2:run:'
export const RUN_JOURNAL_CALL_PREFIX = 'run_journal_v2:call:'

export function runJournalHeaderKey(runId: string): string {
  return `${RUN_JOURNAL_HEADER_PREFIX}${runId}`
}

export function runJournalCallKey(runId: string, key: string): string {
  return `${RUN_JOURNAL_CALL_PREFIX}${runId}:${key}`
}

export function emptyRunJournal(runId: string, conversationId: string, now: number): RunJournal {
  return { run_id: runId, conversation_id: conversationId, turns: 0, started_at: now, updated_at: now, calls: [] }
}

/** The header as it may still live on: an expired run is gone, fences and all. */
export function liveRunJournal(header: RunJournal | null | undefined, now: number): RunJournal | null {
  if (!header || !header.run_id) return null
  if (now - Number(header.updated_at || 0) > RUN_JOURNAL_TTL_MS) return null
  return { ...header, calls: Array.isArray(header.calls) ? [...header.calls] : [] }
}

/** A call record as it may still be used, or null when it has expired with its run. */
export function liveJournalCall(record: JournalCallRecord | null | undefined, now: number): JournalCallRecord | null {
  if (!record || !record.key) return null
  if (now - Number(record.at || 0) > RUN_JOURNAL_TTL_MS) return null
  return record
}

/**
 * The replay key of one call: the tool plus SHA-256 of its canonical arguments.
 *
 * Canonicalization sorts keys and keeps the whole tree — bounded, never folded — so
 * the same call retried after a crash with reordered JSON keys still finds its own
 * entry, and two different calls can never share one. Arguments are bounded to
 * `MAX_JOURNAL_ARGUMENT_BYTES`; anything larger, or anything JSON cannot carry (a
 * non-finite number, a non-JSON value, nesting past
 * `MAX_JOURNAL_ARGUMENT_DEPTH`), has no key at all: a dispatch refuses an effect
 * carrying it rather than hashing a shape that no longer identifies the call.
 *
 * The model's own call id is deliberately *not* part of it: a re-dispatched turn
 * regenerates its call ids, so keying on them would make every replay look new.
 *
 * The digest is the platform's (`crypto.subtle.digest`), not a hand-rolled SHA-256:
 * the key is a security fence, and a hashing bug in it would silently let two
 * different calls share one.
 */
export async function toolCallIdentity(tool: string, args: unknown): Promise<ToolCallIdentity> {
  const name = String(tool || '').trim().toLowerCase()
  // "No arguments" has one identity: a call the model sent with `null`, with no
  // arguments field at all, or with `{}` is the same call, so a re-dispatched
  // no-argument write must meet its own fence instead of minting a second key.
  const canonical = canonicalArguments(args ?? {})
  if (!canonical.ok) return { ok: false, reason: canonical.reason }
  return { ok: true, key: `${name}:${await sha256Hex(canonical.canonical)}` }
}

/** The key of a call whose arguments can be identified; throws when they cannot. */
export async function toolCallKey(tool: string, args: unknown): Promise<string> {
  const identity = await toolCallIdentity(tool, args)
  if (!identity.ok) {
    throw new Error(`These arguments cannot identify a tool call (${identity.reason}), so it has no replay key`)
  }
  return identity.key
}

/** What one call's arguments are, as far as a replay fence can tell. */
export type ToolCallIdentity =
  | { ok: true, key: string }
  | { ok: false, reason: 'unsupported' | 'oversized' }

/**
 * The decision for one call, from the record this run already holds.
 *
 * A record written by the *same* attempt is this attempt's own work, so it is not a
 * replay: the model asked again inside one live turn. What tells a second request
 * from a duplicate delivery is the model's own call id — the same id twice is one
 * call, a new id is a new request. A record from an earlier attempt is what a
 * re-dispatch continues from, and there the call id means nothing (a re-dispatched
 * turn regenerates its ids).
 */
export function decideToolEffect(input: {
  entry: JournalCallRecord | null | undefined
  call: ToolEffectClaim
  now: number
}): { record: JournalCallRecord | null, decision: IntentDecision } {
  const entry = input.entry || null
  const call = input.call
  if (!entry) {
    return { record: intentRecord(call, null, input.now), decision: { action: 'execute' } }
  }
  if (entry.attempt_id === call.attempt_id) {
    // This attempt already owns the record. An intent it never finished is a call
    // that was in flight (or ended without an outcome write): only a read may run
    // again, because re-running it cannot land a second effect.
    if (entry.status === 'intent') {
      if (call.effect === 'read') return { record: intentRecord(call, entry, input.now), decision: { action: 'execute' } }
      return { record: null, decision: { action: 'blocked', reason: 'ambiguous' } }
    }
    // Completed inside this attempt. The same call id twice is one call delivered
    // twice — a duplicate dispatch, not a second request — so it answers from the
    // record instead of running the effect again. A call with its own id is the
    // model asking again, and that one runs. The pinned id is carried over either
    // way, so a paid call re-sent this way is still settled once.
    if (sameCallId(entry, call)) {
      if (call.effect === 'read' && entry.result_truncated === true) {
        return { record: intentRecord(call, entry, input.now), decision: { action: 'execute' } }
      }
      return { record: null, decision: cachedDecision(entry) }
    }
    // A call with an id of its own in this attempt is a second request the model
    // really made, so it runs.
    return { record: intentRecord(call, entry, input.now), decision: { action: 'execute' } }
  }
  if (entry.status === 'done' || entry.status === 'failed') {
    // A read whose stored result was cut to a head cannot be answered from that
    // head: it runs again. Writes and paid calls never re-run.
    if (call.effect === 'read' && entry.result_truncated === true) {
      return { record: intentRecord(call, entry, input.now), decision: { action: 'execute' } }
    }
    return { record: null, decision: cachedDecision(entry) }
  }
  // A previous attempt wrote the intent and never reported: the effect may already
  // have landed. Only a declared-safe effect with a recorded id may be resent.
  if (call.replay_safe && entry.request_id) {
    return { record: null, decision: { action: 'resend', request_id: entry.request_id } }
  }
  if (call.effect === 'read') {
    return { record: intentRecord(call, entry, input.now), decision: { action: 'execute' } }
  }
  return { record: null, decision: { action: 'blocked', reason: 'ambiguous' } }
}

/** One call delivered twice, rather than a second request that happens to be identical. */
function sameCallId(entry: JournalCallRecord, call: ToolEffectClaim): boolean {
  const previous = String(entry.call_id || '').trim()
  return previous !== '' && previous === String(call.call_id || '').trim()
}

/** The record a claim writes: the intent, with any earlier idempotency id carried over. */function intentRecord(call: ToolEffectClaim, existing: JournalCallRecord | null, now: number): JournalCallRecord {
  return {
    key: call.key,
    call_id: call.call_id || existing?.call_id || '',
    tool: call.tool,
    status: 'intent',
    attempt_id: call.attempt_id,
    request_id: existing?.request_id,
    at: now,
  }
}

/** The record an outcome writes, keeping the identity the intent established. */
export function journalCallOutcome(
  existing: JournalCallRecord | null,
  input: { key: string, call_id?: string, tool: string, attempt_id?: string, text: string, is_error: boolean },
  now: number,
): JournalCallRecord {
  const stored = truncateResult(String(input.text ?? ''))
  return {
    key: input.key,
    call_id: input.call_id || existing?.call_id || '',
    tool: input.tool,
    status: input.is_error ? 'failed' : 'done',
    attempt_id: existing?.attempt_id || input.attempt_id || '',
    request_id: existing?.request_id,
    result: stored.text,
    result_truncated: stored.truncated,
    is_error: input.is_error,
    at: now,
  }
}

export const TRUNCATED_REPLAY_NOTE =
  '…[truncated: this call already completed in an earlier attempt of this run; only the head of its result was kept]'

function cachedDecision(entry: JournalCallRecord): IntentDecision {
  return {
    action: 'cached',
    text: replayText(entry),
    is_error: isFailure(entry),
    ...(entry.result_truncated === true ? { truncated: true as const } : {}),
  }
}

function replayText(entry: JournalCallRecord): string {
  const text = entry.result || ''
  return entry.result_truncated ? `${text}\n${TRUNCATED_REPLAY_NOTE}` : text
}

function isFailure(entry: JournalCallRecord): boolean {
  return entry.status === 'failed' || entry.is_error === true
}

/**
 * The text the model reads when a call was not sent. It is an instruction, not an
 * apology: the one thing it must not do is repeat the call.
 */
export function blockedEffectText(tool: string, reason: IntentBlockedReason = 'ambiguous'): string {
  if (reason === 'unavailable') {
    return `${tool} was not sent: this run could not reach its durable journal, so the call could not be recorded before it took effect. ` +
      'Nothing was sent. Tell the owner that the run\'s journal is unavailable, so no effect could be started safely, and do not retry it.'
  }
  if (reason === 'full') {
    return `${tool} was not sent: this run's journal holds as many calls as it can record safely, and none of them may be dropped. ` +
      'Tell the owner which call it was and that it was not sent, instead of repeating it.'
  }
  if (reason === 'unsupported') {
    return `${tool} was not sent: its arguments carry a value this run cannot record (a non-JSON value, a non-finite number, or nesting deeper than ${MAX_JOURNAL_ARGUMENT_DEPTH} levels), ` +
      'so a repeat after a crash could not be recognised. Nothing was sent. Send it again with plain JSON arguments, and do not repeat it as it is.'
  }
  if (reason === 'oversized') {
    return `${tool} was not sent: its arguments are larger than the ${Math.round(MAX_JOURNAL_ARGUMENT_BYTES / 1024)} KiB this run records for one call, so it could not be identified and a repeat could not be recognised. ` +
      'Nothing was sent. Split it into smaller calls, and do not repeat it as it is.'
  }
  return `${tool} was sent before this run stopped and never reported whether it landed, so it may already have taken effect. ` +
    'It is not sent again. Tell the owner which call it was and that its result is unknown, and do not repeat it.'
}

// ---------------------------------------------------------------------------
// Storage: one header per run, one value per call, every decision in a transaction
// ---------------------------------------------------------------------------

/**
 * The four storage operations a decision needs. `durable/agent.ts` passes the
 * Durable Object transaction, so the read-decide-write below is atomic; the tests
 * pass an in-memory map.
 */
export interface JournalTxn {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
}

/**
 * The journal as the object stores it. Every mutating method is written for one
 * transaction: it reads what it needs, decides, writes, and answers the decision it
 * actually took — never a decision computed somewhere else and applied blindly.
 */
export class RunJournalStorage {
  constructor(
    private readonly txn: JournalTxn,
    /**
     * Extra per-run keys that live beside the journal (the model cache): the same
     * sweep and `forget` delete them, so an expired run leaves nothing behind.
     */
    private readonly runKeys: (runId: string) => string[] = () => [],
  ) {}

  /** The run's header, or null when this run has never written one (or expired). */
  async read(runId: string, now: number): Promise<RunJournal | null> {
    return liveRunJournal(await this.txn.get<RunJournal>(runJournalHeaderKey(runId)), now)
  }

  /**
   * Claims one call: records its intent and answers what the caller may do. The
   * read, the decision and the write are one transaction, so two turns claiming the
   * same call cannot both be told to execute.
   */
  async claim(input: JournalClaim, now: number): Promise<IntentDecision> {
    const header = await this.headerFor(input.run_id, input.conversation_id || '', now)
    const recordKey = runJournalCallKey(input.run_id, input.key)
    const entry = liveJournalCall(await this.txn.get<JournalCallRecord>(recordKey), now)

    if (!entry && !header.calls.includes(input.key) && header.calls.length >= MAX_JOURNAL_CALLS) {
      // Nothing is evicted to make room: a dropped record would let the call it
      // describes run a second time after a re-dispatch. A read still runs (it has
      // no effect to fence); an effect is refused and reported.
      return input.effect === 'read' ? { action: 'execute' } : { action: 'blocked', reason: 'full' }
    }
    if (
      !entry && !header.calls.includes(input.key) && input.effect === 'read'
      && header.calls.length >= MAX_JOURNAL_READ_SLOTS
    ) {
      // Reads beyond half the slots run unrecorded: they cannot land an effect, and
      // the rest of the slots stay for the writes this run still has to fence.
      return { action: 'execute' }
    }

    const { record, decision } = decideToolEffect({ entry, call: input, now })
    if (!record) return decision
    await this.txn.put(recordKey, record)
    if (!header.calls.includes(input.key)) header.calls = [...header.calls, input.key]
    header.updated_at = now
    await this.txn.put(runJournalHeaderKey(input.run_id), header)
    return decision
  }

  /**
   * Pins the paid idempotency id of one call, or answers the id already pinned for
   * it. Called before the request leaves, so a crash after this point can resend the
   * same id instead of charging a second time — and two concurrent calls can never
   * borrow each other's id, because this is per call.
   */
  async pinRequestId(
    input: { run_id: string, conversation_id?: string, key: string, attempt_id: string, request_id: string },
    now: number,
  ): Promise<{ request_id: string }> {
    const header = await this.headerFor(input.run_id, input.conversation_id || '', now)
    const recordKey = runJournalCallKey(input.run_id, input.key)
    const entry = liveJournalCall(await this.txn.get<JournalCallRecord>(recordKey), now)
    // An id this run already recorded is the id the backend settles: the same call
    // re-sent is refunded, never re-charged.
    if (entry?.request_id) return { request_id: entry.request_id }

    const record = entry
      ? { ...entry, request_id: input.request_id, at: now }
      : {
          key: input.key,
          call_id: '',
          tool: '',
          status: 'intent' as const,
          attempt_id: input.attempt_id,
          request_id: input.request_id,
          at: now,
        }
    await this.txn.put(recordKey, record)
    if (!header.calls.includes(input.key)) header.calls = [...header.calls, input.key]
    header.updated_at = now
    await this.txn.put(runJournalHeaderKey(input.run_id), header)
    return { request_id: record.request_id || '' }
  }

  /** How a call ended, with the head of its result. */
  async outcome(
    input: {
      run_id: string
      conversation_id?: string
      key: string
      call_id?: string
      tool: string
      attempt_id?: string
      text: string
      is_error: boolean
      effect?: EffectClass
    },
    now: number,
  ): Promise<void> {
    const recordKey = runJournalCallKey(input.run_id, input.key)
    const entry = liveJournalCall(await this.txn.get<JournalCallRecord>(recordKey), now)
    const storedHeader = liveRunJournal(await this.txn.get<RunJournal>(runJournalHeaderKey(input.run_id)), now)
    if (!entry && input.effect === 'read' && (storedHeader?.calls.length || 0) >= MAX_JOURNAL_READ_SLOTS) {
      // The claim recorded nothing for this read (no slot was available): its
      // outcome neither creates a record nor consumes one.
      return
    }
    const header = await this.headerFor(input.run_id, input.conversation_id || '', now)
    await this.txn.put(recordKey, journalCallOutcome(entry, input, now))
    if (!header.calls.includes(input.key)) header.calls = [...header.calls, input.key]
    header.updated_at = now
    await this.txn.put(runJournalHeaderKey(input.run_id), header)
  }

  /** Assistant turns completed, monotonic: progress is a fact, never a regression. */
  async progress(input: { run_id: string, conversation_id?: string, turns: number }, now: number): Promise<void> {
    const header = await this.headerFor(input.run_id, input.conversation_id || '', now)
    header.turns = Math.max(header.turns, Math.max(0, Math.floor(Number(input.turns) || 0)))
    header.updated_at = now
    await this.txn.put(runJournalHeaderKey(input.run_id), header)
  }

  /** The owner stopped this run: the durable half of "never re-execute a cancel". */
  async cancel(input: { run_id: string, conversation_id?: string }, now: number): Promise<void> {
    const header = await this.headerFor(input.run_id, input.conversation_id || '', now)
    header.cancelled_at = header.cancelled_at || now
    header.updated_at = now
    await this.txn.put(runJournalHeaderKey(input.run_id), header)
  }

  /** One run's journal and every record it owns. */
  async forget(runId: string): Promise<void> {
    await this.deleteRun(runId)
    await this.forgetInIndex(runId)
  }

  /**
   * The run's header, created on first write. A new run is also the moment to drop
   * runs that outlived their TTL: their fences can no longer describe live work, and
   * keeping them is what used to make a fixed bound look like eviction.
   */
  private async headerFor(runId: string, conversationId: string, now: number): Promise<RunJournal> {
    const stored = await this.txn.get<RunJournal>(runJournalHeaderKey(runId))
    const existing = liveRunJournal(stored, now)
    if (existing) {
      if (conversationId && !existing.conversation_id) {
        existing.conversation_id = conversationId
        await this.txn.put(runJournalHeaderKey(runId), existing)
      }
      return existing
    }
    // An expired header still owns its records, and a new run is also the moment to
    // drop runs that outlived their TTL: their fences can no longer describe live
    // work, and keeping them is what used to make a fixed bound look like eviction.
    if (stored) await this.deleteRun(runId)
    await this.pruneExpiredRuns(now)
    const created = emptyRunJournal(runId, conversationId, now)
    await this.touchIndex(runId, now)
    return created
  }

  private async pruneExpiredRuns(now: number): Promise<void> {
    const index = (await this.txn.get<Record<string, number>>(RUN_JOURNAL_INDEX_KEY)) || {}
    let changed = false
    for (const runId of Object.keys(index)) {
      const header = await this.txn.get<RunJournal>(runJournalHeaderKey(runId))
      // The header is the truth about the run's age: the index timestamp is only a
      // hint, and a live run's writes never touch it. Checking the header is what
      // guarantees a sweep cannot delete a run that is still running.
      if (header && now - Number(header.updated_at || 0) <= RUN_JOURNAL_TTL_MS) {
        if (index[runId] !== header.updated_at) {
          index[runId] = header.updated_at
          changed = true
        }
        continue
      }
      await this.deleteRun(runId, header)
      delete index[runId]
      changed = true
    }
    if (changed) await this.txn.put(RUN_JOURNAL_INDEX_KEY, index)
  }

  private async deleteRun(runId: string, known?: RunJournal | null): Promise<void> {
    const header = known === undefined
      ? await this.txn.get<RunJournal>(runJournalHeaderKey(runId))
      : known
    for (const key of header?.calls || []) await this.txn.delete(runJournalCallKey(runId, key))
    for (const key of this.runKeys(runId)) await this.txn.delete(key)
    await this.txn.delete(runJournalHeaderKey(runId))
  }

  private async touchIndex(runId: string, now: number): Promise<void> {
    const index = (await this.txn.get<Record<string, number>>(RUN_JOURNAL_INDEX_KEY)) || {}
    index[runId] = now
    await this.txn.put(RUN_JOURNAL_INDEX_KEY, index)
  }

  private async forgetInIndex(runId: string): Promise<void> {
    const index = (await this.txn.get<Record<string, number>>(RUN_JOURNAL_INDEX_KEY)) || {}
    if (!(runId in index)) return
    delete index[runId]
    await this.txn.put(RUN_JOURNAL_INDEX_KEY, index)
  }
}

// ---------------------------------------------------------------------------
// The turn's side of the journal
// ---------------------------------------------------------------------------

/** One tool call as the engine dispatches it. */
export interface JournaledCall {
  /** The model's id for this call. */
  call_id: string
  tool: string
  /**
   * The name the model was offered, when it differs from `tool`. `tool` is the
   * call's identity — the replay key and the price catalogue key on it, so it is the
   * internal wire id — and every sentence the model reads names the call the way the
   * model called it.
   */
  public_tool?: string
  args: unknown
  /**
   * Whether this effect tolerates being sent again with the same idempotency key
   * (`AgentTool.replay === "safe"`, or a paid tool that mints a `request_id`).
   */
  replay_safe: boolean
  /** What the call may do, which decides whether it degrades or fails closed. */
  effect: EffectClass
  /** The turn's abort signal: a stopped call's outcome is unknown, not failed. */
  signal?: AbortSignal
}

export type JournaledOutcome =
  | { kind: 'executed', text: string, is_error: boolean }
  | { kind: 'cached', text: string, is_error: boolean, truncated?: true }
  | { kind: 'blocked', text: string }

/** What the journal asks the object; every method may throw, and the journal decides what that means. */
export interface JournalSink {
  /** The run's header as stored, or null when there is none. */
  read(): Promise<RunJournal | null>
  /** Atomic intent + decision for one call. */
  claim(call: ToolEffectClaim): Promise<IntentDecision>
  /** Atomic idempotency pin for one paid call; answers the id to send. */
  pinRequestId(call: { key: string, attempt_id: string, request_id: string }): Promise<{ request_id: string }>
  outcome(call: {
    key: string
    call_id: string
    tool: string
    attempt_id: string
    text: string
    is_error: boolean
    effect?: EffectClass
  }): Promise<void>
  progress(turns: number): Promise<void>
  cancel(): Promise<void>
}

/** One in-flight call, so a paid request can find the call it belongs to. */
interface CallFrame {
  key: string
  attempt_id: string
  effect: EffectClass
  /** The idempotency id this call must send: the pinned one, once there is one. */
  pinned: string
}

/**
 * The durable half of one turn: loads the run's header, then stands between each
 * tool call and its effect.
 *
 * Every failure is a decision, not an exception: a sink that cannot be reached, a
 * refused subrequest or a failed write closes the fence for writes and paid calls
 * (`blocked`) and lets reads degrade (`execute`).
 */
export class ToolJournal {
  private readonly frames = new Map<string, CallFrame>()
  private turns = 0
  private cancelledAt = 0
  /** True once the object failed a read, a claim or a write: the fence is no longer trustworthy. */
  private degraded = false

  private constructor(
    readonly runId: string,
    /** Which attempt of this run this turn is. Only another attempt's records replay. */
    readonly attemptId: string,
    private readonly sink: JournalSink | null,
  ) {}

  /** Loads what an earlier attempt of this run left behind. Never throws. */
  static async open(runId: string, sink: JournalSink | null): Promise<ToolJournal> {
    const journal = new ToolJournal(runId, crypto.randomUUID(), sink)
    if (!sink) {
      journal.degraded = true
      return journal
    }
    try {
      const stored = await sink.read()
      journal.turns = Math.max(0, Math.floor(Number(stored?.turns) || 0))
      journal.cancelledAt = Math.max(0, Number(stored?.cancelled_at) || 0)
    } catch (error) {
      // The header carries the stop marker and the progress count; a failed read
      // loses those, and the next claim is what decides whether effects may run.
      journal.degraded = true
      journal.note('run_journal_unavailable', error)
    }
    return journal
  }

  /** True when the owner already stopped this run: it must not execute again. */
  get cancelled(): boolean {
    return this.cancelledAt > 0
  }

  /** Assistant turns a previous attempt of this run completed. */
  get completedTurns(): number {
    return this.turns
  }

  /** True once the fence could not be read: writes are refused for the rest of the turn. */
  get unreadable(): boolean {
    return this.degraded
  }

  /**
   * Asks the object whether this call may run, atomically with recording its
   * intent. A journal that cannot answer fails closed for anything that could land
   * an effect, and lets a read through so the turn can still answer.
   */
  async claim(call: ToolEffectClaim): Promise<IntentDecision> {
    const decision = await this.decide(call)
    if (decision.action === 'execute' || decision.action === 'resend') {
      // A resend carries the id the backend already settled; a first send mints its
      // own inside the tool and pins it through `pinRequestId`.
      this.frames.set(call.call_id, {
        key: call.key,
        attempt_id: call.attempt_id,
        effect: call.effect,
        pinned: decision.action === 'resend' ? decision.request_id : '',
      })
    }
    return decision
  }

  /** Records how the call ended and releases its frame. */
  async finish(input: { key: string, call_id: string, tool: string, text: string, is_error: boolean }): Promise<void> {
    const frame = this.frames.get(input.call_id)
    this.frames.delete(input.call_id)
    if (!this.sink || !frame) return
    try {
      await this.sink.outcome({ ...input, attempt_id: frame.attempt_id, effect: frame.effect })
    } catch (error) {
      // The intent stays the record, which is the safe direction: a later attempt
      // sees an ambiguous effect and refuses it instead of guessing.
      this.note('run_journal_outcome_unavailable', error)
    }
  }

  /** Releases a frame without recording an outcome: the call was stopped, so its result is unknown. */
  abandon(callId: string): void {
    this.frames.delete(callId)
  }

  /**
   * The paid request seam: every credit-spending tool mints its own `request_id`
   * inside the tool, so this is where a replay is made idempotent and where the id
   * is pinned before the request leaves.
   *
   * Fails closed. A paid request with no pinned id could be charged twice by a
   * re-dispatch, and a request with another call's id could be settled against the
   * wrong step, so neither is ever sent.
   */
  async preparePaidBody(body: Record<string, unknown>, callId: string | undefined): Promise<Record<string, unknown>> {
    const requestId = typeof body?.request_id === 'string' ? body.request_id : ''
    if (!requestId) return body
    const frame = callId ? this.frames.get(callId) : undefined
    if (!frame) {
      throw new Error('This paid call is not journaled, so it was not sent: its id could not be pinned to this run')
    }
    if (frame.pinned) {
      return frame.pinned === requestId ? body : { ...body, request_id: frame.pinned }
    }
    if (!this.sink) {
      throw new Error('This paid call has no durable journal, so it was not sent: its id could not be pinned to this run')
    }
    const pinned = await this.sink.pinRequestId({
      key: frame.key,
      attempt_id: frame.attempt_id,
      request_id: requestId,
    })
    const id = pinned?.request_id || ''
    if (!id) throw new Error('This paid call was not sent: its idempotency id could not be recorded for this run')
    frame.pinned = id
    return id === requestId ? body : { ...body, request_id: id }
  }

  /** Durable structured progress: assistant turns this attempt completed. */
  async recordProgress(turns: number): Promise<void> {
    const value = Math.max(this.turns, Math.max(0, Math.floor(Number(turns) || 0)))
    if (value === this.turns || !this.sink) {
      this.turns = value
      return
    }
    this.turns = value
    try {
      await this.sink.progress(value)
    } catch (error) {
      this.note('run_journal_progress_unavailable', error)
    }
  }

  /** The owner stopped the run: recorded so the re-dispatched wake cannot re-run it. */
  async markCancelled(): Promise<void> {
    if (this.cancelledAt || !this.sink) {
      this.cancelledAt = this.cancelledAt || Date.now()
      return
    }
    this.cancelledAt = Date.now()
    try {
      await this.sink.cancel()
    } catch (error) {
      this.note('run_journal_cancel_unavailable', error)
    }
  }

  private async decide(call: ToolEffectClaim): Promise<IntentDecision> {
    if (!this.sink) return degradeDecision(call)
    try {
      return await this.sink.claim(call)
    } catch (error) {
      this.degraded = true
      this.note('run_journal_claim_unavailable', error)
      return degradeDecision(call)
    }
  }

  private note(stage: string, error: unknown): void {
    console.warn({ event: 'run.stage', run_id: this.runId, stage, reason: errorText(error).slice(0, 120) })
  }
}

/** What a call may do when the journal cannot be read: a read degrades, an effect is refused. */
function degradeDecision(call: { effect: EffectClass }): IntentDecision {
  return call.effect === 'read' ? { action: 'execute' } : { action: 'blocked', reason: 'unavailable' }
}

/**
 * Dispatches one tool call through the journal. The single place the loop calls:
 * pi's AgentTool wrapper is the adapter over this, so the fence cannot be
 * forgotten in one tool path and kept in another.
 *
 * A blocked or cached call never touches `execute`, which is the point: neither
 * one reaches the effect.
 */
export async function journalToolCall(
  journal: ToolJournal | null,
  call: JournaledCall,
  execute: () => Promise<{ text: string, is_error?: boolean }>,
): Promise<JournaledOutcome> {
  // One key for the whole call: the claim, the outcome and the frame all address the
  // same record, even though a re-dispatched turn regenerates its call id. Arguments
  // that cannot be identified have no key, and an effect is never dispatched on a
  // guess: it is refused before anything is written or sent. A read still runs — it
  // has no effect to fence, and losing the answer would help nobody.
  const identity = await toolCallIdentity(call.tool, call.args)
  // Every refusal below is a sentence the model reads, so it names the call the way
  // the model called it, never the internal id its identity is built on.
  const label = call.public_tool || call.tool
  if (!identity.ok) {
    if (call.effect !== 'read') return { kind: 'blocked', text: blockedEffectText(label, identity.reason) }
    return executed(await execute())
  }
  // Computing the key is a suspension point of its own: a stop that arrived while it
  // was being computed is a stop, so no fence is written for a call never made.
  if (call.signal?.aborted) throw stoppedEffect(label)
  // No journal at all (a caller outside the Worker's turn) is the same failure as an
  // unreadable one: an effect nobody recorded may run twice, so it is refused.
  if (!journal) {
    if (call.effect !== 'read') return { kind: 'blocked', text: blockedEffectText(label, 'unavailable') }
    return executed(await execute())
  }
  const key = identity.key
  const decision = await journal.claim({
    key,
    call_id: call.call_id,
    tool: call.tool,
    attempt_id: journal.attemptId,
    replay_safe: call.replay_safe,
    effect: call.effect,
  })
  if (decision.action === 'cached') {
    return {
      kind: 'cached',
      text: decision.text,
      is_error: decision.is_error,
      ...(decision.truncated ? { truncated: true as const } : {}),
    }
  }
  if (decision.action === 'blocked') return { kind: 'blocked', text: blockedEffectText(label, decision.reason) }
  // The claim is another suspension point. The intent it recorded stays — an abort is
  // not an outcome — but the effect is not sent after the owner has stopped the run.
  if (call.signal?.aborted) {
    journal.abandon(call.call_id)
    throw stoppedEffect(label)
  }
  // The record stays the intent when the turn was stopped: an abort is not an
  // outcome, and recording one would let a re-dispatch repeat a call that may have
  // landed.
  const record = (text: string, isError: boolean): Promise<void> | void =>
    call.signal?.aborted
      ? journal.abandon(call.call_id)
      : journal.finish({ key, call_id: call.call_id, tool: call.tool, text, is_error: isError })
  try {
    const value = await execute()
    const text = value.text || ''
    const isError = value.is_error === true
    await record(text, isError)
    return { kind: 'executed', text, is_error: isError }
  } catch (error) {
    // The effect happened and failed: recorded as failed so a replay reports the
    // failure instead of trying it again.
    await record(errorText(error), true)
    throw error
  }
}

/** What the model reads when the run was stopped before the effect could be sent. */
function stoppedEffect(tool: string): Error {
  return new Error(
    `${tool} was not sent: the run was stopped before the call started. Nothing ran, so do not repeat it — the owner has ended this turn.`,
  )
}

function truncateResult(text: string): { text: string, truncated: boolean } {
  // Counted in bytes because the object's limit is bytes, cut on a character
  // boundary so a multi-byte result never stores a broken tail.
  if (new TextEncoder().encode(text).length <= JOURNAL_RESULT_BYTES) return { text, truncated: false }
  let kept = text.slice(0, JOURNAL_RESULT_BYTES)
  while (kept && new TextEncoder().encode(kept).length > JOURNAL_RESULT_BYTES) kept = kept.slice(0, -1)
  return { text: kept, truncated: true }
}

function executed(value: { text: string, is_error?: boolean }): JournaledOutcome {
  return { kind: 'executed', text: value.text || '', is_error: value.is_error === true }
}

/**
 * The canonical form of one call's arguments, or why there is none.
 *
 * Deliberately not `JSON.stringify`: key order is a property of the encoder, not of
 * the call, and a JSON round trip cannot tell `NaN` from `null`.
 */
function canonicalArguments(args: unknown): { ok: true, canonical: string } | { ok: false, reason: 'unsupported' | 'oversized' } {
  try {
    const canonical = canonicalJson(args, 0, new Set())
    if (new TextEncoder().encode(canonical).length > MAX_JOURNAL_ARGUMENT_BYTES) return { ok: false, reason: 'oversized' }
    return { ok: true, canonical }
  } catch (error) {
    if (error instanceof OversizedArgument) return { ok: false, reason: 'oversized' }
    if (error instanceof UnsupportedArgument) return { ok: false, reason: 'unsupported' }
    throw error
  }
}

/** A value no JSON round trip could carry, so no replay could ever match it. */
class UnsupportedArgument extends Error {}
/** An argument tree past the size a key is allowed to cost. */
class OversizedArgument extends Error {}

/**
 * The whole argument tree, sorted and type-preserving. It throws rather than trims:
 * a truncated canonical form would give two different calls one key, and a replayed
 * result from a call nobody made is worse than a refusal.
 */
function canonicalJson(value: unknown, depth: number, path: Set<object>): string {
  if (value === null || value === undefined) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'number') {
    // `JSON.stringify` turns NaN and Infinity into `null`, which would share a key
    // with an argument that really is null.
    if (!Number.isFinite(value as number)) throw new UnsupportedArgument()
    return String(value)
  }
  if (type === 'boolean') return value ? 'true' : 'false'
  if (type !== 'object') throw new UnsupportedArgument()
  if (depth >= MAX_JOURNAL_ARGUMENT_DEPTH) throw new UnsupportedArgument()
  const node = value as object
  if (path.has(node)) throw new UnsupportedArgument()
  const prototype = Object.getPrototypeOf(node)
  if (!Array.isArray(node) && prototype !== Object.prototype && prototype !== null) throw new UnsupportedArgument()
  path.add(node)
  const parts: string[] = []
  if (Array.isArray(node)) {
    for (const item of node) parts.push(canonicalJson(item, depth + 1, path))
  } else {
    const record = node as Record<string, unknown>
    for (const key of Object.keys(record).sort()) parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key], depth + 1, path)}`)
  }
  path.delete(node)
  const text = Array.isArray(node) ? `[${parts.join(',')}]` : `{${parts.join(',')}}`
  if (text.length > MAX_JOURNAL_ARGUMENT_BYTES) throw new OversizedArgument()
  return text
}

/**
 * SHA-256 of the UTF-8 bytes, lowercase hex, from the platform's own implementation.
 * The replay key is a security fence: a hand-written digest could drift from the
 * real one without any test noticing, and two different calls sharing a key is
 * exactly the failure this module exists to prevent.
 */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
