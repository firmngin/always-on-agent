/**
 * What the wake stream carries besides the answer text.
 *
 * The dashboard draws the turn it is watching from these events alone, so both
 * engines must report the same three things in the same shapes:
 *   - `thinking.start` / `thinking.stop` for the model's reasoning,
 *   - `tool.call` / `tool.result` for what it did,
 *   - one `usage` event per model answer, for tokens/second.
 * A provider that reports no reasoning or no token counts emits neither: an empty
 * or invented block is worse than a missing one.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { UsageObserverInput } from '../src/index.ts'
import {
  AGENT_ID,
  CONVERSATION_ID,
  MODEL_BASE,
  RUN_ID,
  WORKSPACE_ID,
  completionReasoningText,
  completionText,
  completionToolCall,
  completionToolCalls,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'

const ANSWER = 'Both sensors are online.'
const REASONING = 'The device list is what answers this, so read it first.'

function eventTypes(events: Array<{ type: string }>): string[] {
  return events.map((event) => event.type)
}

test('the stream carries the reasoning block with its own duration', async () => {
  const mock = installMockBackend({
    completions: [completionReasoningText(REASONING, ANSWER, { prompt: 120, completion: 40 })],
  })
  try {
    await runWake(mock.env)

    const types = eventTypes(mock.events)
    assert.ok(types.includes('thinking.start'), `reasoning opens`)
    assert.ok(types.includes('thinking.stop'), `reasoning closes`)
    assert.ok(
      types.indexOf('thinking.start') < types.indexOf('thinking.stop'),
      `the block closes after it opens`,
    )

    const stop = mock.events.find((event) => event.type === 'thinking.stop')!
    const payload = JSON.parse(stop.content) as { duration_ms?: number, content?: string }
    assert.equal(payload.content, REASONING, `the reasoning text travels with the stop`)
    assert.equal(typeof payload.duration_ms, 'number', `the block reports how long it ran`)

    // The block also fills in while the model reasons: without these, the
    // dashboard shows an empty "Thinking" row until the phase ends.
    const deltas = mock.events.filter((event) => event.type === 'thinking.delta')
    assert.ok(deltas.length >= 1, `reasoning streams`)
    assert.equal(
      deltas.map((event) => event.content).join(''),
      REASONING,
      `the deltas are the reasoning, and reading them in order rebuilds it`,
    )
    assert.ok(
      types.lastIndexOf('thinking.delta') < types.indexOf('thinking.stop'),
      `the stop closes the block, so it comes last`,
    )

    // Reasoning is not answer text: the reply the owner reads stays clean.
    assert.equal(mock.events.find((event) => event.type === 'message.final')!.content, ANSWER)
    assert.equal(
      mock.events.filter((event) => event.type === 'delta').map((event) => event.content).join(''),
      ANSWER,
      `only the answer streams as delta`,
    )
  } finally {
    mock.restore()
  }
})

test('the stream carries token counts and the generation window', async () => {
  const mock = installMockBackend({
    completions: [completionText(ANSWER)],
    claimUsage: { prompt: 900, completion: 45 },
  })
  try {
    await runWake(mock.env)

    const usageEvents = mock.events.filter((event) => event.type === 'usage')
    assert.equal(usageEvents.length, 1, `one usage event for the one answer`)
    const usage = JSON.parse(usageEvents[0]!.content) as {
      prompt_tokens?: number
      completion_tokens?: number
      duration_ms?: number
    }
    // The provider's own counts, not an estimate made from the text.
    assert.equal(usage.prompt_tokens, 900)
    assert.equal(usage.completion_tokens, 45)
    assert.equal(typeof usage.duration_ms, 'number')
    assert.ok(Number(usage.duration_ms) >= 0)

    // It lands before the terminal report, so a live reader can divide during
    // the turn instead of only after it.
    const types = eventTypes(mock.events)
    assert.ok(types.indexOf('usage') < types.indexOf('message.final'))
  } finally {
    mock.restore()
  }
})

test('a bound analytics observer receives one record per usage event with the assigned seq', async () => {
  const calls: UsageObserverInput[] = []
  const mock = installMockBackend({
    completions: [completionText(ANSWER)],
    claimUsage: { prompt: 900, completion: 45 },
    env: {
      ANALYTICS: {
        recordUsage(input: UsageObserverInput) {
          calls.push(input)
        },
      },
    },
  })
  try {
    await runWake(mock.env)
    const usageEvent = mock.events.find((event) => event.type === 'usage')!
    assert.equal(calls.length, 1, 'one completed model answer records one usage row')
    assert.deepEqual(calls[0], {
      ts: calls[0]!.ts,
      run_id: RUN_ID,
      seq: usageEvent.seq,
      conversation_id: CONVERSATION_ID,
      workspace_id: WORKSPACE_ID,
      agent_id: AGENT_ID,
      agent_name: '',
      model: 'openai/gpt-4o-mini',
      prompt_tokens: 900,
      completion_tokens: 45,
      duration_ms: calls[0]!.duration_ms,
    })
    assert.equal(typeof calls[0]!.ts, 'number')
    assert.ok(calls[0]!.ts > 0)
    assert.equal(typeof calls[0]!.duration_ms, 'number')
  } finally {
    mock.restore()
  }
})

test('a throwing analytics observer never breaks the turn', async () => {
  const mock = installMockBackend({
    completions: [completionText(ANSWER)],
    claimUsage: { prompt: 900, completion: 45 },
    env: {
      ANALYTICS: {
        recordUsage() {
          throw new Error('analytics disk full')
        },
      },
    },
  })
  try {
    await runWake(mock.env)
    assert.ok(mock.events.some((event) => event.type === 'usage'), 'the usage event still reaches the stream')
    assert.equal(mock.events.find((event) => event.type === 'message.final')!.content, ANSWER)
    assert.equal(mock.patches.at(-1)!.body.status, 'succeeded', 'the run reports success despite the observer failure')
  } finally {
    mock.restore()
  }
})

test('a provider that reports no counts emits no usage event', async () => {
  const mock = installMockBackend({ completions: [completionText(ANSWER)] })
  try {
    await runWake(mock.env)
    assert.deepEqual(
      mock.events.filter((event) => event.type === 'usage'),
      [],
      `zeroed counts are not a measurement`,
    )
    assert.deepEqual(
      mock.events.filter((event) => event.type.startsWith('thinking')),
      [],
      `a provider that does not reason has no reasoning block`,
    )
  } finally {
    mock.restore()
  }
})

// ---------------------------------------------------------------------------
// v2: the loop step, the arguments as they are written, the running call, and
// the call that each result answers.
// ---------------------------------------------------------------------------

/** The payloads of one event type, in the order the runtime reported them. */
function payloads<T = Record<string, any>>(events: Array<{ type: string, content: string }>, type: string): T[] {
  return events.filter((event) => event.type === type).map((event) => JSON.parse(event.content) as T)
}

