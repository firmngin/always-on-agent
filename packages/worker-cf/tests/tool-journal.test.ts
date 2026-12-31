import assert from 'node:assert/strict'
import test from 'node:test'
import {
  JOURNAL_RESULT_BYTES,
  MAX_JOURNAL_ARGUMENT_BYTES,
  MAX_JOURNAL_CALLS,
  MAX_JOURNAL_READ_SLOTS,
  RUN_JOURNAL_TTL_MS,
  RunJournalStorage,
  TRUNCATED_REPLAY_NOTE,
  ToolJournal,
  blockedEffectText,
  decideToolEffect,
  journalToolCall,
  liveJournalCall,
  runJournalCallKey,
  runJournalHeaderKey,
  toolCallIdentity,
  toolCallKey,
  type JournalCallRecord,
  type JournalSink,
  type JournalTxn,
} from '../src/runtime/tool-journal.ts'
// The journal's argument bound has to admit the state the paid tools may send, so
// the regression below reads the tool's own bound instead of a copy of it.
import { MAX_STATE_BYTES } from '../src/pi/agent-tools.ts'

const NOW = 1_795_000_000_000
const RUN = '11111111-2222-4333-8444-555555555555'
const OTHER_RUN = '22222222-2222-4333-8444-666666666666'
const CONVERSATION = '99999999-2222-4333-8444-555555555555'
const ATTEMPT = 'attempt-1'
const RETRY_ATTEMPT = 'attempt-2'

function hex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}

/**
 * The object's storage, in memory. `get` clones like the object does, so a test
 * cannot pass by mutating a value it read instead of writing it back.
 *
 * It deliberately has no conflict detection: the real Durable Object serialises
 * storage transactions and retries a conflicting one, so what these tests pin is
 * the *decision* two claims get, not the platform's arbitration.
 */
function memoryTxn(): JournalTxn & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>()
  return {
    store,
    async get<T>(key: string): Promise<T | undefined> {
      return store.has(key) ? structuredClone(store.get(key)) as T : undefined
    },
    async put(key: string, value: unknown): Promise<void> {
      store.set(key, structuredClone(value))
    },
    async delete(key: string): Promise<boolean> {
      return store.delete(key)
    },
  }
}

/** The journal's transport, built exactly like the Durable Object adapter is. */
function sinkOver(txn: JournalTxn, runId = RUN, now = () => NOW): JournalSink {
  return {
    async read() {
      return await new RunJournalStorage(txn).read(runId, now())
    },
    async claim(call) {
      return await new RunJournalStorage(txn).claim({ run_id: runId, conversation_id: CONVERSATION, ...call }, now())
    },
    async pinRequestId(call) {
      return await new RunJournalStorage(txn).pinRequestId({ run_id: runId, ...call }, now())
    },
    async outcome(call) {
      await new RunJournalStorage(txn).outcome({ run_id: runId, ...call }, now())
    },
    async progress(turns) {
      await new RunJournalStorage(txn).progress({ run_id: runId, turns }, now())
    },
    async cancel() {
      await new RunJournalStorage(txn).cancel({ run_id: runId }, now())
    },
  }
}

function claim(key: string, overrides: Partial<{
  call_id: string
  attempt_id: string
  replay_safe: boolean
  effect: 'read' | 'write' | 'paid'
  tool: string
}> = {}) {
  return {
    key,
    call_id: overrides.call_id || 'call_1',
    tool: overrides.tool || 'manage_agent_monitors',
    attempt_id: overrides.attempt_id || ATTEMPT,
    replay_safe: overrides.replay_safe === true,
    effect: overrides.effect || ('write' as const),
  }
}

function record(overrides: Partial<JournalCallRecord> = {}): JournalCallRecord {
  return {
    key: 'k',
    call_id: 'call_1',
    tool: 'list_devices',
    status: 'intent',
    attempt_id: ATTEMPT,
    at: NOW,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Replay key
// ---------------------------------------------------------------------------

test('the replay key ignores argument key order, so a retried call finds itself', async () => {
  // The same call re-serialized after a crash must not look like a new effect:
  // that is the difference between answering from the journal and paying twice.
  assert.equal(
    await toolCallKey('list_devices', { limit: 5, site: 'gudang' }),
    await toolCallKey('list_devices', { site: 'gudang', limit: 5 }),
  )
  assert.equal(await toolCallKey('List_Devices ', { limit: 5 }), await toolCallKey('list_devices', { limit: 5 }))
  assert.notEqual(await toolCallKey('list_devices', { limit: 5 }), await toolCallKey('list_devices', { limit: 6 }))
  assert.notEqual(await toolCallKey('list_devices', {}), await toolCallKey('clairic_extract', {}))
  // Types are part of the identity: "5" and 5 are different arguments.
  assert.notEqual(await toolCallKey('t', { limit: '5' }), await toolCallKey('t', { limit: 5 }))
  assert.notEqual(await toolCallKey('t', { a: { b: [1, 2] } }), await toolCallKey('t', { a: { b: [2, 1] } }))
})

test('the replay key is the canonical SHA-256 of the whole argument tree', async () => {
  // Cross-checked against the platform hash: the key must be one stable digest of
  // the canonical arguments, not a short form two calls can land on together.
  const canonical = '{"a":1,"b":["x",true,null]}'
  const expected = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))))
  assert.equal(await toolCallKey('t', { b: ['x', true, null], a: 1 }), `t:${expected}`)
})

test('arguments nested deeper than six levels are still told apart', async () => {
  // A control argument sits several levels down (graph edges, rule conditions).
  // Folding everything past six levels into one placeholder gave every such call
  // the same key, so a different threshold replayed the previous result instead of
  // running.
  const rule = (threshold: number) => ({
    rule: { when: { all: [{ compare: { left: { entity: { device: 'e1' } }, right: { value: threshold } } }] } },
  })
  assert.notEqual(await toolCallKey('manage_agent_monitors', rule(1)), await toolCallKey('manage_agent_monitors', rule(2)))
  // Deep is not the same as unstable: key order still does not matter.
  assert.equal(
    await toolCallKey('t', { a: { b: { c: { d: { e: { f: { g: { h: { x: 1, y: 2 } } } } } } } } }),
    await toolCallKey('t', { a: { b: { c: { d: { e: { f: { g: { h: { y: 2, x: 1 } } } } } } } } }),
  )
})

