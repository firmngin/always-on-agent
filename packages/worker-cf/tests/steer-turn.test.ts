import assert from 'node:assert/strict'
import test from 'node:test'
import worker from '../src/index.ts'
import { deriveWakeSigningKey, wakeCanonical } from '../src/runtime/wake-auth.ts'
import { STEER_CONTENT_MAX_BYTES } from '../src/runtime/steer.ts'
import { toolCallKey } from '../src/runtime/tool-journal.ts'
import type { RunJournal } from '../src/runtime/tool-journal.ts'
import {
  AGENT_ID,
  CONVERSATION_ID,
  MESSAGE_ID,
  MODEL_API_KEY,
  RUN_ID,
  WORKSPACE_ID,
  completionText,
  completionToolCall,
  installMockBackend,
} from './support/worker-harness.ts'

const API = 'https://api.test.local'
const WORKER_TOKEN = 'fng_aow_mock_workspace_token'
const DEPLOYMENT_ID = '0df766cb-ad1f-4422-b6ba-937ba706b87c'
const OTHER_WORKSPACE_ID = 'dbe847c5-1369-4105-a7af-043122d76228'
const WORKER_URL = 'https://worker.test.local'

// Steer relay + durable turn group.
//
// The backend stores nothing about a steer: it signs one request, relays it, and
// keeps the answer. That makes this endpoint the only place ordering, admission
// and dedupe can happen, and it makes the Durable Object the only copy of an
// accepted input. These cases pin the wire contract the backend must implement
// against (docs/steer-and-durability.md) and the turn-side behaviour that keeps
// an accepted input from being lost or a paid effect from running twice.

// ---------------------------------------------------------------------------
// Signed requests, exactly like the backend sends them
// ---------------------------------------------------------------------------

async function signedRequest(
  path: string,
  rawBody: Uint8Array,
  options: { signedPath?: string, workspaceId?: string, nonce?: string } = {},
): Promise<Request> {
  const key = await deriveWakeSigningKey(WORKER_TOKEN)
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = options.nonce || `nonce-${crypto.randomUUID().replace(/-/g, '')}`
  const workspaceId = options.workspaceId || WORKSPACE_ID
  const bodyHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', rawBody)))
  // The canonical string binds the path, so signing `/v1/wake` cannot authorize a
  // request to `/v1/steer`.
  const canonical = wakeCanonical('POST', options.signedPath || path, String(timestamp), nonce, bodyHash, DEPLOYMENT_ID, workspaceId)
  const hmacKey = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const signature = hex(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical))))
  return new Request(`${WORKER_URL}${path}`, {
    method: 'POST',
    body: rawBody,
    headers: {
      'X-Firmngin-Timestamp': String(timestamp),
      'X-Firmngin-Nonce': nonce,
      'X-Firmngin-Deployment-ID': DEPLOYMENT_ID,
      'X-Firmngin-Workspace-ID': workspaceId,
      'X-Firmngin-Body-SHA256': bodyHash,
      'X-Firmngin-Signature': `v1=${signature}`,
    },
  })
}

function steerPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspace_id: WORKSPACE_ID,
    agent_id: AGENT_ID,
    conversation_id: CONVERSATION_ID,
    run_id: RUN_ID,
    client_message_id: 'cm-7f3a',
    content: 'check the garage door too',
    ...overrides,
  }
}

async function postSteer(
  env: Record<string, any>,
  payload: Record<string, unknown>,
  options: { signedPath?: string, workspaceId?: string } = {},
): Promise<Response> {
  const raw = new TextEncoder().encode(JSON.stringify(payload))
  return await (worker as any).fetch(await signedRequest('/v1/steer', raw, options), env, {})
}

/** One Durable Object namespace whose single stub is the object under test. */
function namespaceFor(object: Record<string, any>): { namespace: Record<string, any>, names: string[] } {
  const names: string[] = []
  return {
    names,
    namespace: {
      getByName(name: string) {
        names.push(name)
        return object
      },
    },
  }
}

/**
 * The object the Worker talks to during one turn. Every RPC is recorded, and the
 * steer queue and the journal's decisions are scripted, so a test can say what the
 * turn finds at each boundary.
 */
