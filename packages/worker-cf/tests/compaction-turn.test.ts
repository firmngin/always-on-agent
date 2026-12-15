/**
 * Compaction through the real Worker turn (integration seam).
 *
 * The claim carries at most the backend's 20 newest turns, so a long thread is
 * carried by a summary the Worker keeps in its own D1. These tests drive one
 * signed /v1/wake per run with the mock backend and assert what the *model*
 * receives, because that is the only seam where the decision is observable:
 *
 *  1. an over-threshold thread is summarized once, and the turn sees the
 *     summary plus the reserved newest turns (never both copies),
 *  2. the second run of a sliding window still sees the summary and drops the
 *     turns it already covers,
 *  3. every failure keeps the original context: a provider error, a cancel, and
 *     the background lane (scheduled runs never inherit chat context),
 *  4. a compacted context does not disturb the tool loop.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionText,
  completionToolCall,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'
import { fakeCompactionDb } from './support/fake-d1.ts'
import { coverageAnchor, SUMMARY_BLOCK_HEADER } from '../src/runtime/compaction.ts'

const SUMMARY = 'The owner onboarded the pump and asked how the sensor reports.'
const ANSWER = 'Two devices: living-room-sensor is online, garage-door is offline.'
const CHATTER = 'Checking the device list first.'
const TOOL_TURN = completionToolCall('call_list_devices', 'list_devices', { limit: 5 }, CHATTER)
const FINAL_TURN = completionText(ANSWER)

/** A message that costs 500 tokens under the four-characters-per-token estimate. */
function long(label: string): string {
  return `${label} ${'x'.repeat(2000 - label.length - 1)}`
}

/**
 * The deployment values that make the four turns below cross the threshold: the
 * floor of the supported range (a lower threshold is clamped away, and the default
 * reserve then leaves nothing to compress) and a reserve that releases exactly the
 * two oldest turns.
 */
const COMPACTING = { COMPACT_THRESHOLD_TOKENS: '1000', COMPACT_RESERVE_TOKENS: '400' }

/** Four turns, the two oldest far over the threshold set by the tests below. */
const SLIDING_HISTORY = [
  { role: 'user', content: long('question one') },
  { role: 'assistant', content: 'answer one' },
  { role: 'user', content: long('question two') },
  { role: 'assistant', content: 'answer two' },
  { role: 'user', content: 'question three' },
  { role: 'assistant', content: 'answer three' },
  { role: 'user', content: 'question four' },
  { role: 'assistant', content: 'answer four' },
]

function parse(body: string): Record<string, any> {
  return JSON.parse(body)
}

/** The provider requests of one run, split by what they are. */
function requests(mock: { completions: string[] }) {
  const bodies = mock.completions.map(parse)
  return {
    summary: bodies.filter((body) => body.tools === undefined),
    turns: bodies.filter((body) => body.tools !== undefined),
  }
}

function textOf(body: Record<string, any>): string {
  return (body.messages || []).map((message: any) => String(message.content || '')).join('\n')
}

test('an over-threshold thread is summarized once, then the turn sees the summary and the newest turns', async () => {
  const results: Array<{ turns: number, summaryUsed: boolean, oldestGone: boolean, answer: string }> = []
  for (const engine of ['pi', 'builtin'] as const) {
    const fake = fakeCompactionDb()
    const mock = installMockBackend({
      engine,
      history: SLIDING_HISTORY,
      completions: [completionText(SUMMARY), TOOL_TURN, FINAL_TURN],
      chatDb: fake.db,
      env: COMPACTING,
    })
    try {
      await runWake(mock.env)
      const split = requests(mock)
      assert.equal(split.summary.length, 1, `${engine}: exactly one summary request`)
      assert.equal(split.turns.length, 2, `${engine}: the tool turn and the answer still run`)

      // The summary compresses only the span the reserve released, and it is a
      // plain completion: no tools, no tool loop of its own.
      const summaryInput = textOf(split.summary[0])
      assert.ok(summaryInput.includes('question one'), `${engine}: the oldest span is compressed`)
      assert.ok(!summaryInput.includes('question two'), `${engine}: the kept window is not compressed twice`)

      // What the turn asks the provider: summary first, then verbatim turns.
      const turnInput = textOf(split.turns[0])
      assert.ok(turnInput.includes(SUMMARY_BLOCK_HEADER), `${engine}: the summary reaches the model`)
      assert.ok(turnInput.includes(SUMMARY), `${engine}: with the summary text`)
      assert.ok(turnInput.includes('question two'), `${engine}: the reserved turns stay verbatim`)
      assert.ok(turnInput.includes('question four'), `${engine}: the newest turn stays verbatim`)
      assert.ok(!turnInput.includes('question one'), `${engine}: the summarized turn is not sent twice`)

      // The tool loop is untouched by the compacted context.
      assert.deepEqual(mock.toolCalls, ['list_devices'])
      assert.equal(mock.patches.length, 1)
      assert.equal(mock.patches[0].body.content, ANSWER)

      // Coverage is stored for the next run of this thread only.
      const saved = fake.rows.values().next().value
      assert.ok(saved, `${engine}: the summary is persisted`)
      assert.equal(saved.summary, SUMMARY)
      results.push({
        turns: split.turns.length,
        summaryUsed: turnInput.includes(SUMMARY),
        oldestGone: !turnInput.includes('question one'),
        answer: String(mock.patches[0].body.content),
      })
    } finally {
      mock.restore()
    }
  }
  assert.deepEqual(results[1], results[0], 'both engines get the same prepared context')
})