test('arguments that cannot be identified have no replay key at all', async () => {
  // Hashing something the journal cannot re-create would let two different calls
  // share one fence, so these are refused before dispatch instead of folded away.
  const circular: Record<string, unknown> = { a: 1 }
  circular.self = circular
  let deep: Record<string, unknown> = { threshold: 1 }
  for (let index = 0; index < 70; index++) deep = { nested: deep }

  const cases: Array<[string, unknown, 'unsupported' | 'oversized']> = [
    ['a non-finite number', { threshold: Number.NaN }, 'unsupported'],
    ['a function', { handler: () => 1 }, 'unsupported'],
    ['a bigint', { id: 10n }, 'unsupported'],
    ['a circular reference', circular, 'unsupported'],
    ['nesting past the bound', deep, 'unsupported'],
    ['a document too large to key', { text: 'x'.repeat(MAX_JOURNAL_ARGUMENT_BYTES + 1) }, 'oversized'],
  ]
  for (const [label, args, reason] of cases) {
    assert.deepEqual(await toolCallIdentity('manage_agent_monitors', args), { ok: false, reason }, label)
    await assert.rejects(toolCallKey('manage_agent_monitors', args), /replay key/, label)
  }
})

test('the largest argument tree is one the backend would accept, and only its digest is kept', async () => {
  // services/data_agent_tool_service.go sums 24,000 possible UTF-8 bytes of state and
  // the payload's JSON into a 60,000-byte cap. A 16 KiB argument bound refused that
  // as oversized, so a valid paid call could not be journaled at all: it degraded
  // to "not identifiable" and never ran. The bound now covers one whole request,
  // with room for the canonical form's escaping (worst case two bytes per character).
  assert.ok(MAX_JOURNAL_ARGUMENT_BYTES >= 64 * 1024, 'the bound must cover one whole backend request')

  const state = 'x'.repeat(20_000)
  const questions = { leak: { type: 'choice' } }
  const identity = await toolCallIdentity('jev_decide', { state, questions })
  assert.equal(identity.ok, true)
  assert.ok(identity.ok && !identity.key.includes(state.slice(0, 32)), 'the arguments are hashed, never stored')
  // Stable across a re-dispatch: the same large call finds the same fence.
  assert.equal(await toolCallKey('jev_decide', { state, questions }), identity.ok ? identity.key : '')

  // The state at the tool's own bound is still one identifiable call.
  const atBound = { state: 'y'.repeat(MAX_STATE_BYTES), fields: { maintenance: { type: 'text' } } }
  assert.equal((await toolCallIdentity('clairic_extract', atBound)).ok, true)
})

// ---------------------------------------------------------------------------
// The decision itself (pure)
// ---------------------------------------------------------------------------

test('a call this run never made executes, and its intent is the record it writes', () => {
  const { record: written, decision } = decideToolEffect({ entry: null, call: claim('k'), now: NOW })
  assert.deepEqual(decision, { action: 'execute' })
  assert.equal(written?.status, 'intent')
  assert.equal(written?.attempt_id, ATTEMPT)
  assert.equal(written?.request_id, undefined)
})

test('a completed call from an earlier attempt answers from the journal', () => {
  const done = record({ attempt_id: RETRY_ATTEMPT, status: 'done', result: 'four devices' })
  const { decision, record: written } = decideToolEffect({ entry: done, call: claim('k'), now: NOW + 1_000 })
  assert.deepEqual(decision, { action: 'cached', text: 'four devices', is_error: false })
  // A replay writes nothing: the fence it read is the fence it keeps.
  assert.equal(written, null)

  const failed = record({ attempt_id: RETRY_ATTEMPT, status: 'failed', result: 'HTTP 422' })
  assert.deepEqual(decideToolEffect({ entry: failed, call: claim('k'), now: NOW }).decision, {
    action: 'cached', text: 'HTTP 422', is_error: true,
  })
})

test('an earlier attempt\'s intent fails closed unless the effect can be replayed by id', () => {
  const ambiguous = record({ attempt_id: RETRY_ATTEMPT })
  // A monitor write carries no idempotency key: sending it again could create a
  // second task, so the model is told the outcome is unknown instead.
  assert.deepEqual(decideToolEffect({ entry: ambiguous, call: claim('k'), now: NOW }).decision, {
    action: 'blocked', reason: 'ambiguous',
  })
  // Declared safe without an id to replay is still not safe.
  assert.deepEqual(decideToolEffect({ entry: ambiguous, call: claim('k', { replay_safe: true }), now: NOW }).decision, {
    action: 'blocked', reason: 'ambiguous',
  })

  const paid = record({ attempt_id: RETRY_ATTEMPT, request_id: 'req-9' })
  assert.deepEqual(decideToolEffect({ entry: paid, call: claim('k', { replay_safe: true, effect: 'paid' }), now: NOW }).decision, {
    action: 'resend', request_id: 'req-9',
  })
  assert.deepEqual(decideToolEffect({ entry: paid, call: claim('k', { replay_safe: false, effect: 'paid' }), now: NOW }).decision, {
    action: 'blocked', reason: 'ambiguous',
  })
})

test('a record this attempt wrote is not a replay, and a stopped write is not retried', () => {
  // Inside one live turn the model may ask again because something changed. A new
  // call id is a new request; the same call id twice is one call delivered twice.
  const done = record({ attempt_id: ATTEMPT, status: 'done', result: 'snapshot 1' })
  assert.deepEqual(decideToolEffect({ entry: done, call: claim('k', { call_id: 'call_2' }), now: NOW }).decision, { action: 'execute' })
  assert.deepEqual(decideToolEffect({ entry: done, call: claim('k', { call_id: 'call_1' }), now: NOW }).decision, {
    action: 'cached', text: 'snapshot 1', is_error: false,
  })

  // The same attempt claimed it and never finished: a parallel duplicate or a
  // failed outcome write. A write cannot be told apart from one in flight.
  const inflight = record({ attempt_id: ATTEMPT })
  assert.deepEqual(decideToolEffect({ entry: inflight, call: claim('k'), now: NOW }).decision, {
    action: 'blocked', reason: 'ambiguous',
  })
  // A read re-runs: it cannot land a second effect.
  assert.deepEqual(decideToolEffect({ entry: inflight, call: claim('k', { effect: 'read' }), now: NOW }).decision, {
    action: 'execute',
  })
})