function fakeAgentObject(options: {
  steers?: string[]
  /**
   * Items that only become visible from the nth drain on — the way a correction
   * that arrives *between* two polls of one turn is seen by the later poll and not
   * by the one before it.
   */
  stagedSteers?: string[]
  stagedFromDrain?: number
  /**
   * Items the object holds only from the second drain on: a steer that arrives
   * while the model is already writing its answer, which the first boundary of
   * the turn could not have seen.
   */
  lateSteers?: string[]
  journal?: RunJournal | null
  accept?: 'accept' | 'stale' | 'not_active'
  /** What the journal answers about one call. Default: `execute` (first send). */
  claim?: (input: any) => any
} = {}) {
  const calls: Array<{ method: string, input?: any }> = []
  const queue = [...(options.steers || [])]
  const staged = [...(options.stagedSteers || [])]
  const visibleFrom = options.stagedFromDrain ?? 1
  const late = [...(options.lateSteers || [])]
  // The object's own admission rule: intake closes with the turn's last boundary,
  // and from then on a steer for that run is refused, never accepted into nothing.
  let closed = false
  let drains = 0
  const object: Record<string, any> = {
    calls,
    get closed() {
      return closed
    },
    async authorizeWake() {
      return { accepted: true, duplicate: false, duplicate_completed: false, rate_limited: false }
    },
    async getPendingReport() {
      calls.push({ method: 'getPendingReport' })
      return null
    },
    async completeWake(eventId: string) {
      calls.push({ method: 'completeWake', input: eventId })
    },
    async releaseWake(eventId: string) {
      calls.push({ method: 'releaseWake', input: eventId })
    },
    async recordPendingReport() {},
    async openSteerTurn(input: any) {
      calls.push({ method: 'openSteerTurn', input })
      return { opened: true }
    },
    async drainSteers(input: any) {
      calls.push({ method: 'drainSteers', input })
      drains += 1
      // The late items become visible only after the turn is already asking the
      // model: they are the ones accepted while the answer was being written.
      if (drains > 1 && late.length) queue.push(...late.splice(0))
      if (drains >= visibleFrom && staged.length) queue.push(...staged.splice(0))
      // `limit` is the queue mode the turn is running in; without one the object's
      // own cap applies (`MAX_STEER_DRAIN`), exactly as the real inbox does.
      const limit = Number(input?.limit) > 0 ? Number(input.limit) : 4
      const items = queue.splice(0, limit).map((content) => ({ id: crypto.randomUUID(), content }))
      return { items }
    },
    async closeSteerTurn(input: any) {
      calls.push({ method: 'closeSteerTurn', input })
      closed = true
    },
    async cancelSteerTurn(input: any) {
      calls.push({ method: 'cancelSteerTurn', input })
      closed = true
    },
    async readRunJournal(input: any) {
      calls.push({ method: 'readRunJournal', input })
      return options.journal ?? null
    },
    async claimToolEffect(input: any) {
      calls.push({ method: 'claimToolEffect', input })
      const decision = options.claim ? options.claim(input) : { action: 'execute' }
      return decision
    },
    async pinToolRequestId(input: any) {
      calls.push({ method: 'pinToolRequestId', input })
      return { request_id: input.request_id }
    },
    async recordToolOutcome(input: any) {
      calls.push({ method: 'recordToolOutcome', input })
    },
    async recordRunProgress(input: any) {
      calls.push({ method: 'recordRunProgress', input })
    },
    async markRunCancelled(input: any) {
      calls.push({ method: 'markRunCancelled', input })
    },
    async acceptSteer(input: any) {
      calls.push({ method: 'acceptSteer', input })
      if (options.accept === 'stale') return { accepted: false, error: 'STALE_RUN' }
      if (options.accept === 'not_active') return { accepted: false, error: 'NOT_ACTIVE' }
      // A turn that has made its last request cannot deliver anything more.
      if (closed) return { accepted: false, error: 'STALE_RUN' }
      return { accepted: true, id: '6f1d1c1e-0000-4000-8000-000000000001' }
    },
  }
  return object
}

function steerEnv(object: Record<string, any> | null): Record<string, any> {
  return {
    URL_BACKEND: API,
    WORKER_TOKEN,
    WORKER_BASE_URL: WORKER_URL,
    MODEL_API_KEY,
    SUBREQUEST_BUDGET: '200',
    ...(object ? { WORKSPACE_AGENT: namespaceFor(object).namespace } : {}),
  }
}

