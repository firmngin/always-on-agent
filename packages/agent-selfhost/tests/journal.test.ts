import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { JournalClaim } from '../../worker-cf/src/runtime/tool-journal.ts'
import { DurableRunJournal } from '../src/journal.ts'
import { openDatabase } from '../src/sqlite.ts'
import { openObjectStorage } from '../src/storage.ts'
import { tempDataDir } from './support/harness.ts'

const OBJECT = 'w:3f2f1c1a-1111-4111-8111-aaaaaaaaaaaa:a:5b4b3c3d-3333-4333-8333-cccccccccccc'
const RUN = 'run-11111111-1111-4111-8111-111111111111'
const CONVERSATION = 'conversation-22222222-2222-4222-8222-222222222222'

async function journalOf(t: TestContext): Promise<DurableRunJournal> {
  const db = openDatabase(join(tempDataDir(t), 'object.sqlite'))
  t.after(() => db.close())
  return new DurableRunJournal(await openObjectStorage(db, OBJECT))
}

/** A write with no idempotency key: the call that must never land twice. */
function monitorClaim(overrides: Partial<JournalClaim> = {}): JournalClaim {
  return {
    run_id: RUN,
    conversation_id: CONVERSATION,
    key: 'manage_agent_monitors:9d2a',
    call_id: 'call-1',
    tool: 'manage_agent_monitors',
    attempt_id: 'attempt-1',
    replay_safe: false,
    effect: 'write',
    ...overrides,
  }
}

/** A paid call: replay-safe, and settled by the `request_id` it pinned. */
function paidClaim(overrides: Partial<JournalClaim> = {}): JournalClaim {
  return monitorClaim({
    key: 'clairic_extract:41b7',
    call_id: 'call-2',
    tool: 'clairic_extract',
    replay_safe: true,
    effect: 'paid',
    ...overrides,
  })
}

test('the first claim executes and a duplicate delivery of it does not', async (t) => {
  const journal = await journalOf(t)
  const call = monitorClaim()
  assert.deepEqual(await journal.claim(call), { action: 'execute' })
  // The intent is written, so a duplicate delivery may already have landed: it is
  // refused instead of sent again.
  assert.deepEqual(await journal.claim(call), { action: 'blocked', reason: 'ambiguous' })
  // A read has no effect to fence, so the same claim may run again.
  assert.deepEqual(await journal.claim({ ...call, effect: 'read' }), { action: 'execute' })

  await journal.outcome({
    run_id: RUN,
    conversation_id: CONVERSATION,
    key: call.key,
    call_id: call.call_id,
    tool: call.tool,
    attempt_id: call.attempt_id,
    text: 'monitor m-1 updated',
    is_error: false,
  })
  // The same call id twice is one call delivered twice, so it answers from its record.
  assert.deepEqual(await journal.claim(call), { action: 'cached', text: 'monitor m-1 updated', is_error: false })

  // A claim that cannot name its run has no fence to read: an effect is refused.
  assert.deepEqual(await journal.claim({ ...call, run_id: '' }), { action: 'blocked', reason: 'unavailable' })
})

test('a record from a previous attempt replays instead of running again', async (t) => {
  const journal = await journalOf(t)
  const done = monitorClaim()
  await journal.claim(done)
  await journal.outcome({
    run_id: RUN,
    key: done.key,
    call_id: done.call_id,
    tool: done.tool,
    attempt_id: done.attempt_id,
    text: 'monitor m-1 updated',
    is_error: false,
  })
  // A re-dispatched turn regenerates its call ids; the record still answers it.
  assert.deepEqual(
    await journal.claim({ ...done, call_id: 'call-regenerated', attempt_id: 'attempt-2' }),
    { action: 'cached', text: 'monitor m-1 updated', is_error: false },
  )

  // An intent with no outcome may already have landed, so a write is never resent…
  const unknown = monitorClaim({ key: 'manage_agent_monitors:beef', call_id: 'call-3', attempt_id: 'attempt-3' })
  assert.deepEqual(await journal.claim(unknown), { action: 'execute' })
  assert.deepEqual(
    await journal.claim({ ...unknown, call_id: 'call-4', attempt_id: 'attempt-4' }),
    { action: 'blocked', reason: 'ambiguous' },
  )
  // …while a read, which cannot land a second effect, degrades and runs.
  assert.deepEqual(await journal.claim({ ...unknown, call_id: 'call-5', attempt_id: 'attempt-4', effect: 'read' }), { action: 'execute' })
})

test('a paid call replays under the request_id it recorded, never a second one', async (t) => {
  const journal = await journalOf(t)
  const paid = paidClaim()
  assert.deepEqual(await journal.claim(paid), { action: 'execute' })
  assert.deepEqual(
    await journal.pinRequestId({ run_id: RUN, conversation_id: CONVERSATION, key: paid.key, attempt_id: paid.attempt_id, request_id: 'req-1' }),
    { request_id: 'req-1' },
  )
  // A crash left the intent with no outcome: the re-dispatched attempt resends under
  // the id the backend already settled instead of minting a second charge.
  assert.deepEqual(
    await journal.claim({ ...paid, call_id: 'call-regenerated', attempt_id: 'attempt-2' }),
    { action: 'resend', request_id: 'req-1' },
  )
  // A second pin answers the recorded id: two calls can never borrow each other's.
  assert.deepEqual(
    await journal.pinRequestId({ run_id: RUN, key: paid.key, attempt_id: 'attempt-2', request_id: 'req-2' }),
    { request_id: 'req-1' },
  )
})

test('two concurrent claims of one key produce one winner and one refusal', async (t) => {
  const journal = await journalOf(t)
  const call = monitorClaim()
  const decisions = await Promise.all([journal.claim(call), journal.claim(call)])
  assert.deepEqual(decisions.map((decision) => decision.action).sort(), ['blocked', 'execute'])
})

test('progress, cancel and forget are durable facts of the run', async (t) => {
  const journal = await journalOf(t)
  const call = monitorClaim()
  await journal.claim(call)
  await journal.progress({ run_id: RUN, conversation_id: CONVERSATION, turns: 2 })
  await journal.progress({ run_id: RUN, turns: 1 })
  assert.equal((await journal.read(RUN))?.turns, 2, 'progress never regresses')
  assert.equal((await journal.read(RUN))?.conversation_id, CONVERSATION)

  await journal.cancel({ run_id: RUN })
  assert.ok((await journal.read(RUN))?.cancelled_at, 'the stop is recorded for the next wake')

  // Deletion drops the fence with the run, not only its header.
  await journal.forget(RUN)
  assert.equal(await journal.read(RUN), null)
  assert.deepEqual(await journal.claim(call), { action: 'execute' })
})

test('the fence is in the file: a second journal over the same object sees it', async (t) => {
  const db = openDatabase(join(tempDataDir(t), 'object.sqlite'))
  t.after(() => db.close())
  const call = monitorClaim()
  await new DurableRunJournal(await openObjectStorage(db, OBJECT)).claim(call)
  const reopened = new DurableRunJournal(await openObjectStorage(db, OBJECT))
  assert.deepEqual(await reopened.claim(call), { action: 'blocked', reason: 'ambiguous' })
})