test('a paid call re-sent inside one attempt keeps the id it already pinned', () => {
  const done = record({ attempt_id: ATTEMPT, status: 'done', request_id: 'req-1', result: 'ok' })
  // A second request with the same arguments carries an id of its own, and it sends
  // the id the backend already settled instead of charging a second time.
  const { record: written, decision } = decideToolEffect({
    entry: done,
    call: claim('k', { call_id: 'call_2', effect: 'paid', replay_safe: true }),
    now: NOW,
  })
  assert.deepEqual(decision, { action: 'execute' })
  // Reusing the id is what keeps the second send from being a second charge.
  assert.equal(written?.request_id, 'req-1')
})

test('the blocked text tells the model to report, not to retry, whatever the reason', () => {
  const ambiguous = blockedEffectText('manage_agent_monitors')
  assert.match(ambiguous, /may already have taken effect/)
  assert.match(ambiguous, /not sent again/)
  assert.match(ambiguous, /unknown/)

  const unavailable = blockedEffectText('manage_agent_monitors', 'unavailable')
  assert.match(unavailable, /was not sent/)
  assert.match(unavailable, /journal is unavailable/)
  assert.match(unavailable, /do not retry/i)

  const full = blockedEffectText('manage_agent_monitors', 'full')
  assert.match(full, /was not sent/)
  assert.match(full, /not sent, instead of repeating it/i)

  // Arguments the journal cannot record are a refusal too, never a guess. The
  // refusal names what it could not record (a non-JSON value, a non-finite
  // number, nesting past the cap) instead of the older "could not be identified".
  const unsupported = blockedEffectText('manage_agent_monitors', 'unsupported')
  assert.match(unsupported, /cannot record/)
  assert.match(unsupported, /do not repeat/i)

  const oversized = blockedEffectText('manage_agent_monitors', 'oversized')
  assert.match(oversized, /could not be identified/)
  assert.match(oversized, /smaller/i)
})

// ---------------------------------------------------------------------------
// Storage: one header, one value per call, decisions taken in the transaction
// ---------------------------------------------------------------------------

test('a claim writes the intent before the effect and an outcome replaces it', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  const key = await toolCallKey('manage_agent_monitors', { action: 'create' })

  assert.deepEqual(await storage.claim({ run_id: RUN, conversation_id: CONVERSATION, ...claim(key) }, NOW), { action: 'execute' })
  const intent = txn.store.get(runJournalCallKey(RUN, key)) as JournalCallRecord
  assert.equal(intent.status, 'intent')
  assert.equal(intent.call_id, 'call_1')
  assert.equal(intent.attempt_id, ATTEMPT)

  await storage.outcome({ run_id: RUN, key, call_id: 'call_1', tool: 'manage_agent_monitors', text: '{"id":7}', is_error: false }, NOW + 1)
  const done = txn.store.get(runJournalCallKey(RUN, key)) as JournalCallRecord
  assert.equal(done.status, 'done')
  assert.equal(done.result, '{"id":7}')
  assert.equal(done.attempt_id, ATTEMPT)

  const header = await storage.read(RUN, NOW + 1)
  assert.deepEqual(header?.calls, [key])
})

test('two turns claiming the same call: exactly one executes', async () => {
  // The claim is read-decide-write inside one storage transaction, so the second
  // turn of the same run is answered from the first turn's intent rather than also
  // being told to run the effect.
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  const key = await toolCallKey('manage_agent_monitors', { action: 'create' })

  const first = await storage.claim({ run_id: RUN, conversation_id: CONVERSATION, ...claim(key, { attempt_id: ATTEMPT }) }, NOW)
  const second = await storage.claim({ run_id: RUN, conversation_id: CONVERSATION, ...claim(key, { attempt_id: RETRY_ATTEMPT }) }, NOW)

  assert.deepEqual(first, { action: 'execute' })
  assert.deepEqual(second, { action: 'blocked', reason: 'ambiguous' })
})

test('a duplicate paid claim is resent under the id the first one pinned', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  const key = await toolCallKey('clairic_extract', { state: 'x' })

  await storage.claim({ run_id: RUN, conversation_id: CONVERSATION, ...claim(key, { effect: 'paid', replay_safe: true }) }, NOW)
  const pinned = await storage.pinRequestId({ run_id: RUN, key, attempt_id: ATTEMPT, request_id: 'req-1' }, NOW)
  assert.deepEqual(pinned, { request_id: 'req-1' })
  // A second pin for the same call answers the recorded id: never a fresh charge.
  assert.deepEqual(
    await storage.pinRequestId({ run_id: RUN, key, attempt_id: ATTEMPT, request_id: 'req-2' }, NOW + 1),
    { request_id: 'req-1' },
  )

  const duplicate = await storage.claim({
    run_id: RUN,
    conversation_id: CONVERSATION,
    ...claim(key, { attempt_id: RETRY_ATTEMPT, effect: 'paid', replay_safe: true }),
  }, NOW + 2)
  assert.deepEqual(duplicate, { action: 'resend', request_id: 'req-1' })
})

test('one run\'s records are invisible to another run', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  const key = await toolCallKey('manage_agent_monitors', { action: 'create' })

  await storage.claim({ run_id: RUN, conversation_id: CONVERSATION, ...claim(key) }, NOW)
  await storage.outcome({ run_id: RUN, key, tool: 'manage_agent_monitors', text: 'created', is_error: false }, NOW + 1)

  // A different run of the same thread starts from nothing: it is answering a
  // different request, so a replay of the other run's call would be a lie.
  assert.deepEqual(
    await storage.claim({ run_id: OTHER_RUN, conversation_id: CONVERSATION, ...claim(key, { attempt_id: RETRY_ATTEMPT }) }, NOW + 2),
    { action: 'execute' },
  )
  assert.equal(await storage.read(OTHER_RUN, NOW + 2) !== null, true)
  assert.deepEqual(
    await storage.pinRequestId({ run_id: OTHER_RUN, key, attempt_id: RETRY_ATTEMPT, request_id: 'req-9' }, NOW + 3),
    { request_id: 'req-9' },
  )
  // The first run's pinned id is untouched by the other run's pin.
  assert.deepEqual(
    await storage.pinRequestId({ run_id: RUN, key, attempt_id: ATTEMPT, request_id: 'req-1' }, NOW + 4),
    { request_id: 'req-1' },
  )
})