test('every model request is one numbered step that opens and closes', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCalls([{ id: 'call_1', name: 'list_devices', args: { limit: 5 } }]),
      completionText(ANSWER),
    ],
  })
  try {
    await runWake(mock.env)
    const starts = payloads(mock.events, 'step.start')
    const ends = payloads(mock.events, 'step.end')
    assert.deepEqual(starts, [
      { step: 1, max_steps: 8 },
      { step: 2, max_steps: 8 },
    ], 'one step per model request, numbered from 1, with the ceiling the turn was given')
    assert.deepEqual(ends, [
      { step: 1, tool_calls: 1 },
      { step: 2, tool_calls: 0 },
    ], 'a step closes once its tool results are in, counting the calls it asked for')

    const types = eventTypes(mock.events)
    // The step opens before its request streams and closes after its results.
    assert.ok(types.indexOf('step.start') < types.indexOf('delta'))
    assert.ok(types.indexOf('tool.result') < types.indexOf('step.end'))
    assert.ok(types.indexOf('step.end') < types.lastIndexOf('step.start'))
    assert.ok(types.lastIndexOf('step.start') < types.indexOf('message.final'))
  } finally {
    mock.restore()
  }
})

test('the tool call\'s arguments stream while the model writes them', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_args', 'list_devices', { limit: 5, note: 'a longer argument value' }),
      completionText(ANSWER),
    ],
  })
  try {
    await runWake(mock.env)

    const deltas = payloads<{ id: string, name: string, arguments_delta: string }>(mock.events, 'tool.call.delta')
    assert.ok(deltas.length >= 1, 'the arguments were reported while the call was being written')
    assert.ok(
      deltas.every((delta) => delta.id === 'call_args' && delta.name === 'list_devices'),
      'every chunk names the call it belongs to',
    )
    assert.equal(
      deltas.map((delta) => delta.arguments_delta).join(''),
      JSON.stringify({ limit: 5, note: 'a longer argument value' }),
      'reading the chunks in order rebuilds exactly the JSON the model wrote',
    )
    // The whole call follows, under the same id, in the same step.
    const call = payloads<{ id: string, arguments: Record<string, unknown>, step: number }>(mock.events, 'tool.call')[0]!
    assert.equal(call.id, 'call_args')
    assert.deepEqual(call.arguments, { limit: 5, note: 'a longer argument value' })
    assert.equal(call.step, 1)
    // And the result answers that id, with how long the call took.
    const result = payloads<{ id: string, duration_ms: number, summary?: string }>(mock.events, 'tool.result')[0]!
    assert.equal(result.id, 'call_args')
    assert.equal(typeof result.duration_ms, 'number')
    assert.ok(result.duration_ms >= 0)
  } finally {
    mock.restore()
  }
})

