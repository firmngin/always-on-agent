/**
 * Phase 1 vertical slice: the official pi agent core runs a real Worker turn
 * through the unchanged runtime seams.
 *
 * Everything is local: the Firmngin runtime API (claim, MCP token, run events,
 * terminal PATCH), the MCP server and the model provider are mocked on
 * `globalThis.fetch`, so no provider key and no live backend are involved.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionText,
  completionToolCall,
  installMockBackend,
  MODEL_API_KEY,
  runWake,
} from './support/worker-harness.ts'
import { TOOL_RESULT_MAX_CHARS } from '../src/runtime/context-budget.ts'

const TOOL_OUTPUT = 'living-room-sensor (online), garage-door (offline)'

function parse(body: string): Record<string, any> {
  return JSON.parse(body)
}
const ANSWER = 'Two devices: living-room-sensor is online, garage-door is offline.'
const CHATTER = 'Checking the device list first.'

/** Assistant turn 1: a text delta, then the approved read-only Firmngin tool call. */
const TOOL_TURN = completionToolCall('call_list_devices', 'list_devices', { limit: 5 }, CHATTER)
/** Assistant turn 2: the final answer after the tool result. */
const FINAL_TURN = completionText(ANSWER)

test('pi turn streams deltas, runs the read-only tool once, and reports an accepted final', async () => {
  const mock = installMockBackend({ completions: [TOOL_TURN, FINAL_TURN], toolOutput: TOOL_OUTPUT })
  try {
    await runWake(mock.env)

    // Claim -> terminal report: the backend acknowledged the run exactly once.
    assert.equal(mock.patches.length, 1, 'one terminal run report')
    assert.equal(mock.patches[0].status, 200)
    assert.deepEqual(mock.patches[0].body, { status: 'succeeded', content: ANSWER, output: ANSWER, tool_loop_hit: false })

    // The tool ran exactly once: no double execution across the official loop.
    assert.deepEqual(mock.toolCalls, ['list_devices'])
    assert.equal(mock.completions.length, 2, 'one model request per assistant turn')

    // Event stream order: start, the step that asked (with the arguments as the
    // model wrote them), the call, its result, the step closing, the next step,
    // final.
    assert.deepEqual(
      mock.events.filter((event) => event.type !== 'delta').map((event) => event.type),
      ['message.start', 'step.start', 'tool.call.delta', 'tool.call', 'tool.result', 'step.end', 'step.start', 'step.end', 'message.final'],
    )
    assert.deepEqual(
      mock.events.filter((event) => event.type === 'delta').map((event) => event.content),
      [CHATTER, ANSWER],
      'first delta is the streamed tool turn, the answer streams after the tool',
    )
    assert.deepEqual(
      JSON.parse(mock.events.find((event) => event.type === 'tool.call')!.content),
      { id: 'call_list_devices', name: 'list_devices', arguments: { limit: 5 }, step: 1 },
    )
    // The arguments as the model wrote them, on the same call id the result answers.
    const deltas = mock.events.filter((event) => event.type === 'tool.call.delta')
    assert.ok(deltas.length >= 1, 'the arguments stream before the call is announced')
    assert.equal(
      deltas.map((event) => JSON.parse(event.content).arguments_delta).join(''),
      '{"limit":5}',
      'reading the deltas in order rebuilds the arguments the model wrote',
    )
    assert.equal(JSON.parse(deltas[0]!.content).id, 'call_list_devices')
    const result = JSON.parse(mock.events.find((event) => event.type === 'tool.result')!.content)
    assert.equal(result.id, 'call_list_devices')
    assert.equal(result.name, 'list_devices')
    assert.equal(result.summary, TOOL_OUTPUT)
    assert.equal(typeof result.duration_ms, 'number')
    assert.equal(mock.events.find((event) => event.type === 'message.final')!.content, ANSWER)

    // Budget: one invocation with one turn stays inside a single turn's
    // subrequests, and the report is not retried when it was accepted.
    const spent = mock.requests.length
    assert.ok(spent <= 25, `expected a single-turn subrequest count, got ${spent}`)
    assert.equal(mock.requests.filter((request) => request.method === 'PATCH').length, 1)
  } finally {
    mock.restore()
  }
})

