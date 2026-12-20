/**
 * Per-step model response memoisation (docs/steer-and-durability.md §8).
 *
 * Covers: the request digest and its clock normalisation, the state bounds/TTL,
 * the object core's get/record/clear/delete methods, and the end-to-end replay
 * across two wakes of one run (no second provider request, no second MCP
 * effect, a successful terminal report) plus a changed prompt missing the cache.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import {
  MAX_MODEL_CACHE_BYTES,
  MAX_MODEL_CACHE_MESSAGE_BYTES,
  MAX_MODEL_CACHE_STEPS,
  RUN_MODEL_CACHE_TTL_MS,
  cacheableModelMessage,
  liveRunModelCache,
  modelMessageBytes,
  modelRequestDigest,
  normalizePromptClockForDigest,
  recordModelStepState,
  runModelCacheKey,
} from '../src/runtime/model-cache.ts'
import { RUN_JOURNAL_TTL_MS } from '../src/runtime/tool-journal.ts'
import { composeSystemPrompt } from '../src/pi/prompt.ts'
import {
  WorkspaceAgentObject,
  type ObjectScheduler,
  type ObjectStore,
  type ObjectTxn,
} from '../src/durable/object-core.ts'
import {
  RUN_ID,
  completionText,
  completionToolCall,
  installMockBackend,
  journalBackedObject,
  runWake,
} from './support/worker-harness.ts'

const NOW = 1_795_000_000_000
const WORKSPACE = '7492252c-72a3-4d68-befb-07da8484cc23'
const AGENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const NAME = `w:${WORKSPACE}:a:${AGENT}`
const TOOL_OUTPUT = 'living-room-sensor (online), garage-door (offline)'
const ANSWER = 'Two devices: living-room-sensor is online, garage-door is offline.'

const USAGE = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function assistantMessage(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'openrouter',
    model: 'openai/gpt-4o-mini',
    usage: USAGE,
    stopReason: 'stop',
    timestamp: 1,
    ...overrides,
  }
}

function promptAt(now: number, taskText = 'Watch the garage.'): string {
  return composeSystemPrompt({
    agentName: 'Ops',
    platformText: 'Use the tools you are granted.',
    skillsIndex: '# Skills\n- load_skill',
    taskText,
    timeZone: 'Asia/Jakarta',
    now,
  })
}

const TOOLS = [{
  name: 'list_devices',
  description: 'List the devices of this workspace.',
  inputSchema: {
    type: 'object',
    properties: { limit: { type: 'integer' } },
  },
}]

function transcript(prompt: string, steer?: string): Message[] {
  return [
    { role: 'system', content: prompt, timestamp: 1 },
    { role: 'user', content: 'check the garage', timestamp: 2 },
    ...(steer ? [{ role: 'user', content: steer, timestamp: 3 } as Message] : []),
  ]
}

const digestInput = (overrides: Partial<Parameters<typeof modelRequestDigest>[0]> = {}) => ({
  model: 'openai/gpt-4o-mini',
  protocol: 'openai',
  messages: transcript(promptAt(NOW)),
  tools: TOOLS,
  ...overrides,
})

// ---------------------------------------------------------------------------
// Digest: stability and sensitivity
// ---------------------------------------------------------------------------

test('the digest is stable across a clock change and changes with the request', async () => {
  const earlier = promptAt(NOW)
  const later = promptAt(NOW + 17 * 60_000)
  assert.notEqual(earlier, later, 'the system prompt really carries the current instant')
  assert.equal(normalizePromptClockForDigest(earlier), normalizePromptClockForDigest(later))
  assert.match(normalizePromptClockForDigest(earlier), /Now: <clock omitted from digest>/)
  // The rest of the clock block (zone and storage rules) stays in the digest.
  assert.match(normalizePromptClockForDigest(earlier), /The owner's timezone is Asia\/Jakarta\./)

  const base = await modelRequestDigest(digestInput())
  assert.match(base, /^[0-9a-f]{64}$/)
  assert.equal(await modelRequestDigest(digestInput({ messages: transcript(later) })), base, 'same request, later clock')

  // Prompt text (outside the clock), messages, steer, tools, model and protocol
  // all change the digest.
  const changedPrompt = await modelRequestDigest(digestInput({ messages: transcript(promptAt(NOW, 'Watch the pump instead.')) }))
  assert.notEqual(changedPrompt, base, 'changed system prompt')
  const changedUser = await modelRequestDigest(digestInput({
    messages: [{ role: 'system', content: earlier, timestamp: 1 }, { role: 'user', content: 'check the pump', timestamp: 2 }],
  }))
  assert.notEqual(changedUser, base, 'changed user message')
  const withSteer = await modelRequestDigest(digestInput({ messages: transcript(earlier, 'check the garage door, not the pump') }))
  assert.notEqual(withSteer, base, 'a drained steer changes the transcript')
  const changedModel = await modelRequestDigest(digestInput({ model: 'openai/gpt-4o' }))
  assert.notEqual(changedModel, base, 'changed model id')
  const changedProtocol = await modelRequestDigest(digestInput({ protocol: 'anthropic' }))
  assert.notEqual(changedProtocol, base, 'changed protocol')
  const changedDescription = await modelRequestDigest(digestInput({
    tools: [{ ...TOOLS[0], description: 'Something else.' }],
  }))
  assert.notEqual(changedDescription, base, 'changed tool description')
  const changedSchema = await modelRequestDigest(digestInput({
    tools: [{ ...TOOLS[0], inputSchema: { type: 'object', properties: { limit: { type: 'string' } } } }],
  }))
  assert.notEqual(changedSchema, base, 'changed tool schema')
  const renamedTool = await modelRequestDigest(digestInput({
    tools: [{ ...TOOLS[0], name: 'list_other_devices' }],
  }))
  assert.notEqual(renamedTool, base, 'changed tool name')
  const extraTool = await modelRequestDigest(digestInput({
    tools: [...TOOLS, { name: 'read_sensor', description: 'Read one sensor.', inputSchema: { type: 'object' } }],
  }))
  assert.notEqual(extraTool, base, 'an extra offered tool')

  // Canonical JSON: schema key order does not matter.
  const reordered = await modelRequestDigest(digestInput({
    tools: [{
      ...TOOLS[0],
      inputSchema: { properties: { limit: { type: 'integer' } }, type: 'object' },
    }],
  }))
  assert.equal(reordered, base, 'schema object key order is canonicalised')
})

test('the digest ignores non-semantic bookkeeping and provider call ids', async () => {
  const prompt = promptAt(NOW)
  const withCall = (id: string, timestamp: number, usage = USAGE): Message[] => [
    { role: 'system', content: prompt, timestamp },
    { role: 'user', content: 'check the garage', timestamp },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id, name: 'list_devices', arguments: { limit: 5 } }],
      api: 'openai-completions',
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      usage,
      stopReason: 'toolUse',
      timestamp,
    },
    {
      role: 'toolResult',
      toolCallId: id,
      toolName: 'list_devices',
      content: [{ type: 'text', text: TOOL_OUTPUT }],
      details: { journal: id },
      isError: false,
      timestamp,
    },
  ]
  const first = await modelRequestDigest(digestInput({ messages: withCall('call_a', 1) }))
  const second = await modelRequestDigest(digestInput({
    messages: withCall('call_b', 999, { ...USAGE, input: 999, output: 123 }),
  }))
  assert.equal(second, first, 'timestamps, usage, details and call ids are not part of the request identity')
})

// ---------------------------------------------------------------------------
// State helpers: TTL and bounds
// ---------------------------------------------------------------------------

test('the state helpers enforce TTL, duplicate skip, step/byte bounds', () => {
  assert.equal(RUN_MODEL_CACHE_TTL_MS, RUN_JOURNAL_TTL_MS)
  assert.equal(liveRunModelCache(null, NOW), null)
  assert.equal(liveRunModelCache(undefined, NOW), null)

  const first = recordModelStepState(null, RUN_ID, { digest: 'd1', message: assistantMessage('one') }, NOW)
  assert.ok(first)
  assert.equal(first.run_id, RUN_ID)
  assert.equal(first.created_at, NOW)
  assert.equal(first.steps.length, 1)
  assert.equal(runModelCacheKey(RUN_ID), `run_model_cache_v1:run:${RUN_ID}`)

  // A duplicate digest is not stored twice; nothing is written for it.
  assert.equal(recordModelStepState(first, RUN_ID, { digest: 'd1', message: assistantMessage('one') }, NOW + 1), null)

  // TTL: expired state is gone and a new step starts a fresh state.
  assert.deepEqual(liveRunModelCache(first, NOW + RUN_MODEL_CACHE_TTL_MS), first)
  assert.equal(liveRunModelCache(first, NOW + RUN_MODEL_CACHE_TTL_MS + 1), null)
  const refreshed = recordModelStepState(first, RUN_ID, { digest: 'd2', message: assistantMessage('two') }, NOW + RUN_MODEL_CACHE_TTL_MS + 1)
  assert.ok(refreshed)
  assert.equal(refreshed.created_at, NOW + RUN_MODEL_CACHE_TTL_MS + 1)
  assert.deepEqual(refreshed.steps.map((step) => step.digest), ['d2'])

  // Step bound: 16 steps fit, the 17th is refused rather than evicting an earlier one.
  let bounded: ReturnType<typeof recordModelStepState> = null
  for (let index = 0; index < MAX_MODEL_CACHE_STEPS; index += 1) {
    bounded = recordModelStepState(bounded, RUN_ID, { digest: `step-${index}`, message: assistantMessage(`reply ${index}`) }, NOW)
    assert.ok(bounded)
  }
  if (!bounded) throw new Error('the bounded state was not built')
  assert.equal((bounded as { steps: unknown[] }).steps.length, 16)
  assert.equal(recordModelStepState(bounded, RUN_ID, { digest: 'step-16', message: assistantMessage('reply 16') }, NOW), null)

  // Per-message bound: over 32 KiB of JSON is skipped, never truncated.
  const oversized = assistantMessage('x'.repeat(MAX_MODEL_CACHE_MESSAGE_BYTES + 1024))
  assert.ok(modelMessageBytes(oversized) > MAX_MODEL_CACHE_MESSAGE_BYTES)
  assert.equal(cacheableModelMessage(oversized), false)
  assert.equal(recordModelStepState(null, RUN_ID, { digest: 'big', message: oversized }, NOW), null)

  // Total state bound keeps the value under the object's 128 KiB cap.
  const large = (index: number) => assistantMessage(`m${index}:${'y'.repeat(30 * 1024)}`, { timestamp: index })
  let total: ReturnType<typeof recordModelStepState> = null
  for (let index = 0; index < 4; index += 1) {
    const next = recordModelStepState(total, RUN_ID, { digest: `large-${index}`, message: large(index) }, NOW)
    if (next) total = next
  }
  assert.ok(total)
  assert.equal(total.steps.length, 3, 'the fourth 30 KiB step would push the value past the total bound')
  assert.ok(modelMessageBytes(total) <= MAX_MODEL_CACHE_BYTES)
})

// ---------------------------------------------------------------------------
// Object core: get / record / clear / delete with the journal
// ---------------------------------------------------------------------------

class MemoryStore implements ObjectStore {
  readonly values = new Map<string, unknown>()

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.has(key) ? structuredClone(this.values.get(key)) as T : undefined
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, structuredClone(value))
  }

  async transaction<T>(fn: (txn: ObjectTxn) => Promise<T>): Promise<T> {
    return await fn({
      get: (key) => this.get(key),
      put: (key, value) => this.put(key, value),
      delete: async (key) => this.values.delete(key),
    })
  }
}

const NOOP_SCHEDULER: ObjectScheduler = {
  async list() { return [] },
  async set() { return null },
  async every() { return null },
  async cancel() { return false },
}

function objectCore(clock: { now: number }) {
  const storage = new MemoryStore()
  const core = new WorkspaceAgentObject({
    storage,
    scheduler: NOOP_SCHEDULER,
    start: async () => {},
    name: () => NAME,
    fetchJson: async () => null,
    now: () => clock.now,
  })
  return { core, storage }
}

test('the object core records, reads, expires, clears and deletes a run model cache', async () => {
  const clock = { now: NOW }
  const { core, storage } = objectCore(clock)

  assert.equal(await core.getRunModelCache({ run_id: RUN_ID }), null)
  await core.recordRunModelStep({ run_id: RUN_ID, digest: 'd1', message: assistantMessage('first') })
  await core.recordRunModelStep({ run_id: RUN_ID, digest: 'd1', message: assistantMessage('first') })
  await core.recordRunModelStep({ run_id: RUN_ID, digest: 'd2', message: assistantMessage('second') })

  const stored = await core.getRunModelCache({ run_id: RUN_ID })
  assert.equal(stored?.run_id, RUN_ID)
  assert.deepEqual(stored?.steps.map((step) => step.digest), ['d1', 'd2'])
  const firstBlock = stored?.steps[0].message.content[0]
  assert.equal(firstBlock?.type === 'text' ? firstBlock.text : '', 'first')
  assert.equal(await core.getRunModelCache({ run_id: 'another-run' }), null)
  assert.equal(storage.values.has(runModelCacheKey(RUN_ID)), true)

  // Expired state reads as missing.
  clock.now = NOW + RUN_MODEL_CACHE_TTL_MS + 1
  assert.equal(await core.getRunModelCache({ run_id: RUN_ID }), null)
  clock.now = NOW

  // Explicit clear drops the value.
  await core.clearRunModelCache({ run_id: RUN_ID })
  assert.equal(await core.getRunModelCache({ run_id: RUN_ID }), null)
  assert.equal(storage.values.has(runModelCacheKey(RUN_ID)), false)

  // Deleting the run's journal also drops its memoised model steps.
  await core.recordRunModelStep({ run_id: RUN_ID, digest: 'd3', message: assistantMessage('third') })
  await core.deleteRunJournal({ run_id: RUN_ID })
  assert.equal(await core.getRunModelCache({ run_id: RUN_ID }), null)

  // A journal sweep drops an expired run's cache key with its journal.
  await core.recordRunProgress({ run_id: RUN_ID, turns: 1 })
  await core.recordRunModelStep({ run_id: RUN_ID, digest: 'old', message: assistantMessage('old') })
  clock.now = NOW + RUN_MODEL_CACHE_TTL_MS + 1
  await core.recordRunProgress({ run_id: 'sweeper-run', turns: 1 })
  assert.equal(storage.values.has(runModelCacheKey(RUN_ID)), false)
})

// ---------------------------------------------------------------------------
// End-to-end: a re-dispatched wake replays cached steps and journal outcomes
// ---------------------------------------------------------------------------

test('a re-dispatched wake replays cached model steps and journal tool results without the provider', async () => {
  const backend = installMockBackend({
    completions: [
      completionToolCall('call_list_1', 'list_devices', { limit: 5 }, 'Checking the device list first.'),
      completionText(ANSWER),
    ],
    toolOutput: TOOL_OUTPUT,
  })
  const object = journalBackedObject({ modelCache: true })
  try {
    const first = await runWake({ ...backend.env, WORKSPACE_AGENT: object.namespace })
    assert.ok(first.includes('"type":"complete"'))
    assert.equal(backend.completions.length, 2, 'the first wake ran both model steps')
    assert.deepEqual(backend.toolCalls, ['list_devices'], 'the tool effect ran once')
    assert.equal(backend.patches.length, 1)
    assert.equal(backend.patches[0].body.status, 'succeeded')

    const cached = object.store.get(`run_model_cache_v1:run:${RUN_ID}`) as { steps?: Array<{ digest: string }> }
    assert.equal(cached?.steps?.length, 2, 'both assistant steps were recorded')

    // Same run re-dispatched: both model steps come from the cache, the tool
    // call is answered from the journal, and the run still reports its answer.
    const second = await runWake({ ...backend.env, WORKSPACE_AGENT: object.namespace })
    assert.ok(second.includes('"type":"complete"'))
    assert.equal(backend.completions.length, 2, 'the re-dispatched wake made no provider request')
    assert.deepEqual(backend.toolCalls, ['list_devices'], 'no second MCP effect')
    assert.equal(backend.patches.length, 2)
    assert.equal(backend.patches[1].body.status, 'succeeded')
    assert.equal(backend.patches[1].body.content, ANSWER, 'the cached answer is reported')

    assert.equal(object.calls.filter((call) => call.method === 'getRunModelCache').length, 2)
    assert.equal(object.calls.filter((call) => call.method === 'recordRunModelStep').length, 2, 'no duplicate recording on replay')
  } finally {
    backend.restore()
  }
})

test('a changed prompt misses the cache while the journal still answers the tool call', async () => {
  const object = journalBackedObject({ modelCache: true })
  const first = installMockBackend({
    completions: [
      completionToolCall('call_list_1', 'list_devices', { limit: 5 }),
      completionText(ANSWER),
    ],
    toolOutput: TOOL_OUTPUT,
  })
  let env: Record<string, any>
  try {
    await runWake({ ...first.env, WORKSPACE_AGENT: object.namespace })
    assert.equal(first.completions.length, 2)
    assert.deepEqual(first.toolCalls, ['list_devices'])
    env = { ...first.env }
  } finally {
    first.restore()
  }

  const second = installMockBackend({
    completions: [
      completionToolCall('call_list_2', 'list_devices', { limit: 5 }),
      completionText('Garage door is offline.'),
    ],
    toolOutput: TOOL_OUTPUT,
  })
  try {
    // The backend sends a different task prompt for this claim: the system
    // prompt is part of every step's digest, so no cached step can match.
    const mocked = globalThis.fetch
    globalThis.fetch = async (input: any, init: any = {}) => {
      const url = typeof input === 'string' ? input : String(input?.url || input)
      const response = await mocked(input, init)
      if (/\/inbox\/\d+\/claim$/.test(url) && response.ok) {
        const body = await response.clone().json()
        body.data.task_prompt = 'Answer with a different set of instructions.'
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return response
    }
    try {
      await runWake({ ...env, WORKSPACE_AGENT: object.namespace })
    } finally {
      globalThis.fetch = mocked
    }

    assert.equal(second.completions.length, 2, 'a changed prompt calls the provider for every step')
    assert.deepEqual(second.toolCalls, [], 'the unchanged tool call is still answered from the journal')
    assert.equal(second.patches.length, 1)
    assert.equal(second.patches[0].body.status, 'succeeded')
    assert.equal(second.patches[0].body.content, 'Garage door is offline.')
  } finally {
    second.restore()
  }
})
