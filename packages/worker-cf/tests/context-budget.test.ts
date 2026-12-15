/**
 * Bounded provider context (unit seam).
 *
 * Compaction only runs once, before the agent loop. A tool result that arrives
 * in the middle of a run — an MCP listing of a large workspace, a firmware
 * manifest — therefore never passes through it, and one oversized result can
 * push the next provider request past the model window. The Worker bounds that
 * request itself, deterministically, at every step:
 *
 *  1. the instructions (system messages) and the newest user message always
 *     reach the model,
 *  2. an assistant tool call never travels without its results,
 *  3. the oldest whole turns drop first and one oversized tool result is clipped
 *     with a marker that says how much was cut,
 *  4. the same input yields the same request, and the input is never mutated.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  boundProviderMessages,
  clipToolResult,
  contextMaxTokens,
  DEFAULT_CONTEXT_MAX_TOKENS,
  MAX_CONTEXT_MAX_TOKENS,
  MIN_CONTEXT_MAX_TOKENS,
  TOOL_RESULT_MAX_CHARS,
  TRUNCATION_MARKER,
} from '../src/runtime/context-budget.ts'
import type { ChatMessage } from '../src/pi/stream-fn.ts'

function chars(tokens: number, label = 'x'): string {
  return label.repeat(Math.max(0, tokens * 4))
}

/** One user turn with a tool cycle: user -> assistant(tool_calls) -> tool results. */
function toolTurn(label: string, tokens: number, results = 1): ChatMessage[] {
  return [
    { role: 'user', content: `${label}: ${chars(tokens, 'q')}` },
    {
      role: 'assistant',
      content: '',
      tool_calls: Array.from({ length: results }, (_unused, index) => ({
        id: `call_${label}_${index}`,
        type: 'function' as const,
        function: { name: 'list_devices', arguments: '{"limit":5}' },
      })),
    },
    ...Array.from({ length: results }, (_unused, index) => ({
      role: 'tool' as const,
      tool_call_id: `call_${label}_${index}`,
      content: `${label} result ${chars(tokens, 'r')}`,
    })),
  ]
}

/**
 * Every tool call keeps its results in the same request, in order, and no result
 * arrives without the call that asked for it.
 */
function assertPairsIntact(messages: ChatMessage[]): void {
  let pending: string[] = []
  for (const message of messages) {
    if (pending.length && message.role !== 'tool') {
      assert.fail(`a tool call lost its results: ${pending.join(', ')}`)
    }
    if (message.role === 'assistant') {
      pending = (message.tool_calls || []).map((call) => call.id)
    } else if (message.role === 'tool') {
      const id = String(message.tool_call_id || '')
      assert.ok(pending.includes(id), `tool result ${id} arrived without its call`)
      pending = pending.filter((entry) => entry !== id)
    } else {
      pending = []
    }
  }
  assert.deepEqual(pending, [], 'the last tool call lost its results')
}

test('the instructions, the newest user message and its tool cycle always reach the model', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'You are the Firmngin data agent.' },
    { role: 'system', content: 'Owner instruction: answer in Indonesian.' },
    ...toolTurn('old', 2_000),
    ...toolTurn('newest', 2_000),
  ]
  const bounded = boundProviderMessages(messages, { maxTokens: 2_000 })
  // The newest turn alone is over budget, but it is the step being answered: it
  // stays, clipped only where a single message is oversized.
  assert.deepEqual(bounded.slice(0, 2), messages.slice(0, 2), 'both system messages are kept')
  assert.ok(bounded.some((message) => message.content.includes('newest')), 'the newest user turn is kept')
  assert.equal(bounded.some((message) => message.content.includes('old:')), false, 'the oldest turn dropped')
  assertPairsIntact(bounded)
})

test('the oldest whole turns drop first and never a half turn', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'instructions' },
    ...toolTurn('one', 150),
    ...toolTurn('two', 150),
    ...toolTurn('three', 150),
    ...toolTurn('four', 150),
  ]
  const bounded = boundProviderMessages(messages, { maxTokens: 900 })
  const text = bounded.map((message) => message.content).join('\n')
  assert.ok(text.includes('four'), 'the newest turn stays')
  assert.ok(text.includes('three'), 'the second newest stays')
  assert.equal(text.includes('one'), false, 'the oldest turn dropped as a unit')
  assertPairsIntact(bounded)
  assert.equal(bounded[0].role, 'system')
})

test('an oversized old question is never pulled back in by the small answer it got', () => {
  const question = chars(5_000, 'q')
  const messages: ChatMessage[] = [
    { role: 'system', content: 'instructions' },
    { role: 'user', content: question },
    { role: 'assistant', content: 'noted' },
    { role: 'user', content: 'and now?' },
  ]
  const bounded = boundProviderMessages(messages, { maxTokens: 2_000 })
  const text = bounded.map((message) => message.content).join('\n')
  assert.equal(text.includes(question.slice(0, 20)), false, 'the oversized question stays out')
  assert.equal(text.includes('noted'), false, 'its answer drops with it instead of arriving bare')
  assert.equal(bounded[bounded.length - 1].content, 'and now?', 'the question being answered is sent')
  assert.equal(bounded[0].role, 'system', 'the instructions are sent')
  // The small answer used to buy the whole oversized question back, past the budget.
  assert.ok(text.length <= 2_000 * 4, `the request stays inside the budget (${text.length} chars)`)
})

