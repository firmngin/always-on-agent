/**
 * Independent work overlaps.
 *
 * A model that asks for two lookups in one response, or spawns two sub-agents,
 * is stating that the two do not depend on each other. Running them one after the
 * other makes the owner wait for the sum instead of the slowest, which is what a
 * "chat" that answers in one second and a "chat" that answers in six feel like.
 *
 * What must NOT change: every call is still fenced by the run journal before its
 * effect (per call, so two calls are two fenced calls), every answer still arrives
 * in the order the model asked, and the cap (`TOOL_CONCURRENCY`) still bounds the
 * burst. These tests measure the wall clock, because that is the only thing that
 * tells serial from concurrent.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { MCP_URL } from './support/worker-harness.ts'
import {
  completionText,
  completionToolCalls,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** One MCP tool call is slow enough for serial and concurrent to be measurable. */
const TOOL_DELAY_MS = 120
const MONITOR_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
const ANSWER = 'Both rooms are warm.'

/** When one `tools/call` was in flight, so overlap is a fact rather than a guess. */
interface Window { start: number, end: number }

/**
 * Slows the workspace MCP server's `tools/call` without touching the harness: a
 * wrapper around the mocked `fetch` that sleeps on that one shape and records when
 * each call was in flight. Two calls overlapped when the second started before the
 * first ended — that is the observation, not the total turn time.
 */
function slowToolCalls(mock: { restore: () => void }, delayMs = TOOL_DELAY_MS): { release: () => void, windows: Window[] } {
  const mocked = globalThis.fetch
  const windows: Window[] = []
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || input)
    const body = typeof init?.body === 'string' ? init.body : ''
    const slow = url.startsWith(MCP_URL) && body.includes('"tools/call"')
    const window: Window = { start: Date.now(), end: 0 }
    if (slow) windows.push(window)
    if (slow) await sleep(delayMs)
    const response = await mocked(input, init)
    window.end = Date.now()
    return response
  }) as typeof globalThis.fetch
  return {
    windows,
    release: () => {
      globalThis.fetch = mocked
    },
  }
}

/** The tool events the runtime batched to the backend, in the order it sent them. */
function toolResults(mock: { events: Array<{ type: string, content: string }> }): Array<{ name: string, summary?: string, error?: string }> {
  return mock.events
    .filter((entry) => entry.type === 'tool.result')
    .map((entry) => JSON.parse(entry.content) as { name: string, summary?: string, error?: string })
}