test('progress is monotonic and the stop survives every later write', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  await storage.progress({ run_id: RUN, conversation_id: CONVERSATION, turns: 3 }, NOW)
  await storage.progress({ run_id: RUN, turns: 2 }, NOW + 1)
  assert.equal((await storage.read(RUN, NOW + 1))?.turns, 3)

  await storage.cancel({ run_id: RUN }, NOW + 2)
  await storage.progress({ run_id: RUN, turns: 4 }, NOW + 3)
  await storage.claim({ run_id: RUN, ...claim(await toolCallKey('list_devices', {}), { effect: 'read' }) }, NOW + 4)
  assert.ok(((await storage.read(RUN, NOW + 4))?.cancelled_at || 0) > 0)
  assert.equal((await storage.read(RUN, NOW + 4))?.turns, 4)
})

test('an expired run is gone, and forgetting it takes every record with it', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  const key = await toolCallKey('list_devices', {})
  await storage.claim({ run_id: RUN, conversation_id: CONVERSATION, ...claim(key, { effect: 'read' }) }, NOW)

  assert.equal(await storage.read(RUN, NOW + RUN_JOURNAL_TTL_MS + 1), null)
  assert.equal((txn.store.get(runJournalCallKey(RUN, key)) as JournalCallRecord).status, 'intent')

  await storage.forget(RUN)
  assert.equal(txn.store.has(runJournalHeaderKey(RUN)), false)
  assert.equal(txn.store.has(runJournalCallKey(RUN, key)), false)
})

test('a full run refuses a new effect and never evicts a record', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  // One fence whose effect may be in flight, then completed calls up to the bound.
  await storage.claim({ run_id: RUN, ...claim('live-fence') }, NOW)
  for (let index = 1; index < MAX_JOURNAL_CALLS; index++) {
    const key = `done-${index}`
    await storage.claim({ run_id: RUN, ...claim(key) }, NOW + index)
    await storage.outcome({ run_id: RUN, key, tool: 't', text: 'ok', is_error: false }, NOW + index)
  }

  // A write is refused rather than making room: dropping a record would let the
  // call it describes run a second time after a re-dispatch.
  assert.deepEqual(await storage.claim({ run_id: RUN, ...claim('one-more-write') }, NOW + 100), {
    action: 'blocked', reason: 'full',
  })
  // A read still runs: it has no effect to fence.
  assert.deepEqual(await storage.claim({ run_id: RUN, ...claim('one-more-read', { effect: 'read' }) }, NOW + 101), {
    action: 'execute',
  })

  const header = await storage.read(RUN, NOW + 101)
  assert.equal(header?.calls.length, MAX_JOURNAL_CALLS)
  assert.equal(header?.calls.includes('live-fence'), true)
  assert.equal(header?.calls.includes('done-1'), true)
  assert.equal(header?.calls.includes('one-more-write'), false)
})

test('a call already recorded is still claimed when the run is full', async () => {
  // Capacity only refuses *new* calls: the fence for a call this run already made
  // must still answer, or a re-dispatch would lose the only record of it.
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  const key = await toolCallKey('list_devices', {})
  await storage.claim({ run_id: RUN, ...claim(key, { effect: 'read' }) }, NOW)
  await storage.outcome({ run_id: RUN, key, tool: 'list_devices', text: 'rows', is_error: false }, NOW + 1)
  for (let index = 0; index < MAX_JOURNAL_CALLS - 1; index++) {
    await storage.claim({ run_id: RUN, ...claim(`filler-${index}`) }, NOW + 2 + index)
  }

  assert.deepEqual(
    await storage.claim({ run_id: RUN, ...claim(key, { attempt_id: RETRY_ATTEMPT, effect: 'read' }) }, NOW + 200),
    { action: 'cached', text: 'rows', is_error: false },
  )
})

test('the header lists every call it owns, so a run can be deleted whole', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  await storage.claim({ run_id: RUN, ...claim('a') }, NOW)
  await storage.claim({ run_id: RUN, ...claim('b') }, NOW + 1)
  await storage.outcome({ run_id: RUN, key: 'c', tool: 't', text: 'wrote a call nobody claimed', is_error: false }, NOW + 2)

  assert.deepEqual((await storage.read(RUN, NOW + 2))?.calls, ['a', 'b', 'c'])
})

test('a result too large to keep is stored as a marked head, never as the whole answer', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  const key = await toolCallKey('recall_thread', {})
  const text = 'x'.repeat(JOURNAL_RESULT_BYTES + 100)
  await storage.outcome({ run_id: RUN, key, tool: 'recall_thread', text, is_error: false }, NOW)

  const stored = txn.store.get(runJournalCallKey(RUN, key)) as JournalCallRecord
  assert.equal(stored.result_truncated, true)
  assert.ok((stored.result || '').length <= JOURNAL_RESULT_BYTES)

  // A truncated read is re-run, not answered from its cut head.
  const replayedRead = decideToolEffect({ entry: stored, call: claim(key, { attempt_id: RETRY_ATTEMPT, effect: 'read' }), now: NOW })
  assert.deepEqual(replayedRead.decision, { action: 'execute' })
  // A truncated write never re-runs: it is cached and marked truncated.
  const replayedWrite = decideToolEffect({ entry: stored, call: claim(key, { attempt_id: RETRY_ATTEMPT, effect: 'write' }), now: NOW })
  assert.equal(replayedWrite.decision.action, 'cached')
  assert.equal(replayedWrite.decision.action === 'cached' && replayedWrite.decision.truncated, true)
  const text2 = replayedWrite.decision.action === 'cached' ? replayedWrite.decision.text : ''
  assert.ok(text2.includes(TRUNCATED_REPLAY_NOTE))
  assert.ok(liveJournalCall(stored, NOW + 1) !== null)
})

// ---------------------------------------------------------------------------
// The turn's side: failure is a decision, not an exception
// ---------------------------------------------------------------------------

