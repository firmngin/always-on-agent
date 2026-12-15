import assert from 'node:assert/strict'
import test from 'node:test'
import {
  STEER_BODY_LIMIT_BYTES,
  STEER_CLIENT_MESSAGE_ID_MAX,
  STEER_CONTENT_MAX_BYTES,
  parseSteerRequest,
  steerAccepted,
  steerRefused,
  type SteerRequest,
} from '../src/runtime/steer.ts'
import {
  MAX_STEER_DRAIN,
  MAX_STEER_ITEMS,
  STEER_ITEM_TTL_MS,
  STEER_TURN_LEASE_MS,
  acceptSteer,
  cancelSteerTurn,
  closeSteerTurn,
  deleteSteerInbox,
  drainSteers,
  emptySteerInbox,
  openSteerTurn,
  pruneSteerInbox,
  type SteerInboxState,
} from '../src/runtime/steer-inbox.ts'
import { classifyRuntimeRoute } from '../src/runtime/wake-route.ts'
import { queueDrainLimit, queueMode } from '../src/runtime/turn-durability.ts'

const NOW = 1_795_000_000_000
const WORKSPACE = '7492252c-72a3-4d68-befb-07da8484cc23'
const OTHER_WORKSPACE = 'dbe847c5-1369-4105-a7af-043122d76228'
const AGENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const CONVERSATION = '99999999-2222-4333-8444-555555555555'
const OTHER_CONVERSATION = '88888888-2222-4333-8444-555555555555'
const RUN = '11111111-2222-4333-8444-555555555555'
const NEXT_RUN = '22222222-2222-4333-8444-666666666666'

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspace_id: WORKSPACE,
    agent_id: AGENT,
    conversation_id: CONVERSATION,
    run_id: RUN,
    client_message_id: 'cm-7f3a',
    content: '  check the garage door, not the pump  ',
    ...overrides,
  }
}

function steer(overrides: Partial<SteerRequest> = {}): SteerRequest {
  return {
    workspace_id: WORKSPACE,
    agent_id: AGENT,
    conversation_id: CONVERSATION,
    run_id: RUN,
    client_message_id: 'cm-7f3a',
    content: 'check the garage door, not the pump',
    ...overrides,
  }
}

/** The body a parsed steer must be, or the test has nothing to assert against. */
function parsed(overrides: Record<string, unknown> = {}): SteerRequest {
  const decision = parseSteerRequest(body(overrides), WORKSPACE)
  if (!decision.ok) throw new Error(`expected an accepted steer, got ${decision.error}`)
  return decision.steer
}

/** One live interactive turn, opened and ready to accept. */
function openInbox(overrides: { run_id?: string, conversation_id?: string } = {}): SteerInboxState {
  return openSteerTurn(undefined, {
    conversation_id: overrides.conversation_id ?? CONVERSATION,
    run_id: overrides.run_id ?? RUN,
    lane: 'interactive',
  }, NOW).state
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

test('the steer relay is a POST-only route of its own', () => {
  assert.equal(classifyRuntimeRoute('POST', '/v1/steer'), 'steer')
  assert.equal(classifyRuntimeRoute('GET', '/v1/steer'), 'method_not_allowed')
  // The signature binds the path, so a query string is not part of the contract.
  assert.equal(classifyRuntimeRoute('POST', '/v1/steer', '?run=1'), 'not_found')
})

// ---------------------------------------------------------------------------
// Wire body
// ---------------------------------------------------------------------------

test('a well-formed steer is accepted with its content trimmed', () => {
  // The owner's leading/trailing whitespace is not part of what they said, and
  // the content is what the model and the object will carry.
  assert.deepEqual(parsed(), steer())
})

test('a steer that cannot name its run is refused before anything is stored', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['not an object', {}],
    ['no workspace', { workspace_id: undefined }],
    ['no agent', { agent_id: undefined }],
    ['no conversation', { conversation_id: undefined }],
    ['no run', { run_id: undefined }],
    ['a run that is not a uuid', { run_id: 'run-1' }],
    ['a conversation that is not a uuid', { conversation_id: 'thread' }],
    ['no client message id', { client_message_id: undefined }],
    ['a blank client message id', { client_message_id: '   ' }],
    ['a client message id past the cap', { client_message_id: 'c'.repeat(STEER_CLIENT_MESSAGE_ID_MAX + 1) }],
  ]
  for (const [label, overrides] of cases) {
    const decision = parseSteerRequest(overrides, WORKSPACE)
    assert.equal(decision.ok, false, label)
    assert.equal(decision.ok === false && decision.error, 'INVALID_STEER_BODY', label)
    assert.equal(decision.ok === false && decision.status, 400, label)
  }
  assert.equal(parseSteerRequest('nope', WORKSPACE).ok, false)
  assert.equal(parseSteerRequest(null, WORKSPACE).ok, false)
})