test('the second run of a sliding window keeps the summary and drops the covered turns', async () => {
  const fake = fakeCompactionDb()
  const first = installMockBackend({
    history: SLIDING_HISTORY.slice(0, 4),
    completions: [completionText(SUMMARY), FINAL_TURN],
    chatDb: fake.db,
    env: COMPACTING,
  })
  try {
    await runWake(first.env)
    assert.equal(requests(first).summary.length, 1)
  } finally {
    first.restore()
  }
  const saved = fake.rows.values().next().value
  assert.ok(saved, 'run 1 stored its summary')
  // The coverage marker is the last turn run 1 compressed, not the whole window.
  assert.equal(saved.anchor, coverageAnchor(SLIDING_HISTORY.slice(0, 4), 2))

  // The next claim carries the same turns plus a new one: no new summary is due,
  // and the covered turns must not come back next to their own summary.
  const second = installMockBackend({
    history: [...SLIDING_HISTORY, { role: 'user', content: 'question five' }, { role: 'assistant', content: 'answer five' }],
    completions: [FINAL_TURN],
    chatDb: fake.db,
    env: { COMPACT_THRESHOLD_TOKENS: '100000' },
  })
  try {
    await runWake(second.env)
    const split = requests(second)
    assert.equal(split.summary.length, 0, 'a thread under the threshold costs no summary call')
    assert.equal(split.turns.length, 1)
    const turnInput = textOf(split.turns[0])
    assert.ok(turnInput.includes(SUMMARY), 'the summary carries the turns that slid out of the window')
    assert.ok(turnInput.includes('question two'), 'the kept turns stay available')
    assert.ok(turnInput.includes('question five'), 'the new turn is in context')
    assert.ok(!turnInput.includes('question one'), 'the turn the summary covers is not replayed')
    assert.equal(fake.rows.size, 1, 'no second summary for the same thread')
  } finally {
    second.restore()
  }
})

test('the coverage anchor is the claim row id, so an identical turn is not read as a covered one', async () => {
  const fake = fakeCompactionDb()
  /** The same four turns, carrying the backend row ids a real claim carries. */
  const withIds = (ids: number[]) => SLIDING_HISTORY.slice(0, 4).map((entry, index) => ({ ...entry, id: ids[index] }))
  const first = installMockBackend({
    history: withIds([101, 102, 103, 104]),
    completions: [completionText(SUMMARY), FINAL_TURN],
    chatDb: fake.db,
    env: COMPACTING,
  })
  try {
    await runWake(first.env)
  } finally {
    first.restore()
  }
  const saved = fake.rows.values().next().value
  assert.ok(saved, 'run 1 stored its summary')
  assert.equal(saved.anchor, 'id:102', 'the covered row is named by its id, not by its content')

  // The window slid: the covered turn is gone, and the turn that replaced it has
  // the same words under new ids. Those rows were never summarized, so dropping
  // them (and everything with them) would lose context the summary does not hold.
  const second = installMockBackend({
    history: withIds([105, 106, 107, 108]),
    completions: [FINAL_TURN],
    chatDb: fake.db,
    env: { COMPACT_THRESHOLD_TOKENS: '100000' },
  })
  try {
    await runWake(second.env)
    const split = requests(second)
    assert.equal(split.summary.length, 0, 'a thread under the threshold costs no summary call')
    const turnInput = textOf(split.turns[0])
    assert.ok(turnInput.includes(SUMMARY), 'the summary still carries the turns that slid out')
    assert.ok(turnInput.includes('question one'), 'the new identical turn stays verbatim')
    assert.equal(fake.rows.size, 1, 'no second summary for the same thread')
  } finally {
    second.restore()
  }
})