/** A sink that answers like a reachable object, and counts what it was asked. */
function countingSink(txn: JournalTxn, runId = RUN): JournalSink & { calls: string[] } {
  const inner = sinkOver(txn, runId)
  const calls: string[] = []
  return {
    calls,
    async read() { calls.push('read'); return await inner.read() },
    async claim(call) { calls.push(`claim:${call.key}`); return await inner.claim(call) },
    async pinRequestId(call) { calls.push(`pin:${call.request_id}`); return await inner.pinRequestId(call) },
    async outcome(call) { calls.push(`outcome:${call.is_error ? 'failed' : 'done'}`); return await inner.outcome(call) },
    async progress(turns) { calls.push(`progress:${turns}`); return await inner.progress(turns) },
    async cancel() { calls.push('cancel'); return await inner.cancel() },
  }
}

test('a plain call is claimed, executed once and recorded', async () => {
  const sink = countingSink(memoryTxn())
  const journal = await ToolJournal.open(RUN, sink)
  let executions = 0

  const outcome = await journalToolCall(journal, {
    call_id: 'call_1', tool: 'list_devices', args: { limit: 5 }, replay_safe: false, effect: 'read',
  }, async () => {
    executions++
    return { text: 'living-room-sensor (online)' }
  })

  assert.deepEqual(outcome, { kind: 'executed', text: 'living-room-sensor (online)', is_error: false })
  assert.equal(executions, 1)
  assert.equal(sink.calls[0], 'read')
  assert.match(sink.calls[1], /^claim:list_devices:/)
  assert.equal(sink.calls[2], 'outcome:done')
})

test('a completed call from a previous attempt answers without executing again', async () => {
  const txn = memoryTxn()
  const key = await toolCallKey('list_devices', { limit: 5 })
  await new RunJournalStorage(txn).outcome({ run_id: RUN, key, tool: 'list_devices', text: 'four devices', is_error: false }, NOW)
  const journal = await ToolJournal.open(RUN, sinkOver(txn))
  let executions = 0

  const outcome = await journalToolCall(journal, {
    call_id: 'call_9', tool: 'list_devices', args: { limit: 5 }, replay_safe: false, effect: 'read',
  }, async () => {
    executions++
    return { text: 'should not run' }
  })

  assert.deepEqual(outcome, { kind: 'cached', text: 'four devices', is_error: false })
  assert.equal(executions, 0)
})

test('an effect whose outcome was never recorded is refused, not repeated', async () => {
  const txn = memoryTxn()
  const key = await toolCallKey('manage_agent_monitors', { action: 'create', name: 'Pump' })
  // An earlier attempt wrote the intent and never reported.
  await new RunJournalStorage(txn).claim({
    run_id: RUN, key, call_id: 'call_1', tool: 'manage_agent_monitors',
    attempt_id: RETRY_ATTEMPT, replay_safe: false, effect: 'write',
  }, NOW)
  const journal = await ToolJournal.open(RUN, sinkOver(txn))
  let executions = 0

  const outcome = await journalToolCall(journal, {
    call_id: 'call_9', tool: 'manage_agent_monitors', args: { action: 'create', name: 'Pump' },
    replay_safe: false, effect: 'write',
  }, async () => {
    executions++
    return { text: 'created' }
  })

  assert.equal(outcome.kind, 'blocked')
  assert.equal(executions, 0)
  assert.match(outcome.kind === 'blocked' ? outcome.text : '', /may already have taken effect/)
})

test('an unreachable journal refuses every effect and lets a read through', async () => {
  // What a refused subrequest, a missing object or a throwing RPC looks like from
  // here. There is no fence, so nothing that could land an effect may run.
  const failing: JournalSink = {
    async read() { throw new Error('object unavailable') },
    async claim() { throw new Error('subrequest budget exhausted') },
    async pinRequestId() { throw new Error('subrequest budget exhausted') },
    async outcome() { throw new Error('object unavailable') },
    async progress() { throw new Error('object unavailable') },
    async cancel() { throw new Error('object unavailable') },
  }
  const journal = await ToolJournal.open(RUN, failing)
  assert.equal(journal.unreadable, true)

  let effectRuns = 0
  const blocked = await journalToolCall(journal, {
    call_id: 'call_1', tool: 'manage_agent_monitors', args: { action: 'create' }, replay_safe: false, effect: 'write',
  }, async () => {
    effectRuns++
    return { text: 'created' }
  })
  assert.equal(blocked.kind, 'blocked')
  assert.equal(effectRuns, 0)
  assert.match(blocked.kind === 'blocked' ? blocked.text : '', /journal is unavailable/)

  // A query has no effect to fence: refusing it would lose the answer for a
  // bookkeeping failure, which is not what "fail closed" is protecting.
  let readRuns = 0
  const read = await journalToolCall(journal, {
    call_id: 'call_2', tool: 'list_devices', args: {}, replay_safe: false, effect: 'read',
  }, async () => {
    readRuns++
    return { text: 'rows' }
  })
  assert.deepEqual(read, { kind: 'executed', text: 'rows', is_error: false })
  assert.equal(readRuns, 1)
})

test('the tool name is normalized and no arguments is one call', async () => {
  // The same tool written with padding and capitals is the same fence, and an
  // absent argument object is the empty one.
  assert.deepEqual(await toolCallIdentity('  Manage_Agent_Monitors ', { action: 'create' }), {
    ok: true,
    key: await toolCallKey('manage_agent_monitors', { action: 'create' }),
  })
  assert.equal(await toolCallKey('t', {}), await toolCallKey('t', null))
})

test('a call that cannot be identified is refused before it is claimed or sent', async () => {
  // Nothing was asserted about the world, so nothing is written: no claim, and the
  // effect never runs. Replaying a result keyed on folded arguments is worse than
  // telling the model the call was not sent.
  const sink = countingSink(memoryTxn())
  const journal = await ToolJournal.open(RUN, sink)
  let runs = 0

  const blocked = await journalToolCall(journal, {
    call_id: 'call_1', tool: 'manage_agent_monitors', args: { threshold: Number.NaN },
    replay_safe: false, effect: 'write',
  }, async () => {
    runs++
    return { text: 'created' }
  })

  assert.equal(blocked.kind, 'blocked')
  assert.equal(runs, 0)
  assert.match(blocked.kind === 'blocked' ? blocked.text : '', /cannot record/)
  assert.equal(sink.calls.some((call) => call.startsWith('claim:')), false)
})