test('a call written one fragment at a time is batched, not reported per byte', async () => {
  // Twenty argument fragments: the runtime batches them instead of putting one
  // event on the event budget per fragment.
  const args = { limit: 5, note: 'streamed in many small fragments, one char at a time' }
  const raw = JSON.stringify(args)
  const frames = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_fragments', function: { name: 'list_devices', arguments: '' } }] } }] },
    ...[...raw].map((character) => ({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: character } }] } }] })),
  ]
  const stream = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`
  const mock = installMockBackend({ completions: [stream, completionText(ANSWER)] })
  try {
    await runWake(mock.env)
    const deltas = payloads<{ arguments_delta: string }>(mock.events, 'tool.call.delta')
    assert.ok(deltas.length < [...raw].length / 2, `expected batched chunks, got ${deltas.length} for ${raw.length} fragments`)
    assert.equal(deltas.map((delta) => delta.arguments_delta).join(''), raw, 'nothing was lost in the batching')
  } finally {
    mock.restore()
  }
})

test('an MCP progress notification becomes the running call\'s progress text', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCalls([{ id: 'call_slow', name: 'list_devices', args: { limit: 5 } }]),
      completionText(ANSWER),
    ],
    // Two notifications: the second lands inside the throttle window, so the
    // runtime keeps the latest and sends it before the result.
    mcpProgress: ['reading the device table', 'still reading (2/2)'],
  })
  try {
    await runWake(mock.env)
    const progress = payloads<{ id: string, name: string, text: string }>(mock.events, 'tool.progress')
    assert.ok(progress.length >= 1, 'the server\'s own progress reached the stream')
    assert.ok(progress.length <= 2, `throttled to at most ~4/s, got ${progress.length}`)
    assert.equal(progress[0]!.id, 'call_slow')
    assert.equal(progress[0]!.name, 'list_devices')
    assert.equal(progress[progress.length - 1]!.text, 'still reading (2/2)', 'the latest text is what a reader sees')
    const types = eventTypes(mock.events)
    assert.ok(types.indexOf('tool.call') < types.indexOf('tool.progress'), 'progress belongs to a call already announced')
    assert.ok(types.indexOf('tool.progress') < types.indexOf('tool.result'), 'and it stops when the call answers')
  } finally {
    mock.restore()
  }
})

test('pi: a sub-agent reports its activity as the progress of the spawn call', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCalls([{ id: 'call_spawn', name: 'spawn_subagent', args: { task: 'Report the living room temperature.' } }]),
      completionToolCall('call_child', 'list_devices', { limit: 5 }),
      completionText('living room is 21 C'),
      completionText(ANSWER),
    ],
    toolOutput: 'living-room-sensor (online)',
  })
  try {
    await runWake(mock.env)
    const progress = payloads<{ id: string, name: string, text: string }>(mock.events, 'tool.progress')
    assert.ok(progress.length >= 1, 'the spawn call said what the child was doing')
    assert.ok(progress.every((entry) => entry.id === 'call_spawn' && entry.name === 'spawn_subagent'))
    assert.ok(
      progress.some((entry) => entry.text === 'calling list_devices'),
      `the child's tool call is the parent's progress, got ${JSON.stringify(progress.map((entry) => entry.text))}`,
    )
    assert.ok(progress.some((entry) => entry.text === 'writing answer'), 'so is the child writing its answer')
  } finally {
    mock.restore()
  }
})

/** One Anthropic Messages SSE body: a tool_use block whose arguments arrive in fragments. */
function anthropicToolCall(id: string, name: string, args: Record<string, unknown>): string {
  const raw = JSON.stringify(args)
  const half = Math.floor(raw.length / 2)
  const frames = [
    { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: raw.slice(0, half) } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: raw.slice(half) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ]
  return `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}`
}

test('an Anthropic-style stream reports the tool call the same way', async () => {
  const mock = installMockBackend({
    // The Anthropic wire protocol on the harness's own provider origin, so the
    // mocked model answers it.
    claimProvider: 'claude-compatible',
    claimBase: MODEL_BASE,
    env: {
      MODEL_PROVIDER: 'claude-compatible',
      MODEL_BASE_URL: MODEL_BASE,
      PROVIDER_MODEL_API_KEY: 'test-deployed-key',
    },
    completions: [
      anthropicToolCall('toolu_parity_1', 'list_devices', { limit: 5 }),
      // The answer after the tool result, on the same wire protocol.
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Both sensors are online."}}\n\ndata: {"type":"message_stop"}\n\n',
    ],
  })
  try {
    await runWake(mock.env)

    const deltas = payloads<{ id: string, name: string, arguments_delta: string }>(mock.events, 'tool.call.delta')
    assert.ok(deltas.length >= 1, 'the Anthropic adapter streams the arguments too')
    assert.ok(deltas.every((delta) => delta.id === 'toolu_parity_1' && delta.name === 'list_devices'))
    assert.equal(deltas.map((delta) => delta.arguments_delta).join(''), '{"limit":5}')
    assert.deepEqual(
      payloads<{ id: string, arguments: Record<string, unknown> }>(mock.events, 'tool.call').map((call) => [call.id, call.arguments]),
      [['toolu_parity_1', { limit: 5 }]],
    )
    assert.equal(payloads<{ id: string }>(mock.events, 'tool.result')[0]!.id, 'toolu_parity_1')
    assert.equal(mock.events.find((event) => event.type === 'message.final')!.content, 'Both sensors are online.')
  } finally {
    mock.restore()
  }
})