/** Drives one signed wake to its end, so the turn finishes before the test asserts. */
async function runSignedWake(env: Record<string, any>, object: Record<string, any>): Promise<string> {
  const raw = new TextEncoder().encode(JSON.stringify({
    event_id: 'event-steer-wake-0001',
    deployment_id: DEPLOYMENT_ID,
    workspace_id: WORKSPACE_ID,
    agent_id: AGENT_ID,
    run_id: RUN_ID,
    message_id: MESSAGE_ID,
    lane: 'interactive',
  }))
  // `/v1/wake` also needs the resolved callback URL (a deployment that cannot be
  // woken runs nothing); the object is the one under test.
  const response = await (worker as any).fetch(await signedRequest('/v1/wake', raw), {
    ...env,
    WORKER_BASE_URL: WORKER_URL,
    WORKSPACE_AGENT: namespaceFor(object).namespace,
  }, {})
  const streamed = await response.text()
  if (response.status !== 200) throw new Error(`wake was refused (${response.status}): ${streamed}`)
  return streamed
}

// ---------------------------------------------------------------------------
// The endpoint
// ---------------------------------------------------------------------------

test('an accepted steer is answered with its inbox id, for the object of its own workspace and agent', async () => {
  const object = fakeAgentObject()
  const { namespace, names } = namespaceFor(object)
  const response = await (worker as any).fetch(
    await signedRequest('/v1/steer', new TextEncoder().encode(JSON.stringify(steerPayload()))),
    { ...steerEnv(object), WORKSPACE_AGENT: namespace },
    {},
  )

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { accepted: true, id: '6f1d1c1e-0000-4000-8000-000000000001' })
  // The object is addressed by the canonical name derived from backend-owned ids.
  assert.deepEqual(names, [`w:${WORKSPACE_ID}:a:${AGENT_ID}`])
  // The body reaches the object trimmed and unchanged: one copy, no re-shaping.
  assert.equal(object.calls.at(-1)?.method, 'acceptSteer')
  assert.deepEqual(object.calls.at(-1)?.input, steerPayload())
})

test('a refused steer is a 409 the backend can queue around', async () => {
  for (const [accept, expected] of [['stale', 'STALE_RUN'], ['not_active', 'NOT_ACTIVE']] as const) {
    const response = await postSteer(steerEnv(fakeAgentObject({ accept })), steerPayload())
    assert.equal(response.status, 409, accept)
    assert.deepEqual(await response.json(), { accepted: false, error: expected })
  }
})

test('a signature made for another path cannot be spent on the steer relay', async () => {
  const response = await postSteer(steerEnv(fakeAgentObject()), steerPayload(), { signedPath: '/v1/wake' })
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { accepted: false, error: 'INVALID_STEER_SIGNATURE' })
})

test('an unsigned or stale body is refused before it is parsed', async () => {
  const unsigned = new Request(`${WORKER_URL}/v1/steer`, {
    method: 'POST',
    body: JSON.stringify(steerPayload()),
    headers: { 'content-type': 'application/json' },
  })
  const response = await (worker as any).fetch(unsigned, steerEnv(fakeAgentObject()), {})
  assert.equal(response.status, 401)
})

test('a body naming another workspace is refused even with a valid signature', async () => {
  // The signature is for this deployment's workspace; the body claims another.
  // Signing proves who sent it, and it still is not a steer for this Worker.
  const response = await postSteer(steerEnv(fakeAgentObject()), steerPayload({ workspace_id: OTHER_WORKSPACE_ID }))
  assert.equal(response.status, 403)
  assert.deepEqual(await response.json(), { accepted: false, error: 'STEER_BINDING_MISMATCH' })
})

test('identity that cannot name a run is a 400, not a guess', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['no run id', steerPayload({ run_id: undefined })],
    ['a run id that is not a uuid', steerPayload({ run_id: 'run-1' })],
    ['no client message id', steerPayload({ client_message_id: '' })],
    ['no agent', steerPayload({ agent_id: undefined })],
  ]
  for (const [label, payload] of cases) {
    const response = await postSteer(steerEnv(fakeAgentObject()), payload)
    assert.equal(response.status, 400, label)
    assert.deepEqual(await response.json(), { accepted: false, error: 'INVALID_STEER_BODY' }, label)
  }
})