test('empty and oversized content are the owner\'s own mistakes, not a bad signature', () => {
  const empty = parseSteerRequest(body({ content: '   ' }), WORKSPACE)
  assert.equal(empty.ok === false && empty.error, 'STEER_CONTENT_EMPTY')
  assert.equal(empty.ok === false && empty.status, 400)

  const oversize = parseSteerRequest(body({ content: 'x'.repeat(STEER_CONTENT_MAX_BYTES + 1) }), WORKSPACE)
  assert.equal(oversize.ok === false && oversize.error, 'STEER_CONTENT_TOO_LARGE')
  assert.equal(oversize.ok === false && oversize.status, 413)

  // Bytes, not characters: a 4-byte emoji counts as four.
  const bytes = parseSteerRequest(body({ content: '😀'.repeat(STEER_CONTENT_MAX_BYTES / 4 + 1) }), WORKSPACE)
  assert.equal(bytes.ok === false && bytes.error, 'STEER_CONTENT_TOO_LARGE')
  // The body limit is larger than the content limit: the content error is the one
  // the owner sees, and a body past the limit is refused before parsing.
  assert.ok(STEER_BODY_LIMIT_BYTES > STEER_CONTENT_MAX_BYTES)
})

test('a body naming another workspace is not a steer for this deployment', () => {
  // The signature proves who sent it; the body still has to belong to the
  // workspace that signature was issued for.
  const decision = parseSteerRequest(body({ workspace_id: OTHER_WORKSPACE }), WORKSPACE)
  assert.equal(decision.ok === false && decision.error, 'STEER_BINDING_MISMATCH')
  assert.equal(decision.ok === false && decision.status, 403)
})

test('the acknowledgement and the refusal are the contracted shapes', () => {
  assert.deepEqual(steerAccepted('6f1d1c1e-0000-4000-8000-000000000001'), {
    accepted: true,
    id: '6f1d1c1e-0000-4000-8000-000000000001',
  })
  assert.deepEqual(steerRefused('STALE_RUN'), { accepted: false, error: 'STALE_RUN' })
})

// ---------------------------------------------------------------------------
// Admission: only a live interactive turn
// ---------------------------------------------------------------------------

test('a steer that arrives before any turn registered nothing is not active', () => {
  // This is the ordering rule: the turn registers itself first, so a message that
  // beats it is refused (and queued normally by the backend) instead of accepted
  // into an inbox no turn would ever read.
  const decision = acceptSteer(undefined, steer(), NOW)
  assert.deepEqual(decision.result, { accepted: false, error: 'NOT_ACTIVE' })
  assert.equal(decision.state.items.length, 0)
})

test('a background turn never opens steer intake', () => {
  // A scheduled or analysis run has no owner reading the answer as it streams.
  const opened = openSteerTurn(undefined, { conversation_id: CONVERSATION, run_id: RUN, lane: 'background' }, NOW)
  assert.equal(opened.opened, false)
  assert.deepEqual(acceptSteer(opened.state, steer(), NOW).result, { accepted: false, error: 'NOT_ACTIVE' })
})

test('a live interactive turn accepts, and the id it answers is the stored item', () => {
  const decision = acceptSteer(openInbox(), steer(), NOW)
  assert.equal(decision.result.accepted, true)
  const id = decision.result.accepted === true ? decision.result.id : ''
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual(decision.state.items.map((item) => ({ id: item.id, content: item.content, run_id: item.run_id })), [
    { id, content: 'check the garage door, not the pump', run_id: RUN },
  ])
})

test('a retried relay of the same client message is the same item, not a second copy', () => {
  // The backend is a relay with no store of its own, so its retry must be
  // idempotent here — including after the turn that accepted it has closed, where
  // the item itself is gone but the acknowledgement it was given still stands.
  const first = acceptSteer(openInbox(), steer(), NOW)
  const retry = acceptSteer(first.state, steer(), NOW + 1_000)
  const closed = acceptSteer(closeSteerTurn(retry.state, { conversation_id: CONVERSATION, run_id: RUN }, NOW + 2_000), steer(), NOW + 3_000)

  const id = first.result.accepted === true ? first.result.id : ''
  assert.deepEqual(retry.result, { accepted: true, id })
  assert.deepEqual(closed.result, { accepted: true, id })
  // A retry never re-admits: exactly one copy was ever stored, and the close took it.
  assert.equal(first.state.items.length, 1)
  assert.equal(closed.state.items.length, 0)
})