test('a failed summary keeps the claim history and still answers the turn', async () => {
  const fake = fakeCompactionDb()
  const mock = installMockBackend({
    history: SLIDING_HISTORY,
    // The provider rejects the summary request, then serves the answer.
    completions: [500, FINAL_TURN],
    chatDb: fake.db,
    env: COMPACTING,
  })
  try {
    await runWake(mock.env)
    const split = requests(mock)
    assert.equal(split.summary.length, 1, 'the summary was attempted once')
    assert.equal(split.turns.length, 1)
    const turnInput = textOf(split.turns[0])
    assert.ok(turnInput.includes('question one'), 'the uncompressed history is still the context')
    assert.ok(!turnInput.includes(SUMMARY_BLOCK_HEADER), 'no half-summary is injected')
    assert.equal(mock.patches.length, 1)
    assert.equal(mock.patches[0].body.status, 'succeeded')
    assert.equal(mock.patches[0].body.content, ANSWER)
    assert.equal(fake.rows.size, 0, 'nothing was stored')
  } finally {
    mock.restore()
  }
})

test('a cancelled turn spends no summary call and reports nothing', async () => {
  const fake = fakeCompactionDb()
  const mock = installMockBackend({
    history: SLIDING_HISTORY,
    completions: [FINAL_TURN],
    chatDb: fake.db,
    env: { COMPACT_THRESHOLD_TOKENS: '400' },
    cancelAfterEvents: 1,
  })
  try {
    await runWake(mock.env)
    assert.equal(mock.completions.length, 0, 'the owner stopped the run before any paid work')
    assert.equal(mock.patches.length, 0, 'the backend already owns the cancelled row')
    assert.ok(!mock.events.some((event) => event.type === 'message.final'))
    assert.equal(fake.rows.size, 0)
  } finally {
    mock.restore()
  }
})

test('a scheduled run never inherits or rewrites the thread summary', async () => {
  const fake = fakeCompactionDb()
  const mock = installMockBackend({
    lane: 'background',
    history: SLIDING_HISTORY,
    completions: [FINAL_TURN],
    chatDb: fake.db,
    env: { COMPACT_THRESHOLD_TOKENS: '400' },
  })
  try {
    await runWake(mock.env)
    const split = requests(mock)
    assert.equal(split.summary.length, 0, 'a background turn never spends a summary call')
    assert.equal(split.turns.length, 1)
    const turnInput = textOf(split.turns[0])
    assert.ok(!turnInput.includes(SUMMARY_BLOCK_HEADER))
    assert.ok(turnInput.includes('question one'), 'the claim history is passed through unchanged')
    assert.equal(fake.rows.size, 0, 'no summary was written for the chat thread')
  } finally {
    mock.restore()
  }
})

test('a history larger than the model window is bounded when no summary can run', async () => {
  // Without CHAT_DB there is no summary at all, yet the claim can still carry a
  // history far past the model window. The request is bounded anyway: the newest
  // turns, the instructions and the turn's own question survive, and the oldest
  // rows are what falls out.
  const history = Array.from({ length: 20 }, (_unused, index) => [
    { role: 'user', content: long(`question ${index + 1}`) },
    { role: 'assistant', content: long(`answer ${index + 1}`) },
  ]).flat()
  for (const engine of ['pi', 'builtin'] as const) {
    const mock = installMockBackend({
      engine,
      history,
      completions: [FINAL_TURN],
      env: { CONTEXT_MAX_TOKENS: '4000' },
    })
    try {
      await runWake(mock.env)
      const body = parse(mock.completions[0])
      const messages = body.messages as Array<Record<string, any>>
      const chars = messages.reduce((sum, message) => sum + String(message.content || '').length, 0)
      assert.ok(chars <= 4000 * 4 + 1024, `${engine}: the request was ${chars} chars`)
      assert.ok(messages.length < history.length + 2, `${engine}: the oldest rows dropped`)

      // Instructions and the question this turn answers are never traded away.
      assert.equal(messages[0].role, 'system')
      assert.ok(String(messages[0].content).includes('Firmngin data agent'))
      assert.equal(messages[messages.length - 1].content, 'Which devices are online?')

      const sent = messages.map((message) => String(message.content || '')).join('\n')
      assert.ok(sent.includes('question 20'), `${engine}: the newest turns stay`)
      assert.equal(sent.includes(history[0].content), false, `${engine}: the oldest turn is what falls out`)
      assert.equal(mock.patches[0].body.status, 'succeeded')
      assert.equal(mock.patches[0].body.content, ANSWER)
    } finally {
      mock.restore()
    }
  }
})