test('the monitoring tool executes over MCP, not the runtime HTTP tool path', async () => {
  // The data tools are the backend's own MCP tools now: the Worker executes the
  // call it was handed and the backend validates the operation. The runtime must
  // not fall back to a `/monitors` request for it.
  const monitorTurn = completionToolCall('call_monitors', 'manage_agent_monitors', { action: 'list' })
  const mock = installMockBackend({ completions: [monitorTurn, FINAL_TURN], toolOutput: TOOL_OUTPUT })
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, ['manage_agent_monitors'], 'the tool resolved through the run MCP client')
    assert.equal(
      mock.requests.some((request) => request.url.includes('/monitors')),
      false,
      'no runtime monitor request',
    )
    const monitorResult = JSON.parse(mock.events.find((event) => event.type === 'tool.result')!.content)
    assert.equal(monitorResult.id, 'call_monitors', 'the result names the call it answers')
    assert.equal(monitorResult.name, 'manage_agent_monitors')
    assert.equal(monitorResult.summary, TOOL_OUTPUT, 'the backend answer is what the model read')
    assert.equal(typeof monitorResult.duration_ms, 'number', 'the result reports how long it took')
    assert.equal(mock.patches[0].status, 200)
  } finally {
    mock.restore()
  }
})

test('an invalid model key fails the run with the contract error code', async () => {
  const mock = installMockBackend({ modelStatus: 401 })
  try {
    await runWake(mock.env)
    assert.equal(mock.patches.length, 1)
    const report = mock.patches[0].body as Record<string, string>
    assert.equal(report.status, 'failed')
    assert.equal(report.error_code, 'MODEL_AUTH_FAILED')
    assert.ok(report.error_message, 'the report carries a public message')
    assert.ok(
      mock.events.some((event) => event.type === 'error'),
      'the failure is streamed as an error event',
    )
    assert.ok(!mock.events.some((event) => event.type === 'message.final'))
    // A provider failure must never expose the Worker secret.
    assert.ok(!String(report.error_message).includes(MODEL_API_KEY))
    assert.equal(mock.toolCalls.length, 0, 'no tool runs after an auth failure')
  } finally {
    mock.restore()
  }
})

test('a turn the step guard ends reports tool_loop_hit', async () => {
  // MAX_STEPS is 8 in the harness and every allowed turn still asks for a tool,
  // so only the guard can end the loop — then one tool-less request writes the
  // closing reply instead of leaving the turn with no answer text.
  const closing = 'I listed the devices eight times; the step limit stopped further work.'
  const completions = [
    ...Array.from({ length: 8 }, (_, index) =>
      completionToolCall(`call_guard_${index}`, 'list_devices', { limit: 5 })),
    completionText(closing),
  ]
  const mock = installMockBackend({ completions })
  try {
    await runWake(mock.env)
    assert.equal(mock.patches.length, 1)
    assert.equal(mock.patches[0].body.tool_loop_hit, true, `the engine reports the guard`)
    assert.equal(mock.toolCalls.length, 8, 'every allowed step ran')
    assert.equal(mock.completions.length, 9, `one closing request answered`)
    assert.equal(mock.patches[0].body.content, closing, `the turn still ends with a reply`)
  } finally {
    mock.restore()
  }
})

test('one oversized tool result mid-run is bounded before the next provider step', async () => {
  // Compaction runs once, before the loop. A workspace listing that arrives in
  // the middle of the run never passes through it, so the request itself is
  // bounded: the newest user message, the instructions and the tool call/result
  // pair survive, the listing is clipped with a marker that says how much was cut.
  const huge = `device-0001 online\n${'x'.repeat(400_000)}`
  const mock = installMockBackend({
    completions: [TOOL_TURN, FINAL_TURN],
    toolOutput: huge,
    env: { CONTEXT_MAX_TOKENS: '4000' },
  })
  try {
    await runWake(mock.env)
    assert.equal(mock.completions.length, 2, `one request per assistant step`)
    const body = parse(mock.completions[1])
    const messages = body.messages as Array<Record<string, any>>
    const tool = messages.find((message) => message.role === 'tool')
    assert.ok(tool, `the tool result still reaches the model`)
    assert.ok(
      String(tool.content).length <= TOOL_RESULT_MAX_CHARS + 64,
      `the result was clipped, got ${String(tool.content).length} chars`,
    )
    assert.match(String(tool.content), /characters omitted/, `the cut is stated`)
    assert.ok(String(tool.content).startsWith('device-0001 online'), `the head is what the model reads`)

    // The call and its result stay together, so the model can answer the step.
    const call = messages.find((message) => message.role === 'assistant' && message.tool_calls?.length)
    assert.ok(call, `the assistant tool call is kept`)
    assert.equal(call.tool_calls[0].id, tool.tool_call_id)

    // Instructions and the turn's own question are never traded away.
    assert.equal(messages[0].role, 'system')
    assert.ok(messages.some((message) => message.role === 'user' && String(message.content).includes('Which devices are online?')))

    // The run still answers normally: only the request was bounded.
    assert.equal(mock.patches[0].body.status, 'succeeded')
    assert.equal(mock.patches[0].body.content, ANSWER)
    assert.deepEqual(mock.toolCalls, ['list_devices'])
  } finally {
    mock.restore()
  }
})