test('a steer addressed to a different run of the thread is stale', () => {
  const decision = acceptSteer(openInbox(), steer({ run_id: NEXT_RUN }), NOW)
  assert.deepEqual(decision.result, { accepted: false, error: 'STALE_RUN' })
})

test('intake closes atomically with the turn\'s decision to stop', () => {
  const open = openInbox()
  const closed = closeSteerTurn(open, { conversation_id: CONVERSATION, run_id: RUN }, NOW)
  const decision = acceptSteer(closed, steer({ client_message_id: 'cm-late' }), NOW + 1)
  assert.deepEqual(decision.result, { accepted: false, error: 'STALE_RUN' })
  assert.equal(decision.state.items.length, 0)
})

test('a turn that died without closing stops accepting once its lease runs out', () => {
  // Eviction or a crash leaves the record behind; past the lease the fence is as
  // good as gone, so the thread's next turn is not blocked forever.
  const open = openInbox()
  const later = acceptSteer(open, steer(), NOW + STEER_TURN_LEASE_MS + 1)
  assert.deepEqual(later.result, { accepted: false, error: 'NOT_ACTIVE' })
})

test('a full inbox refuses rather than growing without bound', () => {
  let state = openInbox()
  for (let index = 0; index < MAX_STEER_ITEMS; index++) {
    const decision = acceptSteer(state, steer({ client_message_id: `cm-fill-${index}` }), NOW)
    assert.equal(decision.result.accepted, true, `steer ${index}`)
    state = decision.state
  }
  const overflow = acceptSteer(state, steer({ client_message_id: 'cm-overflow' }), NOW)
  assert.deepEqual(overflow.result, { accepted: false, error: 'INBOX_FULL' })
  assert.equal(overflow.state.items.length, MAX_STEER_ITEMS)
})

// ---------------------------------------------------------------------------
// Order and delivery
// ---------------------------------------------------------------------------

test('accepted inputs drain oldest first and leave when they are drained', () => {
  let state = openInbox()
  for (const content of ['first', 'second', 'third']) {
    state = acceptSteer(state, steer({ client_message_id: `cm-${content}`, content }), NOW).state
  }

  const first = drainSteers(state, { conversation_id: CONVERSATION, run_id: RUN, limit: 2 }, NOW)
  assert.deepEqual(first.items.map((item) => item.content), ['first', 'second'])
  assert.equal(first.state.items.length, 1)

  const second = drainSteers(first.state, { conversation_id: CONVERSATION, run_id: RUN }, NOW)
  assert.deepEqual(second.items.map((item) => item.content), ['third'])

  // Drained is delivered: a second boundary gets nothing, never a duplicate.
  const third = drainSteers(second.state, { conversation_id: CONVERSATION, run_id: RUN }, NOW)
  assert.deepEqual(third.items, [])
})

test('the per-boundary drain is bounded and the rest keeps its order', () => {
  let state = openInbox()
  for (let index = 0; index < MAX_STEER_DRAIN + 2; index++) {
    state = acceptSteer(state, steer({ client_message_id: `cm-${index}`, content: `item-${index}` }), NOW).state
  }
  const drained = drainSteers(state, { conversation_id: CONVERSATION, run_id: RUN }, NOW)
  assert.deepEqual(
    drained.items.map((item) => item.content),
    Array.from({ length: MAX_STEER_DRAIN }, (_, index) => `item-${index}`),
  )
  const next = drainSteers(drained.state, { conversation_id: CONVERSATION, run_id: RUN }, NOW)
  assert.deepEqual(next.items.map((item) => item.content), [`item-${MAX_STEER_DRAIN}`, `item-${MAX_STEER_DRAIN + 1}`])
})

test('only the live run of the thread may drain', () => {
  // A turn that lost the thread — superseded after a crash — must not be able to
  // consume an input accepted for the run that replaced it.
  const state = acceptSteer(openInbox(), steer(), NOW).state
  assert.deepEqual(drainSteers(state, { conversation_id: CONVERSATION, run_id: NEXT_RUN }, NOW).items, [])
  assert.deepEqual(drainSteers(state, { conversation_id: OTHER_CONVERSATION, run_id: RUN }, NOW).items, [])
  assert.equal(state.items.length, 1)
})

