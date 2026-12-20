/**
 * The Node object adapter and its namespace, exercised through the same public
 * surface the Worker reaches over Durable Object RPC: `getByName(name).method(...)`.
 *
 * What is proved here, in the order the agent runtime depends on it:
 *   - one object per name, its identity read from the name (never a payload),
 *   - the run journal fence answers once and stays answered,
 *   - calls for one name run in arrival order (the Durable Object input gate),
 *   - a due schedule is routed to the object its payload names, and that
 *     object's `enqueueDueRun` makes the backend call and stamps `last_wake_at`,
 *   - the stub carries every RPC method the Durable Object exposes, and no more.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { JournalClaim } from '../../worker-cf/src/runtime/tool-journal.ts'
import { createObjectNamespace, type ObjectNamespace } from '../src/namespace.ts'
import { openDatabase, type D1DatabaseLike } from '../src/sqlite.ts'

const WORKSPACE = '3f2f1c1a-1111-4111-8111-aaaaaaaaaaaa'
const AGENT = '5b4b3c3d-3333-4333-8333-cccccccccccc'
const NAME = `w:${WORKSPACE}:a:${AGENT}`
const CONVERSATION = '6c5c4d4e-4444-4444-8444-dddddddddddd'
const RUN = '7d6d5e4f-5555-4555-8555-eeeeeeeeeeee'
const TOKEN = 'fng_aow_selfhost_object_token_0123456789'
const BACKEND = 'https://backend.example.test'

/** The Durable Object's RPC surface, as `src/index.ts` calls it. */
const RPC_METHODS = [
  'acceptSteer',
  'authorizeWake',
  'cancelSteerTurn',
  'claimToolEffect',
  'clearApprovalCheckpoint',
  'clearPendingReport',
  'clearRunModelCache',
  'closeSteerTurn',
  'completeWake',
  'deleteRunJournal',
  'deleteSteerState',
  'drainSteers',
  'getApprovalCheckpoint',
  'getPendingReport',
  'getRunModelCache',
  'getRuntimeState',
  'markRunCancelled',
  'openSteerTurn',
  'parkApprovalCheckpoint',
  'pinToolRequestId',
  'readRunJournal',
  'recordPendingReport',
  'recordRunModelStep',
  'recordRunProgress',
  'recordToolOutcome',
  'releaseWake',
  'syncSchedules',
]

interface Fixture {
  namespace: ObjectNamespace
  db: D1DatabaseLike
  dataDir: string
  object: ReturnType<ObjectNamespace['getByName']>
}