test('an empty draft and an oversized document are the owner\'s to fix', async () => {
  const empty = await postSteer(steerEnv(fakeAgentObject()), steerPayload({ content: '   ' }))
  assert.equal(empty.status, 400)
  assert.deepEqual(await empty.json(), { accepted: false, error: 'STEER_CONTENT_EMPTY' })

  const oversize = await postSteer(steerEnv(fakeAgentObject()), steerPayload({ content: 'x'.repeat(STEER_CONTENT_MAX_BYTES + 1) }))
  assert.equal(oversize.status, 413)
  assert.deepEqual(await oversize.json(), { accepted: false, error: 'STEER_CONTENT_TOO_LARGE' })
})

test('a deployment without the object answers 503 instead of accepting into nothing', async () => {
  const response = await postSteer(steerEnv(null), steerPayload())
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { accepted: false, error: 'STEER_NOT_CONFIGURED' })
})

test('GET is not a steer', async () => {
  const response = await (worker as any).fetch(
    new Request(`${WORKER_URL}/v1/steer`, { method: 'GET' }),
    steerEnv(fakeAgentObject()),
    {},
  )
  assert.equal(response.status, 405)
})

// ---------------------------------------------------------------------------
// The turn side: drain, journal, stop
// ---------------------------------------------------------------------------