/** The two calls a model emits when it asks for two independent lookups. */
function twoLookups() {
  return completionToolCalls([
    { id: 'call_living', name: 'list_devices', args: { limit: 5 } },
    { id: 'call_garage', name: 'list_devices', args: { limit: 9 } },
  ])
}

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine}: two independent tool calls in one step overlap`, async () => {
    const mock = installMockBackend({
      engine,
      completions: [twoLookups(), completionText(ANSWER)],
      toolOutput: 'living-room-sensor (online)',
    })
    const slow = slowToolCalls(mock)
    try {
      const stream = await runWake(mock.env)

      assert.match(stream, /"type":"complete"/)
      assert.deepEqual(mock.toolCalls, ['list_devices', 'list_devices'], 'both calls ran, once each')
      assert.equal(slow.windows.length, 2, 'the tool saw both calls')
      // Concurrency is the fact that the second call began before the first ended.
      assert.ok(slow.windows[1].start < slow.windows[0].end, 'the two calls did not overlap')
      assert.equal(mock.patches[0].body.status, 'succeeded')
    } finally {
      slow.release()
      mock.restore()
    }
  })

  test(`${engine}: both answers arrive, in the order the model asked`, async () => {
    const mock = installMockBackend({
      engine,
      completions: [twoLookups(), completionText(ANSWER)],
      toolOutput: 'garage-door (offline)',
    })
    try {
      await runWake(mock.env)
      const results = toolResults(mock)
      assert.equal(results.length, 2, 'one result per call')
      assert.deepEqual(results.map((result) => result.name), ['list_devices', 'list_devices'])
      assert.ok(results.every((result) => result.summary?.includes('garage-door')), 'both read the tool')
      // The next request carries both tool results, in call order.
      const nextRequest = JSON.parse(mock.completions[1] || '{}') as { messages?: Array<{ role: string, tool_call_id?: string }> }
      const toolMessages = (nextRequest.messages || []).filter((message) => message.role === 'tool')
      assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ['call_living', 'call_garage'])
    } finally {
      mock.restore()
    }
  })

  test(`${engine}: TOOL_CONCURRENCY caps the burst`, async () => {
    const mock = installMockBackend({
      engine,
      completions: [twoLookups(), completionText(ANSWER)],
      toolOutput: 'living-room-sensor (online)',
      env: { TOOL_CONCURRENCY: '1' },
    })
    const slow = slowToolCalls(mock)
    try {
      await runWake(mock.env)
      // A cap of one is serial: the second call starts only after the first ended.
      assert.equal(slow.windows.length, 2)
      assert.ok(slow.windows[1].start >= slow.windows[0].end, 'a cap of 1 still overlapped the calls')
      assert.equal(mock.toolCalls.length, 2)
    } finally {
      slow.release()
      mock.restore()
    }
  })
}

/** The two calls of the completion-order test: the first one is the slow one. */
function oneSlowLookup() {
  return completionToolCalls([
    { id: 'call_slow', name: 'list_devices', args: { limit: 5 } },
    { id: 'call_fast', name: 'list_devices', args: { limit: 9 } },
  ])
}

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine}: the wire reports each result as it completes, the model reads them in the order asked`, async () => {
    // AGENTS invariant 6, both halves of it: two answers, two orders. The wire
    // publishes a call's tool.result the moment that call finishes (completion
    // order, with its own duration), while the transcript — what the next request
    // carries, and therefore what the model reads — keeps the order it asked in.
    const mock = installMockBackend({
      engine,
      completions: [oneSlowLookup(), completionText(ANSWER)],
      toolOutput: 'living-room-sensor (online)',
      // Only the `limit: 5` call is slow, so `call_fast` provably finishes first.
      mcpSlowCall: { match: '"limit":5', delayMs: 120 },
    })
    try {
      await runWake(mock.env)

      const results = mock.events
        .filter((event) => event.type === 'tool.result')
        .map((event) => JSON.parse(event.content) as { id: string, duration_ms: number })
      assert.deepEqual(results.map((result) => result.id), ['call_fast', 'call_slow'], 'the wire is in completion order')
      assert.ok(
        results[1]!.duration_ms >= 100,
        `the slow call reports how long it took, got ${results[1]!.duration_ms}ms`,
      )

      const nextRequest = JSON.parse(mock.completions[1] || '{}') as { messages?: Array<{ role: string, tool_call_id?: string }> }
      const toolMessages = (nextRequest.messages || []).filter((message) => message.role === 'tool')
      assert.deepEqual(
        toolMessages.map((message) => message.tool_call_id),
        ['call_slow', 'call_fast'],
        'the model still reads the results in the order it asked for them',
      )
    } finally {
      mock.restore()
    }
  })
}

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine}: a batch that calls a write tool runs one call at a time`, async () => {
    // `manage_agent_monitors` changes the owner's standing work, so pi marks it
    // `executionMode: "sequential"` and the library runs the whole batch one call
    // at a time; the builtin loop applies the same rule from the same list. Two
    // effects that must not overlap therefore never do, whatever TOOL_CONCURRENCY
    // allows.
    const writes = completionToolCalls([
      { id: 'call_write_a', name: 'manage_agent_monitors', args: { action: 'list' } },
      { id: 'call_write_b', name: 'manage_agent_monitors', args: { action: 'get', monitor_id: MONITOR_ID } },
    ])
    const mock = installMockBackend({ engine, completions: [writes, completionText(ANSWER)], toolOutput: 'monitor m-1' })
    const slow = slowToolCalls(mock)
    try {
      await runWake(mock.env)
      assert.equal(slow.windows.length, 2, 'both calls ran')
      assert.ok(
        slow.windows[1].start >= slow.windows[0].end,
        'the two write calls of one batch overlapped, which is what sequential forbids',
      )
      assert.deepEqual(mock.toolCalls, ['manage_agent_monitors', 'manage_agent_monitors'])
    } finally {
      slow.release()
      mock.restore()
    }
  })
}

test('pi: two sub-agents in one step run concurrently, each with its own task', async () => {
  const mock = installMockBackend({
    engine: 'pi',
    completions: [
      completionToolCalls([
        { id: 'call_a', name: 'spawn_subagent', args: { task: 'Report the living room temperature.' } },
        { id: 'call_b', name: 'spawn_subagent', args: { task: 'Report the garage door state.' } },
      ]),
      // One reply per child, then the parent's answer.
      completionText('living room is 21 C'),
      completionText('garage door is closed'),
      completionText(ANSWER),
    ],
    toolOutput: 'living-room-sensor (online)',
  })
  const mocked = globalThis.fetch
  const windows: Window[] = []
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || input)
    const body = typeof init?.body === 'string' ? init.body : ''
    // A child's request is the one whose system prompt carries the sub-agent rules;
    // the parent's carries the tool calls and their results, never that block.
    const child = url.includes('chat/completions') && body.includes('# Sub-agent')
    const window: Window = { start: Date.now(), end: 0 }
    if (child) windows.push(window)
    if (child) await sleep(TOOL_DELAY_MS)
    const response = await mocked(input, init)
    window.end = Date.now()
    return response
  }) as typeof globalThis.fetch
  try {
    const stream = await runWake(mock.env)

    assert.match(stream, /"type":"complete"/)
    assert.equal(windows.length, 2, 'both children ran, each on its own request')
    assert.ok(windows[1].start < windows[0].end, 'the two spawns did not overlap')
    const results = toolResults(mock)
    assert.deepEqual(results.map((result) => result.name), ['spawn_subagent', 'spawn_subagent'])
    assert.deepEqual(
      results.map((result) => result.summary).sort(),
      ['garage door is closed', 'living room is 21 C'],
      'each spawn carried its own answer back to the parent',
    )
  } finally {
    globalThis.fetch = mocked
    mock.restore()
  }
})

test('pi: one sub-agent failing does not take its sibling with it', async () => {
  const mock = installMockBackend({
    engine: 'pi',
    completions: [
      completionToolCalls([
        { id: 'call_a', name: 'spawn_subagent', args: { task: 'Report the living room temperature.' } },
        { id: 'call_b', name: 'spawn_subagent', args: { task: 'Report the garage door state.' } },
      ]),
      completionText('living room is 21 C'),
      // The second child's turn cannot be completed by the provider.
      500,
      completionText(ANSWER),
    ],
    toolOutput: 'living-room-sensor (online)',
  })
  try {
    const stream = await runWake(mock.env)
    assert.match(stream, /"type":"complete"/, 'the turn still finished')
    const results = toolResults(mock)
    assert.equal(results.length, 2, 'both spawns reported')
    const failed = results.filter((result) => typeof result.error === 'string')
    const answered = results.filter((result) => typeof result.summary === 'string')
    assert.equal(failed.length, 1, 'exactly one spawn errored')
    assert.equal(answered.length, 1, 'the other answered normally')
    assert.match(String(failed[0].error), /stopped before answering|failed/i)
    assert.equal(mock.patches[0].body.status, 'succeeded', 'the parent reported its own answer')
  } finally {
    mock.restore()
  }
})