function fixture(t: TestContext, env: Record<string, string> = {}): Fixture {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-selfhost-object-'))
  const db = openDatabase(join(dataDir, 'chat.sqlite'))
  const namespace = createObjectNamespace({
    db,
    env: { URL_BACKEND: BACKEND, WORKER_TOKEN: TOKEN, ...env },
  })
  t.after(async () => {
    await namespace.shutdown()
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return { namespace, db, dataDir, object: namespace.getByName(NAME) }
}

test('one object per name, and its identity comes from the name', async (t) => {
  const { namespace, object } = fixture(t)

  assert.equal(object.id.name, NAME)
  // One instance per name: the same stub, and therefore the same object.
  assert.equal(namespace.getByName(NAME), object)
  assert.notEqual(namespace.getByName(`w:${WORKSPACE}:a:other`), object)
  assert.equal(namespace.get(`w:${WORKSPACE}:a:named`).id.name, `w:${WORKSPACE}:a:named`)
  assert.throws(() => (namespace.get as (id: unknown) => unknown)({}), /addressed by name/)

  const state = await object.getRuntimeState()
  assert.equal(state.object_name, NAME)
  assert.equal(state.workspace_id, WORKSPACE)
  assert.equal(state.agent_id, AGENT)
  assert.equal(state.last_wake_at, null)
  assert.deepEqual(state.schedules, [])

  // The identity is the name's, so another workspace's wake is not this object's.
  const foreign = await object.authorizeWake({
    workspace_id: 'someone-else',
    agent_id: AGENT,
    event_id: 'event-1',
    nonce: 'nonce-1',
    now: Date.now(),
  })
  assert.deepEqual(foreign, { accepted: false, duplicate: false, duplicate_completed: false, rate_limited: false })
})

test('the stub carries exactly the Durable Object RPC surface', (t) => {
  const { object } = fixture(t)
  const exposed = Object.entries(object)
    .filter(([key, value]) => key !== 'id' && typeof value === 'function')
    .map(([key]) => key)
    .sort()
  assert.deepEqual(exposed, [...RPC_METHODS].sort())
  // The scheduler's callback is not RPC on Cloudflare either.
  assert.equal((object as unknown as Record<string, unknown>).enqueueDueRun, undefined)
})

test('an approval checkpoint is parked, read back, and cleared per run', async (t) => {
  const { object } = fixture(t)
  const checkpoint = {
    run_id: RUN,
    checkpoint_id: 'ckpt-1',
    tool: 'delete_device',
    call_name: 'delete_device',
    args: { name: 'garage' },
    call_id: 'call-1',
    seq: 5,
  }

  assert.equal(await object.getApprovalCheckpoint({ run_id: RUN }), null)
  await object.parkApprovalCheckpoint(checkpoint)
  const stored = await object.getApprovalCheckpoint({ run_id: RUN })
  assert.ok(stored)
  assert.equal(stored.checkpoint_id, 'ckpt-1')
  assert.equal(stored.seq, 5)
  assert.deepEqual(stored.args, { name: 'garage' })
  assert.equal(await object.getApprovalCheckpoint({ run_id: 'another-run' }), null)

  await object.clearApprovalCheckpoint({ run_id: RUN })
  assert.equal(await object.getApprovalCheckpoint({ run_id: RUN }), null)
})

test('a steer is accepted for a live turn, drained once, and refused after intake closes', async (t) => {
  const { object } = fixture(t)
  const turn = { workspace_id: WORKSPACE, agent_id: AGENT, conversation_id: CONVERSATION, run_id: RUN }

  assert.deepEqual(await object.openSteerTurn({ ...turn, lane: 'interactive' }), { opened: true })

  // Trimming is the body parser's job (`src/runtime/steer.ts`); the object
  // stores what it was handed.
  const steer = { ...turn, client_message_id: 'cm-1', content: 'look at the second page' }
  const accepted = await object.acceptSteer(steer)
  assert.equal(accepted.accepted, true)
  // A retried relay of the same id is answered with the same inbox id.
  assert.deepEqual(await object.acceptSteer(steer), accepted)

  const drained = await object.drainSteers({ conversation_id: CONVERSATION, run_id: RUN })
  assert.equal(drained.items.length, 1)
  assert.equal(drained.items[0].content, 'look at the second page')
  assert.deepEqual(await object.drainSteers({ conversation_id: CONVERSATION, run_id: RUN }), { items: [] })

  // A steer for a thread with no live turn never had a fence to be accepted for.
  assert.deepEqual(
    await object.acceptSteer({
      workspace_id: WORKSPACE,
      agent_id: AGENT,
      conversation_id: 'other-thread',
      run_id: 'other-run',
      client_message_id: 'cm-0',
      content: 'before any turn',
    }),
    { accepted: false, error: 'NOT_ACTIVE' },
  )

  await object.closeSteerTurn({ conversation_id: CONVERSATION, run_id: RUN })
  // Intake is closed: the run is over, so the correction is stale, not active.
  assert.deepEqual(
    await object.acceptSteer({ ...turn, client_message_id: 'cm-2', content: 'too late' }),
    { accepted: false, error: 'STALE_RUN' },
  )

  // A steer naming another agent is never this object's business.
  assert.deepEqual(
    await object.acceptSteer({ ...turn, agent_id: 'other-agent', client_message_id: 'cm-3', content: 'no' }),
    { accepted: false, error: 'NOT_ACTIVE' },
  )
})

test('the run journal decides once and keeps deciding that way', async (t) => {
  const { object } = fixture(t)
  const claim: JournalClaim = {
    run_id: RUN,
    conversation_id: CONVERSATION,
    key: 'clairic_extract:sha256(abc)',
    call_id: 'call-1',
    tool: 'clairic_extract',
    attempt_id: 'attempt-1',
    replay_safe: true,
    effect: 'paid',
  }

  assert.deepEqual(await object.claimToolEffect(claim), { action: 'execute' })
  // A re-dispatched wake of the same attempt does not get a second effect.
  assert.notDeepEqual(await object.claimToolEffect(claim), { action: 'execute' })

  await object.recordToolOutcome({ ...claim, text: 'the extraction', is_error: false })
  // The outcome is replayed instead of the call running again.
  const replay = await object.claimToolEffect(claim)
  assert.equal(replay.action, 'cached')
  assert.equal((replay as { text: string }).text, 'the extraction')

  const journal = await object.readRunJournal({ run_id: RUN })
  assert.equal(journal?.run_id, RUN)
  assert.equal(journal?.conversation_id, CONVERSATION)
  assert.deepEqual(journal?.calls, [claim.key])
})

test('a model cache step is recorded, read back, bounded and cleared with its run journal', async (t) => {
  const { object } = fixture(t)
  const message = {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text: 'hello' }],
    api: 'openai-completions',
    provider: 'openrouter',
    model: 'openai/gpt-4o-mini',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop' as const,
    timestamp: 1,
  }

  try {
    assert.equal(await object.getRunModelCache({ run_id: RUN }), null)
    await object.recordRunModelStep({ run_id: RUN, digest: 'digest-1', message })
    await object.recordRunModelStep({ run_id: RUN, digest: 'digest-1', message })
    await object.recordRunModelStep({ run_id: RUN, digest: 'digest-2', message })

    const stored = await object.getRunModelCache({ run_id: RUN })
    assert.equal(stored?.run_id, RUN)
    assert.deepEqual(stored?.steps.map((step) => step.digest), ['digest-1', 'digest-2'])
    assert.equal(stored?.steps[0].message.content[0].text, 'hello')
    assert.equal(await object.getRunModelCache({ run_id: 'another-run' }), null)

    // Deleting the run's journal also drops its memoised model steps.
    await object.deleteRunJournal({ run_id: RUN })
    assert.equal(await object.getRunModelCache({ run_id: RUN }), null)

    await object.recordRunModelStep({ run_id: RUN, digest: 'digest-3', message })
    await object.clearRunModelCache({ run_id: RUN })
    assert.equal(await object.getRunModelCache({ run_id: RUN }), null)
  } finally {
    await object.clearRunModelCache({ run_id: RUN })
    await object.deleteRunJournal({ run_id: RUN })
  }
})