test('the tool results of one turn share the remaining budget instead of each keeping its own', () => {
  const calls = 6
  const messages: ChatMessage[] = [
    { role: 'system', content: 'instructions' },
    { role: 'user', content: 'read every listing' },
    {
      role: 'assistant',
      content: '',
      tool_calls: Array.from({ length: calls }, (_unused, index) => ({
        id: `call_${index}`,
        type: 'function' as const,
        function: { name: 'read_listing', arguments: '{"limit":5}' },
      })),
    },
    ...Array.from({ length: calls }, (_unused, index): ChatMessage => ({
      role: 'tool',
      tool_call_id: `call_${index}`,
      content: `${index}${'r'.repeat(TOOL_RESULT_MAX_CHARS * 2)}`,
    })),
  ]
  const bounded = boundProviderMessages(messages, { maxTokens: 4_000 })
  const results = bounded.filter((message) => message.role === 'tool')
  assert.equal(results.length, calls, 'every call keeps its result')
  assert.ok(results.every((message) => message.content.includes(TRUNCATION_MARKER)), 'each cut says so')
  assertPairsIntact(bounded)
  const total = bounded.reduce((sum, message) => sum + message.content.length, 0)
  // Six results at the per-result cap would be 12000 tokens: three times this budget.
  assert.ok(total <= 4_000 * 4, `the turn fits its budget (${total} chars)`)
})

test('an oversized tool result is clipped with a marker, not dropped', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'instructions' },
    { role: 'user', content: 'list every device' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_big', type: 'function', function: { name: 'list_devices', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_big', content: 'D'.repeat(TOOL_RESULT_MAX_CHARS * 3) },
  ]
  const bounded = boundProviderMessages(messages, { maxTokens: 100_000 })
  const result = bounded[bounded.length - 1]
  assert.equal(bounded.length, 4, 'nothing was dropped: this is the step being answered')
  assert.equal(result.role, 'tool')
  assert.ok(result.content.length <= TOOL_RESULT_MAX_CHARS + TRUNCATION_MARKER.length + 32)
  assert.ok(result.content.startsWith('D'), 'the head of the result is what the model reads')
  assert.ok(result.content.includes(TRUNCATION_MARKER))
  assert.match(result.content, /\d+ characters/, 'the marker says how much was cut')
  assertPairsIntact(bounded)
})

test('a history with no user turn is still bounded and keeps the system messages', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'instructions' },
    ...Array.from({ length: 40 }, (_unused, index): ChatMessage => ({ role: 'assistant', content: chars(100, `a${index}`) })),
  ]
  const bounded = boundProviderMessages(messages, { maxTokens: 500 })
  assert.equal(bounded[0].role, 'system')
  assert.ok(bounded.length < messages.length, 'older assistant turns dropped')
  assert.ok(bounded[bounded.length - 1].content.startsWith('a39'), 'the newest turn survives')
})

test('a transcript with no user turn still keeps every tool call with its results', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'instructions' },
    ...Array.from({ length: 4 }, (_unused, index): ChatMessage[] => [
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: `call_a${index}`,
          type: 'function' as const,
          function: { name: 'list_devices', arguments: '{"limit":5}' },
        }],
      },
      { role: 'tool', tool_call_id: `call_a${index}`, content: `a${index} result ${chars(500, 'r')}` },
    ]).flat(),
    { role: 'assistant', content: chars(500, 'newest') },
  ]
  const bounded = boundProviderMessages(messages, { maxTokens: 1_500 })
  assert.equal(bounded[0].role, 'system', 'the instructions survive')
  assert.ok(bounded.length < messages.length, 'older answers dropped')
  assert.equal(bounded[bounded.length - 1].content, chars(500, 'newest'), 'the newest answer survives')
  assert.deepEqual(
    bounded.some((message) => message.content.includes('a0 result')),
    false,
    'the oldest answer is what falls out',
  )
  assertPairsIntact(bounded)
})

test('the same transcript always produces the same request and is never mutated', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'instructions' },
    ...toolTurn('one', 600),
    ...toolTurn('two', 600),
    { role: 'tool', tool_call_id: 'call_two_0', content: 'z'.repeat(TOOL_RESULT_MAX_CHARS * 2) },
  ]
  const before = JSON.stringify(messages)
  const first = boundProviderMessages(messages, { maxTokens: 800 })
  const second = boundProviderMessages(messages, { maxTokens: 800 })
  assert.deepEqual(first, second, 'the bound is deterministic')
  assert.equal(JSON.stringify(messages), before, 'the caller keeps the unbounded transcript')
})

test('a request already inside the budget is returned unchanged in content', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'instructions' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
  ]
  assert.deepEqual(boundProviderMessages(messages, { maxTokens: 10_000 }), messages)
})

test('the context budget is read from the deployment and clamped', () => {
  assert.equal(contextMaxTokens(''), DEFAULT_CONTEXT_MAX_TOKENS)
  assert.equal(contextMaxTokens(undefined), DEFAULT_CONTEXT_MAX_TOKENS)
  assert.equal(contextMaxTokens('nonsense'), DEFAULT_CONTEXT_MAX_TOKENS)
  assert.equal(contextMaxTokens('1'), MIN_CONTEXT_MAX_TOKENS)
  assert.equal(contextMaxTokens('99999999'), MAX_CONTEXT_MAX_TOKENS)
  assert.equal(contextMaxTokens('20000'), 20_000)
  assert.ok(DEFAULT_CONTEXT_MAX_TOKENS < MAX_CONTEXT_MAX_TOKENS)
  assert.equal(DEFAULT_CONTEXT_MAX_TOKENS > TOOL_RESULT_MAX_CHARS / 4, true, 'one tool result fits the default budget')
})

test('clipping preserves short results and marks a single cut', () => {
  assert.equal(clipToolResult('short', 100), 'short')
  const clipped = clipToolResult('a'.repeat(300), 100)
  assert.ok(clipped.startsWith('a'.repeat(100)))
  assert.ok(clipped.includes(TRUNCATION_MARKER))
  assert.match(clipped, /200 characters/)
  assert.equal(clipToolResult('', 100), '')
})