test('a read whose arguments cannot be keyed still answers', async () => {
  // A query has no effect to fence, so a size it cannot hash is not a reason to
  // lose the answer.
  const journal = await ToolJournal.open(RUN, countingSink(memoryTxn()))
  let runs = 0
  const read = await journalToolCall(journal, {
    call_id: 'call_1', tool: 'list_devices', args: { query: 'x'.repeat(MAX_JOURNAL_ARGUMENT_BYTES + 1) },
    replay_safe: false, effect: 'read',
  }, async () => {
    runs++
    return { text: 'rows' }
  })

  assert.deepEqual(read, { kind: 'executed', text: 'rows', is_error: false })
  assert.equal(runs, 1)
})

test('a call handed no journal at all is refused for an effect and runs for a read', async () => {
  // An absent journal is not a reason to trust the call: an effect nobody can
  // record is exactly the effect that may run twice.
  let effectRuns = 0
  const blocked = await journalToolCall(null, {
    call_id: 'call_1', tool: 'manage_agent_monitors', args: { action: 'create' }, replay_safe: false, effect: 'write',
  }, async () => {
    effectRuns++
    return { text: 'created' }
  })
  assert.equal(blocked.kind, 'blocked')
  assert.equal(effectRuns, 0)
  assert.match(blocked.kind === 'blocked' ? blocked.text : '', /journal is unavailable/)

  let readRuns = 0
  const read = await journalToolCall(null, {
    call_id: 'call_2', tool: 'list_devices', args: {}, replay_safe: false, effect: 'read',
  }, async () => {
    readRuns++
    return { text: 'rows' }
  })
  assert.deepEqual(read, { kind: 'executed', text: 'rows', is_error: false })
  assert.equal(readRuns, 1)
})

test('a paid call is never sent when its id cannot be pinned', async () => {
  // The pinned id is what makes a resend free. Without it a crash could charge the
  // same step twice, so the request does not leave at all.
  const journal = await ToolJournal.open(RUN, {
    async read() { return null },
    async claim() { return { action: 'execute' } },
    async pinRequestId() { throw new Error('object unavailable') },
    async outcome() {},
    async progress() {},
    async cancel() {},
  })
  let bodies = 0
  await assert.rejects(
    journalToolCall(journal, {
      call_id: 'call_1', tool: 'clairic_extract', args: { state: 'x' }, replay_safe: true, effect: 'paid',
    }, async () => {
      bodies++
      await journal.preparePaidBody({ request_id: 'req-fresh', state: 'x' }, 'call_1')
      return { text: 'never sent' }
    }),
    /object unavailable/,
  )
  assert.equal(bodies, 1)

  // And with no journaled call behind it, the request is refused outright.
  const healthy = await ToolJournal.open(RUN, sinkOver(memoryTxn()))
  await assert.rejects(healthy.preparePaidBody({ request_id: 'req-1' }, 'call_unknown'), /not journaled/)
})

test('a paid call records its id before the request leaves, and a resend sends it', async () => {
  const txn = memoryTxn()
  const key = await toolCallKey('jev_decide', { state: 'y' })
  await new RunJournalStorage(txn).claim({
    run_id: RUN, key, call_id: 'call_old', tool: 'jev_decide',
    attempt_id: RETRY_ATTEMPT, replay_safe: true, effect: 'paid',
  }, NOW)
  await new RunJournalStorage(txn).pinRequestId({ run_id: RUN, key, attempt_id: RETRY_ATTEMPT, request_id: 'req-1' }, NOW)
  const journal = await ToolJournal.open(RUN, sinkOver(txn))

  let sent: Record<string, unknown> | null = null
  await journalToolCall(journal, {
    call_id: 'call_9', tool: 'jev_decide', args: { state: 'y' }, replay_safe: true, effect: 'paid',
  }, async () => {
    // The tool mints a fresh id on every execution; the journal substitutes the one
    // the backend already settled, which is what makes the resend free.
    sent = await journal.preparePaidBody({ request_id: 'req-fresh', state: 'y' }, 'call_9')
    return { text: '{"decision":"approve"}' }
  })
  assert.deepEqual(sent, { request_id: 'req-1', state: 'y' })
})

test('a first paid call pins the id it minted, per call', async () => {
  const txn = memoryTxn()
  const sink = countingSink(txn)
  const journal = await ToolJournal.open(RUN, sink)

  const sent = await journalToolCall(journal, {
    call_id: 'call_1', tool: 'clairic_extract', args: { state: 'x' }, replay_safe: true, effect: 'paid',
  }, async () => {
    const body = await journal.preparePaidBody({ request_id: 'req-minted' }, 'call_1')
    return { text: JSON.stringify(body) }
  })

  assert.equal(sent.kind, 'executed')
  assert.match(sent.kind === 'executed' ? sent.text : '', /req-minted/)
  assert.equal(sink.calls.includes('pin:req-minted'), true)
  const key = await toolCallKey('clairic_extract', { state: 'x' })
  assert.equal((txn.store.get(runJournalCallKey(RUN, key)) as JournalCallRecord).request_id, 'req-minted')
})

test('two paid calls in flight at once pin their own ids', async () => {
  // The pin is per call, not one mutable slot for the turn: parallel dispatch must
  // not let one call borrow another's idempotency id.
  const sink = countingSink(memoryTxn())
  const journal = await ToolJournal.open(RUN, sink)
  const seen: Record<string, unknown> = {}

  await Promise.all([
    journalToolCall(journal, {
      call_id: 'call_a', tool: 'clairic_extract', args: { state: 'a' }, replay_safe: true, effect: 'paid',
    }, async () => {
      seen.a = await journal.preparePaidBody({ request_id: 'req-a' }, 'call_a')
      return { text: 'a' }
    }),
    journalToolCall(journal, {
      call_id: 'call_b', tool: 'jev_decide', args: { state: 'b' }, replay_safe: true, effect: 'paid',
    }, async () => {
      seen.b = await journal.preparePaidBody({ request_id: 'req-b' }, 'call_b')
      return { text: 'b' }
    }),
  ])

  assert.deepEqual(seen, { a: { request_id: 'req-a' }, b: { request_id: 'req-b' } })
})