test('calls for one name run in arrival order, so three syncs create one schedule', async (t) => {
  const { namespace, object } = fixture(t)
  const desired = [{
    schedule_id: 'sched-1',
    name: 'daily summary',
    kind: 'interval' as const,
    interval_seconds: 3600,
    enabled: true,
    desired_version: 3,
  }]

  // Issued together, without awaiting the first: without the input gate all
  // three would read "no such schedule" and report a creation.
  const results = await Promise.all([
    object.syncSchedules(desired, 7),
    object.syncSchedules(desired, 7),
    object.syncSchedules(desired, 7),
  ])

  assert.deepEqual(results.map((result) => result.created), [1, 0, 0])
  assert.deepEqual(results.map((result) => result.unchanged), [0, 1, 1])
  assert.equal(results[0].applied_version, 3)
  assert.equal(results[0].applied_config_version, 7)

  const state = await object.getRuntimeState()
  assert.equal(state.schedules.length, 1)
  assert.equal(state.schedules[0].schedule_id, 'sched-1')
  assert.equal(state.schedules[0].type, 'interval')
  assert.equal(namespace.getByName(NAME), object)
})

test('a due schedule is routed to its own object and stamped after the backend accepts it', async (t) => {
  const { namespace, object } = fixture(t)
  const calls: Array<{ url: string, method: string, authorization: string | null, body: any }> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({
      url: String(input),
      method: String(init.method || 'GET'),
      authorization: new Headers(init.headers).get('authorization'),
      body: init.body ? JSON.parse(String(init.body)) : null,
    })
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })

  const firedAt = Date.now() + 50
  const synced = await object.syncSchedules([{
    schedule_id: 'sched-once',
    name: 'one shot',
    kind: 'once',
    run_at_ms: firedAt,
    enabled: true,
    desired_version: 1,
  }])
  assert.equal(synced.created, 1)

  // The loop fires the occurrence and the object's own callback runs it.
  const deadline = Date.now() + 5_000
  let state = await object.getRuntimeState()
  while (state.last_wake_at === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    state = await object.getRuntimeState()
  }

  assert.notEqual(state.last_wake_at, null, 'the enqueue never stamped last_wake_at')
  assert.ok(Date.parse(String(state.last_wake_at)) >= firedAt - 1_000)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${BACKEND}/api/v1/agent-runtime/worker/agents/${AGENT}/scheduled-runs`)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].authorization, `Bearer ${TOKEN}`)
  assert.equal(calls[0].body.schedule_id, 'sched-once')
  assert.ok(Number.isFinite(Date.parse(String(calls[0].body.occurrence_at))))

  // The row is consumed: a one-shot schedule does not fire again.
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(calls.length, 1)
  assert.deepEqual((await object.getRuntimeState()).schedules, [])

  // The other agent's object never sees this agent's schedule.
  const sibling = namespace.getByName(`w:${WORKSPACE}:a:sibling`)
  assert.deepEqual((await sibling.syncSchedules([])).created, 0)
})

test('without a backend URL the enqueue sends nothing and stamps nothing', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-selfhost-object-'))
  const db = openDatabase(join(dataDir, 'chat.sqlite'))
  const namespace = createObjectNamespace({ db, env: { WORKER_TOKEN: '' } })
  t.after(async () => {
    await namespace.shutdown()
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input))
    return new Response('{}', { status: 200 })
  }) as typeof globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })

  const object = namespace.getByName(NAME)
  await object.syncSchedules([{
    schedule_id: 'sched-once',
    name: 'one shot',
    kind: 'once',
    run_at_ms: Date.now() + 20,
    enabled: true,
    desired_version: 1,
  }])

  const deadline = Date.now() + 2_000
  while ((await object.getRuntimeState()).schedules.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.deepEqual(calls, [])
  assert.equal((await object.getRuntimeState()).last_wake_at, null)
})

test('a due schedule takes the object\'s input gate, so nothing interleaves with it', async (t) => {
  // A Durable Object runs one input at a time, and on Cloudflare a fired
  // schedule IS an input (the alarm runs on the object's own strand). Node has
  // to reproduce that: a turn's `getRuntimeState` must not read state while an
  // enqueue is mid-flight, or the read and the write decide from two different
  // worlds.
  const { object } = fixture(t)
  let postStartedAt = 0
  let postFinishedAt = 0
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    postStartedAt = Date.now()
    await held
    postFinishedAt = Date.now()
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })

  await object.syncSchedules([{
    schedule_id: 'sched-gate',
    name: 'gate',
    kind: 'once',
    run_at_ms: Date.now() + 30,
    enabled: true,
    desired_version: 1,
  }])

  const deadline = Date.now() + 5_000
  while (!postStartedAt && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(postStartedAt > 0, 'the schedule never fired')

  // Queued behind the fire, not interleaved with it.
  let resolvedAt = 0
  const stateCall = object.getRuntimeState().then((state) => {
    resolvedAt = Date.now()
    return state
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(resolvedAt, 0, 'a call ran while the object was still inside the schedule fire')

  release()
  await stateCall
  assert.ok(resolvedAt >= postFinishedAt, 'the call waited for the fire to finish')
})