test('an input accepted but never drained is dropped by its own run\'s close', () => {
  // No forwarding: an item belongs to the run that accepted it. The next turn of
  // the thread is answering a different message, so replaying a correction to the
  // previous answer into it would answer something the owner never asked.
  const accepted = acceptSteer(openInbox(), steer(), NOW)
  const closed = closeSteerTurn(accepted.state, { conversation_id: CONVERSATION, run_id: RUN }, NOW + 10)
  assert.deepEqual(closed.items, [])
  const reopened = openSteerTurn(closed, { conversation_id: CONVERSATION, run_id: NEXT_RUN, lane: 'interactive' }, NOW + 20)
  assert.equal(reopened.opened, true)

  const drained = drainSteers(reopened.state, { conversation_id: CONVERSATION, run_id: NEXT_RUN }, NOW + 21)
  assert.deepEqual(drained.items, [])
  // The retried relay of the accepted message still answers its own id: that ack was
  // given, and forgetting it would let the backend enqueue a duplicate.
  assert.equal(acceptSteer(reopened.state, steer(), NOW + 22).result.accepted, true)
})

test('a takeover drops a crashed predecessor\'s undelivered input too', () => {
  // The predecessor died without closing: it never read the input, and the run that
  // replaced it may not read it either.
  const accepted = acceptSteer(openInbox({ run_id: RUN }), steer({ client_message_id: 'cm-crashed' }), NOW)
  const taken = openSteerTurn(accepted.state, { conversation_id: CONVERSATION, run_id: NEXT_RUN, lane: 'interactive' }, NOW + 1_000)
  assert.deepEqual(taken.state.items, [])
  assert.deepEqual(drainSteers(taken.state, { conversation_id: CONVERSATION, run_id: NEXT_RUN }, NOW + 1_001).items, [])
})

test('a retried relay of a refused steer stays refused, even once another turn is live', () => {
  // The relay's retry is the same request, so it gets the same answer. A 409 that
  // later became an acceptance for a newer run would deliver a draft to a turn it
  // was never sent to, which is what the strict binding forbids.
  const refused = acceptSteer(openInbox({ run_id: RUN }), steer({ run_id: NEXT_RUN, client_message_id: 'cm-stale' }), NOW)
  assert.deepEqual(refused.result, { accepted: false, error: 'STALE_RUN' })

  const reopened = openSteerTurn(refused.state, { conversation_id: CONVERSATION, run_id: NEXT_RUN, lane: 'interactive' }, NOW + 10)
  const retry = acceptSteer(reopened.state, steer({ run_id: NEXT_RUN, client_message_id: 'cm-stale' }), NOW + 11)
  assert.deepEqual(retry.result, { accepted: false, error: 'STALE_RUN' })
  assert.deepEqual(retry.state.items, [])
})

test('a message id answered for one run is never re-homed to another', () => {
  const accepted = acceptSteer(openInbox(), steer(), NOW)
  assert.equal(accepted.result.accepted, true)
  const reopened = openSteerTurn(accepted.state, { conversation_id: CONVERSATION, run_id: NEXT_RUN, lane: 'interactive' }, NOW + 10)
  // A relay retry carries the run it was written for. The same message id arriving
  // with a different run is not a retry: it is refused instead of delivering one
  // run's words to another.
  assert.deepEqual(acceptSteer(reopened.state, steer({ run_id: NEXT_RUN }), NOW + 11).result, {
    accepted: false, error: 'STALE_RUN',
  })
  // A new message for the new run is admitted normally.
  assert.equal(acceptSteer(reopened.state, steer({ run_id: NEXT_RUN, client_message_id: 'cm-2' }), NOW + 12).result.accepted, true)
})

test('a run that starts does not wait out a crashed predecessor\'s lease', () => {
  // The backend serializes a thread, so a turn running run B proves run A is gone.
  const crashed = openInbox()
  const reopened = openSteerTurn(crashed, { conversation_id: CONVERSATION, run_id: NEXT_RUN, lane: 'interactive' }, NOW + 1_000)
  assert.equal(reopened.opened, true)
  const decision = acceptSteer(reopened.state, steer({ run_id: NEXT_RUN }), NOW + 1_001)
  assert.equal(decision.result.accepted, true)
})

// ---------------------------------------------------------------------------
// The owner's stop
// ---------------------------------------------------------------------------