test('a stopped call leaves its intent: an abort is not an outcome', async () => {
  // The owner stopped the run while the effect was in flight. Recording "failed"
  // would assert an outcome nobody observed, and a re-dispatch would then report a
  // failure for an effect that may have landed.
  const txn = memoryTxn()
  const sink = countingSink(txn)
  const journal = await ToolJournal.open(RUN, sink)
  const controller = new AbortController()
  const key = await toolCallKey('manage_agent_monitors', { action: 'create' })

  await assert.rejects(
    journalToolCall(journal, {
      call_id: 'call_1', tool: 'manage_agent_monitors', args: { action: 'create' },
      replay_safe: false, effect: 'write', signal: controller.signal,
    }, async () => {
      controller.abort(new Error('cancelled'))
      throw new Error('aborted')
    }),
    /aborted/,
  )

  assert.equal(sink.calls.some((call) => call.startsWith('outcome')), false)
  assert.equal((txn.store.get(runJournalCallKey(RUN, key)) as JournalCallRecord).status, 'intent')
})

test('a stop that arrives while the key or the claim is being written is not sent', async () => {
  // Computing the replay key and claiming the intent are both suspension points. A run
  // the owner stopped during either one must not reach the effect; when the stop is
  // already known, no fence is written at all, because there is no call to identify.
  const controller = new AbortController()
  const txn = memoryTxn()
  const journal = await ToolJournal.open(RUN, {
    ...sinkOver(txn),
    async claim(call) {
      const decision = await sinkOver(txn).claim(call)
      controller.abort(new Error('cancelled'))
      return decision
    },
  })
  let runs = 0
  const dispatch = (signal: AbortSignal) => journalToolCall(journal, {
    call_id: 'call_1', tool: 'manage_agent_monitors', args: { action: 'create' },
    replay_safe: false, effect: 'write', signal,
  }, async () => {
    runs++
    return { text: 'created' }
  })

  await assert.rejects(dispatch(controller.signal), /stopped before the call started/)
  assert.equal(runs, 0)
  // The intent the claim recorded is what a recovery finds: the effect may have been
  // started, so it is refused instead of being repeated.
  const key = await toolCallKey('manage_agent_monitors', { action: 'create' })
  assert.equal((txn.store.get(runJournalCallKey(RUN, key)) as JournalCallRecord).status, 'intent')

  const early = new AbortController()
  early.abort(new Error('cancelled'))
  const untouched = memoryTxn()
  const fresh = await ToolJournal.open(RUN, sinkOver(untouched))
  await assert.rejects(
    journalToolCall(fresh, {
      call_id: 'call_1', tool: 'manage_agent_monitors', args: { action: 'create' },
      replay_safe: false, effect: 'write', signal: early.signal,
    }, async () => {
      runs++
      return { text: 'created' }
    }),
    /stopped before the call started/,
  )
  assert.equal(runs, 0)
  assert.equal(untouched.store.size, 0)
})

test('a stopped paid call names the call the model made, never its wire id', async () => {
  // The claim was recorded and the owner stopped the run before the effect: the
  // intent stays, and the sentence the model reads names the call it can make.
  const controller = new AbortController()
  const txn = memoryTxn()
  const journal = await ToolJournal.open(RUN, {
    ...sinkOver(txn),
    async claim(call) {
      const decision = await sinkOver(txn).claim(call)
      controller.abort(new Error('cancelled'))
      return decision
    },
  })
  let runs = 0
  await assert.rejects(
    journalToolCall(journal, {
      call_id: 'call_1', tool: 'clairic_extract', public_tool: 'data_reader',
      args: { state: 'x' }, replay_safe: true, effect: 'paid', signal: controller.signal,
    }, async () => {
      runs++
      return { text: 'never sent' }
    }),
    (error: Error) => {
      assert.match(error.message, /stopped before the call started/)
      assert.match(error.message, /data_reader/)
      assert.doesNotMatch(error.message, /clairic_extract/)
      return true
    },
  )
  assert.equal(runs, 0)
  const key = await toolCallKey('clairic_extract', { state: 'x' })
  assert.equal((txn.store.get(runJournalCallKey(RUN, key)) as JournalCallRecord).status, 'intent')
})

test('a thrown effect is recorded as failed, so a replay reports it instead of retrying', async () => {
  const sink = countingSink(memoryTxn())
  const journal = await ToolJournal.open(RUN, sink)

  await assert.rejects(
    journalToolCall(journal, {
      call_id: 'call_1', tool: 'list_devices', args: {}, replay_safe: false, effect: 'read',
    }, async () => {
      throw new Error('MCP tools/call failed (502)')
    }),
    /502/,
  )
  assert.equal(sink.calls.includes('outcome:failed'), true)
})

test('a run the owner already stopped is not executed again', async () => {
  const txn = memoryTxn()
  await new RunJournalStorage(txn).cancel({ run_id: RUN }, NOW)
  const journal = await ToolJournal.open(RUN, sinkOver(txn))
  assert.equal(journal.cancelled, true)

  const fresh = await ToolJournal.open(RUN, sinkOver(memoryTxn()))
  assert.equal(fresh.cancelled, false)
})

test('the stop is written once, and progress is written once per value', async () => {
  const sink = countingSink(memoryTxn())
  const journal = await ToolJournal.open(RUN, sink)
  await journal.markCancelled()
  await journal.markCancelled()
  await journal.recordProgress(1)
  await journal.recordProgress(1)
  await journal.recordProgress(2)

  assert.deepEqual(sink.calls, ['read', 'cancel', 'progress:1', 'progress:2'])
  assert.equal(journal.cancelled, true)
  assert.equal(journal.completedTurns, 2)
})

test('a journal with no object at all refuses effects and never throws on its own', async () => {
  // No Durable Object binding: there is nowhere to record an intent, so nothing
  // that could land an effect is allowed to run.
  const journal = await ToolJournal.open(RUN, null)
  assert.equal(journal.unreadable, true)
  let runs = 0
  const outcome = await journalToolCall(journal, {
    call_id: 'call_1', tool: 'manage_agent_monitors', args: { action: 'create' }, replay_safe: false, effect: 'write',
  }, async () => {
    runs++
    return { text: 'created' }
  })
  assert.equal(outcome.kind, 'blocked')
  assert.equal(runs, 0)
  await journal.markCancelled()
  await journal.recordProgress(3)
  await assert.rejects(journal.preparePaidBody({ request_id: 'req' }, 'call_1'), /not journaled/)
})