test('a steer accepted mid-turn reaches the model at the first boundary', async () => {
  const backend = installMockBackend({ completions: [completionText('Checking the garage door now.')] })
  const object = fakeAgentObject({ steers: ['check the garage door too'] })
  let streamed = ''
  try {
    streamed = await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  // The intake opened before any paid work, and the drained input is in the very
  // first provider request — not in a later turn of its own.
  const opened = object.calls.findIndex((call) => call.method === 'openSteerTurn')
  const drained = object.calls.findIndex((call) => call.method === 'drainSteers')
  assert.ok(opened >= 0, 'the turn registered its intake')
  assert.ok(drained > opened, 'registration comes before anything can be accepted')
  assert.deepEqual(object.calls[opened].input, {
    workspace_id: WORKSPACE_ID,
    agent_id: AGENT_ID,
    conversation_id: CONVERSATION_ID,
    run_id: RUN_ID,
    lane: 'interactive',
  })
  assert.equal(backend.completions.length, 1)
  assert.match(backend.completions[0], /check the garage door too/)
  // Intake closed with the turn, and the wake reported the answer.
  assert.equal(object.calls.some((call) => call.method === 'closeSteerTurn'), true)
  assert.match(streamed, /"type":"complete"/)
})

test('a tool result this run already completed is replayed instead of paid for again', async () => {
  // A wake re-dispatched after a crash finds the finished call: the object answers
  // `cached`, the model gets what the tool answered, and the tool is not called a
  // second time.
  const key = await toolCallKey('list_devices', { limit: 5 })
  const backend = installMockBackend({
    completions: [completionToolCall('call_1', 'list_devices', { limit: 5 }), completionText('The garage door is offline.')],
  })
  const object = fakeAgentObject({
    claim: (input: any) => (input.key === key
      ? { action: 'cached', text: 'garage-door (offline), living-room-sensor (online)', is_error: false }
      : { action: 'execute' }),
  })
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  // No MCP tools/call was issued: the effect never ran again.
  assert.deepEqual(backend.toolCalls, [])
  // The recorded result is what the model was given for that call.
  assert.equal(backend.completions.length, 2)
  assert.match(backend.completions[1], /garage-door \(offline\)/)
  // The replay wrote nothing new: the fence it read is the fence it kept.
  assert.equal(object.calls.some((call) => call.method === 'recordToolOutcome'), false)
})

test('a fresh tool call is journaled around its effect, in order', async () => {
  const backend = installMockBackend({
    completions: [completionToolCall('call_1', 'list_devices', { limit: 5 }), completionText('Two devices are known.')],
  })
  const object = fakeAgentObject()
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  assert.deepEqual(backend.toolCalls, ['list_devices'])
  const intent = object.calls.findIndex((call) => call.method === 'claimToolEffect')
  const outcome = object.calls.findIndex((call) => call.method === 'recordToolOutcome')
  assert.ok(intent > 0 && outcome > intent, 'the claim is written before the outcome')
  assert.equal(object.calls[intent].input.call_id, 'call_1')
  assert.equal(object.calls[intent].input.tool, 'list_devices')
  // The call is classified here, so the object can tell a query from a write.
  assert.equal(object.calls[intent].input.effect, 'read')
  assert.equal(object.calls[intent].input.run_id, RUN_ID)
  assert.ok(String(object.calls[intent].input.attempt_id || '').length > 0)
  assert.equal(object.calls[outcome].input.is_error, false)
  assert.match(String(object.calls[outcome].input.text), /living-room-sensor/)
  // Progress is durable per assistant turn, so a recovered wake knows how far the
  // run actually got.
  assert.equal(object.calls.some((call) => call.method === 'recordRunProgress' && call.input.turns >= 1), true)
})

test('a write is refused when the object cannot confirm its journal', async () => {
  // The object answers `blocked`, which is what it does when the fence is
  // unreachable or the effect is ambiguous: the tool must not be called.
  const backend = installMockBackend({
    completions: [
      completionToolCall('call_1', 'manage_agent_monitors', { action: 'create' }),
      completionText('I could not record that, so nothing was created.'),
    ],
  })
  const object = fakeAgentObject({ claim: () => ({ action: 'blocked', reason: 'unavailable' }) })
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  // classify: a monitor write with an action is an effect, so the claim is asked
  // for a write and the refusal is what the model reads.
  const claimInput = object.calls.find((call) => call.method === 'claimToolEffect')?.input
  assert.equal(claimInput?.effect, 'write')
  assert.deepEqual(backend.toolCalls, [])
  assert.equal(backend.completions.length, 2)
  assert.match(backend.completions[1], /journal is unavailable/)
  assert.equal(object.calls.some((call) => call.method === 'recordToolOutcome'), false)
})

test('a run the owner already stopped is never re-executed', async () => {
  // The stop is durable, so a wake re-dispatched for that run reports the cancel
  // instead of spending the owner's key on the same answer again.
  const journal: RunJournal = {
    run_id: RUN_ID,
    conversation_id: CONVERSATION_ID,
    turns: 1,
    cancelled_at: Date.now() - 1_000,
    started_at: Date.now() - 60_000,
    updated_at: Date.now() - 1_000,
    calls: [],
  }
  const backend = installMockBackend({ completions: [completionText('this must never be asked for')] })
  const object = fakeAgentObject({ journal })
  let streamed = ''
  try {
    streamed = await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  // No provider request at all, no terminal report: the backend already settled
  // the run when the owner stopped it.
  assert.equal(backend.completions.length, 0)
  assert.deepEqual(backend.patches, [])
  assert.match(streamed, /"type":"complete"/)
  // Intake closed with the stop, and the stopped run's inputs went with it. The
  // journal marker was already durable, so it is not rewritten.
  assert.equal(object.calls.some((call) => call.method === 'cancelSteerTurn'), true)
  assert.equal(object.calls.some((call) => call.method === 'markRunCancelled'), false)
  // Nothing of the run executed on the way out.
  assert.equal(object.calls.some((call) => call.method === 'claimToolEffect'), false)
})

test('the builtin engine drains the same inbox and journals the same effects', async () => {
  // Both engines sit on the same two seams, so a deployment that falls back to the
  // builtin loop keeps the fence instead of silently losing it.
  const backend = installMockBackend({
    engine: 'builtin',
    completions: [completionToolCall('call_1', 'list_devices', { limit: 5 }), completionText('The garage door is offline.')],
  })
  const object = fakeAgentObject({ steers: ['check the garage door too'] })
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  assert.match(backend.completions[0], /check the garage door too/)
  assert.deepEqual(backend.toolCalls, ['list_devices'])
  const intent = object.calls.findIndex((call) => call.method === 'claimToolEffect')
  const outcome = object.calls.findIndex((call) => call.method === 'recordToolOutcome')
  assert.ok(intent > 0 && outcome > intent, 'the claim is written before the outcome')
  assert.equal(object.calls.some((call) => call.method === 'closeSteerTurn'), true)
})

test('a sub-agent\'s own tool call is fenced by this run\'s journal', async () => {
  // The child runs a nested loop over the parent's base tools. They are the same
  // journaled dispatch the parent uses, so a re-dispatched spawn whose task text
  // changed cannot make the child repeat a nested call the run already made: the
  // changed spawn is a new key, the nested call is not.
  const backend = installMockBackend({
    completions: [
      completionToolCall('call_spawn', 'spawn_subagent', { task: 'look up the device list again' }),
      completionToolCall('call_child', 'list_devices', { limit: 5 }),
      completionText('garage-door is offline.'),
      completionText('The sub-agent reports the garage door is offline.'),
    ],
  })
  const object = fakeAgentObject({
    claim: (input: any) => (input.tool === 'list_devices'
      ? { action: 'cached', text: 'garage-door (offline)', is_error: false }
      : { action: 'execute' }),
  })
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  // The nested call never reached MCP: it was answered from this run's journal.
  assert.deepEqual(backend.toolCalls, [])
  const claims = object.calls.filter((call) => call.method === 'claimToolEffect').map((call) => call.input)
  assert.equal(claims.find((input) => input.tool === 'list_devices')?.call_id, 'call_child')
  // One run, one namespace: the child's claim is addressed to the parent's run.
  assert.equal(claims.every((input) => input.run_id === RUN_ID), true)
  // The recorded answer is what the child's next request carries.
  assert.equal(backend.completions.length, 4)
  assert.match(backend.completions[2], /garage-door \(offline\)/)
})

test('a sub-agent cannot repeat an effect this run may already have made', async () => {
  // The recovery case: the spawn is published under a new key because its task
  // changed, so the nested call is the only fence left. It refuses, and the child
  // never reaches the tool.
  const backend = installMockBackend({
    completions: [
      completionToolCall('call_spawn', 'spawn_subagent', { task: 'check the devices once more' }),
      completionToolCall('call_child', 'list_devices', { limit: 5 }),
      completionText('It could not be confirmed.'),
      completionText('The list could not be confirmed.'),
    ],
  })
  const object = fakeAgentObject({
    claim: (input: any) => (input.tool === 'list_devices'
      ? { action: 'blocked', reason: 'ambiguous' }
      : { action: 'execute' }),
  })
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  assert.deepEqual(backend.toolCalls, [])
  assert.match(backend.completions[2], /may already have taken effect/)
})

// ---------------------------------------------------------------------------
// A steer must be delivered or refused — never accepted into nothing
// ---------------------------------------------------------------------------

test('a steer that arrives after the answer is refused, not accepted into nothing', async () => {
  // The owner types while the reply streams, but the relay lands between the last
  // model request and the report: the loop has no boundary left to drain at. The
  // intake has to be shut by then, or the backend is told the turn has the text
  // while no turn of this run will ever read it.
  let verdict: any = null
  let object: Record<string, any> | null = null
  const backend = installMockBackend({
    completions: [completionText('Hi! How can I help?')],
    beforeReport: async () => {
      verdict = await object!.acceptSteer(steerPayload())
    },
  })
  object = fakeAgentObject()
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  assert.equal(backend.completions.length, 1, 'the answer was one text turn: no further boundary exists')
  assert.deepEqual(verdict, { accepted: false, error: 'STALE_RUN' })
  assert.equal(object.calls.some((call) => call.method === 'closeSteerTurn'), true)
})

test('the builtin engine answers a steer that arrived while the reply was written', async () => {
  // pi polls its inbox after every completed turn and continues when something
  // arrived; a text answer is therefore only final if the inbox is still empty at
  // that poll. The builtin loop has to make the same decision, or the same steer
  // is answered on one engine and dropped on the other.
  const backend = installMockBackend({
    engine: 'builtin',
    completions: [completionText('Hi! How can I help?'), completionText('Two devices: garage-door is offline.')],
  })
  const object = fakeAgentObject({ lateSteers: ['ada device apa aja'] })
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  assert.equal(backend.completions.length, 2, 'the steer extends the turn instead of being dropped')
  assert.match(backend.completions[1], /ada device apa aja/)
  // The answer to the first message is part of the transcript the model reads,
  // so the steer is a correction to it and not a new thread with no history.
  assert.match(backend.completions[1], /Hi! How can I help\?/)
})

// ---------------------------------------------------------------------------
// Queue modes: how many accepted inputs one boundary delivers
// ---------------------------------------------------------------------------

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine}: one-at-a-time delivers the oldest steer and keeps the rest in the inbox`, async () => {
    // The library's default queue mode. Two corrections are accepted before the
    // turn starts; the first boundary takes the oldest and leaves the second
    // durable in the inbox for the boundary that answer opens — so the run makes
    // two model requests and never drops the second correction at intake close.
    const backend = installMockBackend({
      engine,
      completions: [completionText('The garage door is offline.'), completionText('The garage door is offline; the sensor is online.')],
    })
    const object = fakeAgentObject({ steers: ['check the garage door', 'check the sensor too'] })
    try {
      await runSignedWake(backend.env, object)
    } finally {
      backend.restore()
    }

    assert.equal(backend.completions.length, 2, 'one request per delivered steer')
    assert.doesNotMatch(backend.completions[0]!, /check the sensor too/, 'the second correction waited its turn')
    assert.match(backend.completions[0]!, /check the garage door/)
    assert.match(backend.completions[1]!, /check the sensor too/, 'and reached the model at the next boundary')
    assert.match(backend.completions[1]!, /check the garage door/, 'the first correction is still in the transcript')
    // Every drain asked for one item, which is what the object delivered.
    const limits = object.calls.filter((call) => call.method === 'drainSteers').map((call) => call.input?.limit)
    assert.ok(limits.length >= 2 && limits.every((limit) => limit === 1), `one item per boundary, got ${JSON.stringify(limits)}`)
    assert.equal(object.calls.some((call) => call.method === 'closeSteerTurn'), true, 'intake closed once nothing was left')
  })

  test(`${engine}: STEERING_MODE=all delivers every queued steer at the first boundary`, async () => {
    const backend = installMockBackend({
      engine,
      completions: [completionText('The garage door is offline and the sensor is online.')],
      env: { STEERING_MODE: 'all' },
    })
    const object = fakeAgentObject({ steers: ['check the garage door', 'check the sensor too'] })
    try {
      await runSignedWake(backend.env, object)
    } finally {
      backend.restore()
    }

    assert.equal(backend.completions.length, 1, 'both corrections were in front of the model at once')
    assert.match(backend.completions[0]!, /check the garage door/)
    assert.match(backend.completions[0]!, /check the sensor too/)
    const limits = object.calls.filter((call) => call.method === 'drainSteers').map((call) => call.input?.limit)
    assert.equal(limits[0], undefined, 'all mode leaves the object its own cap')
  })
}

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine}: a steer that misses the steering poll still continues the same run`, async () => {
    // Both engines ask the inbox twice before they stop: once where the next
    // request would be prepared, and once more (follow-up) where the turn would
    // otherwise end. A correction accepted between those two questions is answered
    // by the second one instead of being dropped at intake close.
    const backend = installMockBackend({
      engine,
      completions: [completionText('Hi! How can I help?'), completionText('Two devices: garage-door is offline.')],
    })
    const object = fakeAgentObject({ stagedSteers: ['ada device apa aja'], stagedFromDrain: 3 })
    try {
      await runSignedWake(backend.env, object)
    } finally {
      backend.restore()
    }

    const drains = object.calls.filter((call) => call.method === 'drainSteers')
    assert.ok(drains.length >= 3, `the turn asked the inbox at every boundary, got ${drains.length} polls`)
    assert.equal(backend.completions.length, 2, 'the late correction extended the run instead of landing in a new turn')
    assert.match(backend.completions[1], /ada device apa aja/)
    assert.match(backend.completions[1], /Hi! How can I help\?/, 'the answer so far is in the transcript it corrects')
    assert.equal(object.calls.some((call) => call.method === 'closeSteerTurn'), true)
  })
}

test('pi answers a steer that arrived while the reply was written', async () => {
  // Same case as the builtin one below, on the other engine: pi polls its steering
  // inbox after every completed turn and its follow-up inbox once the turn would
  // otherwise stop, so a text answer is only final if both are still empty.
  const backend = installMockBackend({
    completions: [completionText('Hi! How can I help?'), completionText('Two devices: garage-door is offline.')],
  })
  const object = fakeAgentObject({ lateSteers: ['ada device apa aja'] })
  try {
    await runSignedWake(backend.env, object)
  } finally {
    backend.restore()
  }

  assert.equal(backend.completions.length, 2, 'the steer extends the turn instead of being dropped')
  assert.match(backend.completions[1], /ada device apa aja/)
  assert.match(backend.completions[1], /Hi! How can I help\?/)
})

function hex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}