test('a stop drops the stopped run\'s undelivered inputs and nothing of another thread', () => {
  // Two threads, two runs: a stop is about the answer it interrupted, not about
  // another thread's input.
  let state = openInbox({ run_id: RUN })
  state = acceptSteer(state, steer({ client_message_id: 'cm-a', content: 'first thread' }), NOW).state
  state = openSteerTurn(state, { conversation_id: OTHER_CONVERSATION, run_id: NEXT_RUN, lane: 'interactive' }, NOW + 10).state
  state = acceptSteer(
    state,
    steer({ conversation_id: OTHER_CONVERSATION, run_id: NEXT_RUN, client_message_id: 'cm-b', content: 'other thread' }),
    NOW + 11,
  ).state

  const cancelled = cancelSteerTurn(state, { conversation_id: OTHER_CONVERSATION, run_id: NEXT_RUN }, NOW + 12)
  assert.deepEqual(cancelled.items.map((item) => item.content), ['first thread'])
  // Intake is closed for the cancelled run: nothing more is taken for it.
  assert.deepEqual(
    acceptSteer(cancelled, steer({ conversation_id: OTHER_CONVERSATION, run_id: NEXT_RUN, client_message_id: 'cm-late' }), NOW + 13).result,
    { accepted: false, error: 'STALE_RUN' },
  )
  // The other thread's live turn still accepts.
  assert.equal(acceptSteer(cancelled, steer({ run_id: RUN, client_message_id: 'cm-a2' }), NOW + 14).result.accepted, true)
})

// ---------------------------------------------------------------------------
// TTL and deletion
// ---------------------------------------------------------------------------

test('an undelivered input expires instead of surprising a later conversation', () => {
  const accepted = acceptSteer(openInbox(), steer(), NOW).state
  const pruned = pruneSteerInbox(accepted, NOW + STEER_ITEM_TTL_MS + 1)
  assert.deepEqual(pruned.items, [])
  // Its dedupe key expires with it, so the same client message may be sent again.
  assert.deepEqual(Object.keys(pruned.seen), [])
})

test('a refusal is deduped like an acceptance, so a retry cannot change the verdict', () => {
  // The relay retries one request: the inbox answers it once, twice, the same way.
  let state = openInbox()
  for (let index = 0; index < MAX_STEER_ITEMS; index++) {
    state = acceptSteer(state, steer({ client_message_id: `cm-fill-${index}` }), NOW).state
  }
  const overflow = acceptSteer(state, steer({ client_message_id: 'cm-overflow' }), NOW)
  assert.deepEqual(overflow.result, { accepted: false, error: 'INBOX_FULL' })
  // A retry of the refused message answers the same refusal instead of taking a
  // slot the moment one is drained.
  assert.deepEqual(acceptSteer(overflow.state, steer({ client_message_id: 'cm-overflow' }), NOW + 5).result, {
    accepted: false, error: 'INBOX_FULL',
  })
})

test('deletion takes one thread or everything an agent holds', () => {
  let state = openInbox()
  state = acceptSteer(state, steer(), NOW).state
  state = openSteerTurn(state, { conversation_id: OTHER_CONVERSATION, run_id: NEXT_RUN, lane: 'interactive' }, NOW).state
  state = acceptSteer(
    state,
    steer({ conversation_id: OTHER_CONVERSATION, run_id: NEXT_RUN, client_message_id: 'cm-other' }),
    NOW,
  ).state
  assert.equal(state.items.length, 2)

  const oneThread = deleteSteerInbox(state, CONVERSATION, NOW)
  assert.deepEqual(oneThread.items.map((item) => item.conversation_id), [OTHER_CONVERSATION])
  assert.deepEqual(Object.keys(oneThread.active), [OTHER_CONVERSATION])

  const everything = deleteSteerInbox(oneThread, '', NOW)
  assert.deepEqual(everything.items, [])
  assert.deepEqual(Object.keys(everything.active), [])
})

test('an empty inbox is inert: reads and drains of nothing stay nothing', () => {
  const empty = emptySteerInbox()
  assert.deepEqual(drainSteers(empty, { conversation_id: CONVERSATION, run_id: RUN }, NOW).items, [])
  assert.deepEqual(closeSteerTurn(empty, { conversation_id: CONVERSATION, run_id: RUN }, NOW).items, [])
  assert.deepEqual(pruneSteerInbox(undefined, NOW).items, [])
})

// ---------------------------------------------------------------------------
// Queue modes: how many accepted inputs one boundary delivers
// ---------------------------------------------------------------------------

test('the queue mode is read from the deployment and defaults to one-at-a-time', () => {
  assert.equal(queueMode(undefined), 'one-at-a-time')
  assert.equal(queueMode(''), 'one-at-a-time')
  assert.equal(queueMode('nonsense'), 'one-at-a-time')
  assert.equal(queueMode('one-at-a-time'), 'one-at-a-time')
  assert.equal(queueMode('all'), 'all')
  assert.equal(queueMode(' ALL '), 'all')
  // `one-at-a-time` is the library's own default: one item per boundary, the rest
  // stays in the durable inbox; `all` leaves the inbox its own cap.
  assert.equal(queueDrainLimit('one-at-a-time'), 1)
  assert.equal(queueDrainLimit('all'), undefined)
})