test('a failing outcome write keeps the intent, which is the safe direction', async () => {
  const journal = await ToolJournal.open(RUN, {
    async read() { return null },
    async claim() { return { action: 'execute' } },
    async pinRequestId() { return { request_id: 'req' } },
    async outcome() { throw new Error('object unavailable') },
    async progress() { throw new Error('object unavailable') },
    async cancel() {},
  })
  let runs = 0
  const outcome = await journalToolCall(journal, {
    call_id: 'call_1', tool: 'manage_agent_monitors', args: { action: 'create' }, replay_safe: false, effect: 'write',
  }, async () => {
    runs++
    return { text: 'created' }
  })
  // The call did run; what is lost is only the record of its outcome, and the next
  // attempt will refuse it rather than repeat it.
  assert.deepEqual(outcome, { kind: 'executed', text: 'created', is_error: false })
  assert.equal(runs, 1)
})

test('a duplicate delivery of one call id never writes twice', async () => {
  // The same model call id delivered twice is one call, not two actions. A second
  // call with its own id is a request the model really made, and it runs.
  const journal = await ToolJournal.open(RUN, countingSink(memoryTxn()))
  let executions = 0
  const dispatch = (callId: string) => journalToolCall(journal, {
    call_id: callId, tool: 'manage_agent_monitors', args: { action: 'create' }, replay_safe: false, effect: 'write',
  }, async () => {
    executions++
    return { text: 'created' }
  })

  assert.equal((await dispatch('call_1')).kind, 'executed')
  assert.equal((await dispatch('call_1')).kind, 'cached')
  assert.equal(executions, 1)
  assert.equal((await dispatch('call_2')).kind, 'executed')
  assert.equal(executions, 2)
})

test('the same call id twice in one live turn runs once, and a new id still runs', async () => {
  const journal = await ToolJournal.open(RUN, sinkOver(memoryTxn()))
  const key = await toolCallKey('list_devices', { limit: 5 })
  assert.deepEqual(await journal.claim(claim(key, { effect: 'read' })), { action: 'execute' })
  await journal.finish({ key, call_id: 'call_1', tool: 'list_devices', text: 'snapshot 1', is_error: false })
  // The same id delivered again is the same call: it answers instead of reading the
  // world a second time.
  assert.deepEqual(await journal.claim(claim(key, { effect: 'read' })), { action: 'cached', text: 'snapshot 1', is_error: false })
  // A second id in the same attempt is a second request, so it runs.
  assert.deepEqual(await journal.claim(claim(key, { call_id: 'call_2', effect: 'read' })), { action: 'execute' })
})

test('a truncated read record runs again, while a truncated write stays cached and marked', () => {
  const truncatedRead = record({ key: 'k', status: 'done', result: 'head', result_truncated: true, tool: 'list_devices' })
  const readDecision = decideToolEffect({
    entry: truncatedRead,
    call: claim('k', { attempt_id: RETRY_ATTEMPT, effect: 'read' }),
    now: NOW,
  })
  assert.deepEqual(readDecision.decision, { action: 'execute' })
  assert.equal(readDecision.record?.status, 'intent')

  const truncatedWrite = record({ key: 'k', status: 'done', result: 'head', result_truncated: true, tool: 'write_file' })
  const writeDecision = decideToolEffect({
    entry: truncatedWrite,
    call: claim('k', { attempt_id: RETRY_ATTEMPT, effect: 'write' }),
    now: NOW,
  })
  assert.deepEqual(writeDecision.decision, { action: 'cached', text: 'head\n…[truncated: this call already completed in an earlier attempt of this run; only the head of its result was kept]', is_error: false, truncated: true })

  const paidDecision = decideToolEffect({
    entry: truncatedWrite,
    call: claim('k', { attempt_id: RETRY_ATTEMPT, effect: 'paid', replay_safe: true }),
    now: NOW,
  })
  assert.equal(paidDecision.decision.action, 'cached')
})

test('reads are recorded only while the run holds fewer than half the slots', async () => {
  const txn = memoryTxn()
  const storage = new RunJournalStorage(txn)
  // Half the slots fill with reads: each one is recorded while below the bound.
  for (let index = 0; index < MAX_JOURNAL_READ_SLOTS; index++) {
    assert.deepEqual(
      await storage.claim({ run_id: RUN, ...claim(`read-${index}`, { effect: 'read' }) }, NOW + index),
      { action: 'execute' },
    )
  }
  const before = (await storage.read(RUN, NOW + MAX_JOURNAL_READ_SLOTS))?.calls.length
  assert.equal(before, MAX_JOURNAL_READ_SLOTS)

  // Beyond the read bound a read still executes, unrecorded: no record and no slot.
  const extraKey = 'read-beyond-bound'
  assert.deepEqual(
    await storage.claim({ run_id: RUN, ...claim(extraKey, { effect: 'read' }) }, NOW + 100),
    { action: 'execute' },
  )
  assert.equal(txn.store.has(runJournalCallKey(RUN, extraKey)), false)
  await storage.outcome({ run_id: RUN, key: extraKey, tool: 't', text: 'rows', is_error: false, effect: 'read' }, NOW + 101)
  assert.equal(txn.store.has(runJournalCallKey(RUN, extraKey)), false)
  assert.equal((await storage.read(RUN, NOW + 101))?.calls.length, MAX_JOURNAL_READ_SLOTS)

  // A write still gets its full slots after the reads.
  const writeKey = 'write-after-reads'
  assert.deepEqual(
    await storage.claim({ run_id: RUN, ...claim(writeKey) }, NOW + 102),
    { action: 'execute' },
  )
  const headerAfterWrite = await storage.read(RUN, NOW + 102)
  assert.equal(headerAfterWrite?.calls.includes(writeKey), true)
  assert.equal(txn.store.has(runJournalCallKey(RUN, writeKey)), true)
})
