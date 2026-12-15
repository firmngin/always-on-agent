/**
 * Compaction contract (unit seam).
 *
 * A thread outgrows the backend's 20-turn claim window, so the Worker has to
 * carry its own summary of the older turns. These tests pin what makes that
 * safe to do without a second source of truth:
 *
 *  1. the planner never cuts a turn in half (a kept window starts at a user
 *     message, so an answer or a tool result never arrives without its
 *     question),
 *  2. the summary of a thread is scoped to exactly one workspace/agent/thread
 *     and ages out with the history retention window,
 *  3. a thread whose history already sits in the summary is aligned, not
 *     duplicated, and alignment never drops a turn the summary never covered,
 *  4. every failure path (no storage, background lane, provider error, abort,
 *     exhausted budget) leaves the claim history exactly as it arrived.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  alignHistory,
  cleanSummary,
  compactionConfig,
  conversationTurns,
  coverageAnchor,
  estimateTokens,
  historyFingerprint,
  loadCompaction,
  planCompaction,
  parseAnchor,
  prepareTurnHistory,
  saveCompaction,
  touchCompaction,
  COMPACT_ADVANCE_TURNS,
  COMPACT_TAIL_TURNS,
  COMPACTION_MAX_AGE_SECONDS,
  DEFAULT_COMPACT_RESERVE_TOKENS,
  DEFAULT_COMPACT_THRESHOLD_TOKENS,
  DEFAULT_COMPACT_WINDOW_TURNS,
  MIN_COMPACT_RESERVE_TOKENS,
  MIN_COMPACT_THRESHOLD_TOKENS,
  MIN_COMPACT_WINDOW_TURNS,
  MAX_COMPACT_WINDOW_TURNS,
  SUMMARY_BLOCK_HEADER,
  SUMMARY_INPUT_MAX_CHARS,
  SUMMARY_MAX_CHARS,
  SUMMARY_MESSAGE_MAX_CHARS,
  type CompactionConfig,
  type HistoryRow,
} from '../src/runtime/compaction.ts'
import { SubrequestBudget } from '../src/runtime/subrequest-budget.ts'
import type { ModelConnection } from '../src/pi/stream-fn.ts'
import type { AgentChatStore } from '../src/runtime/recall.ts'
import { fakeCompactionDb } from './support/fake-d1.ts'

const WORKSPACE_ID = 'bbbbbbbb-0000-4000-8000-000000000001'
const AGENT_ID = 'bbbbbbbb-0000-4000-8000-000000000002'
const THREAD_ID = 'bbbbbbbb-0000-4000-8000-000000000003'
const NOW = Date.UTC(2026, 11, 13, 9, 0, 0)

const CONNECTION: ModelConnection = {
  protocol: 'openai',
  baseUrl: 'https://provider.test.local/api/v1',
  apiKey: 'sk-test-key-never-leaked',
  maxTokens: 512,
  reasoningEffort: '',
}

function row(role: string, content: string): HistoryRow {
  return { role, content }
}

/** A claim row as the backend sends it: same turn, stable row id. */
function idRow(id: number | string, role: string, content: string): HistoryRow {
  return { role, content, id }
}

/** A turn that costs `tokens` under the four-characters-per-token estimate. */
function turn(tokens: number, label: string): HistoryRow[] {
  const pad = 'x'.repeat(Math.max(0, tokens * 4 - label.length - 1))
  return [row('user', `${label} ${pad}`), row('assistant', `${label} answer`)]
}

function store(db: D1Database, overrides: Partial<AgentChatStore> = {}): AgentChatStore {
  return { db, workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: THREAD_ID, ...overrides }
}

/** Serves one completion, or a bare status, and records every request body. */
function stubProvider(response: string | number) {
  const bodies: Array<Record<string, any>> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_input: any, init: any = {}) => {
    bodies.push(JSON.parse(String(init?.body || '{}')))
    if (typeof response === 'number') return new Response('{"error":"nope"}', { status: response })
    const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: response } }] })}\n\ndata: [DONE]\n\n`
    return new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  return { bodies, restore() { globalThis.fetch = original } }
}

function turnInput(history: HistoryRow[], config: CompactionConfig, db: D1Database | null, extra: Record<string, unknown> = {}, now = NOW) {
  return {
    claim: {
      history,
      message: { content: 'what changed?' },
      lane: 'interactive',
      model: 'openai/gpt-4o-mini',
      run_id: 'run-1',
      ...extra,
    },
    store: db ? store(db) : undefined,
    budget: new SubrequestBudget(200),
    connection: CONNECTION,
    config,
    now,
  }
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test('compaction is on by default with a threshold, a reserve, a window and a way to turn it off', () => {
  const defaults = compactionConfig({})
  assert.deepEqual(defaults, {
    enabled: true,
    thresholdTokens: DEFAULT_COMPACT_THRESHOLD_TOKENS,
    reserveTokens: DEFAULT_COMPACT_RESERVE_TOKENS,
    windowTurns: DEFAULT_COMPACT_WINDOW_TURNS,
  })
  assert.equal(DEFAULT_COMPACT_RESERVE_TOKENS < DEFAULT_COMPACT_THRESHOLD_TOKENS, true)
  assert.equal(compactionConfig({ AUTO_COMPACT: 'off' }).enabled, false)
  assert.equal(compactionConfig({ AUTO_COMPACT: 'OFF' }).enabled, false)
  assert.equal(compactionConfig({ AUTO_COMPACT: 'on' }).enabled, true)
})

test('the window the backend sends is a setting, clamped to something usable', () => {
  assert.equal(compactionConfig({ COMPACT_WINDOW_TURNS: '12' }).windowTurns, 12)
  assert.equal(compactionConfig({ COMPACT_WINDOW_TURNS: '1' }).windowTurns, MIN_COMPACT_WINDOW_TURNS)
  assert.equal(compactionConfig({ COMPACT_WINDOW_TURNS: 'nonsense' }).windowTurns, DEFAULT_COMPACT_WINDOW_TURNS)
  assert.equal(compactionConfig({ COMPACT_WINDOW_TURNS: '9999' }).windowTurns, MAX_COMPACT_WINDOW_TURNS)
})

test('the threshold and reserve are clamped, never inverted and never zero', () => {
  assert.equal(compactionConfig({ COMPACT_THRESHOLD_TOKENS: '1' }).thresholdTokens, MIN_COMPACT_THRESHOLD_TOKENS)
  assert.equal(compactionConfig({ COMPACT_THRESHOLD_TOKENS: 'nonsense' }).thresholdTokens, DEFAULT_COMPACT_THRESHOLD_TOKENS)
  assert.equal(compactionConfig({ COMPACT_THRESHOLD_TOKENS: '-5' }).thresholdTokens, DEFAULT_COMPACT_THRESHOLD_TOKENS)

  const clamped = compactionConfig({ COMPACT_THRESHOLD_TOKENS: '2000', COMPACT_RESERVE_TOKENS: '999999' })
  assert.equal(clamped.thresholdTokens, 2000)
  assert.equal(clamped.reserveTokens, 1999, 'the reserve always leaves something to summarize')

  assert.equal(compactionConfig({ COMPACT_RESERVE_TOKENS: '1' }).reserveTokens, MIN_COMPACT_RESERVE_TOKENS)
  assert.equal(compactionConfig({ COMPACT_THRESHOLD_TOKENS: '1500', COMPACT_RESERVE_TOKENS: '400' }).reserveTokens, 400)
})

test('tokens are estimated from characters, four per token', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('abcde'), 2)
  assert.equal(estimateTokens('x'.repeat(4000)), 1000)
})

// ---------------------------------------------------------------------------
// Planning: which turns are summarized and which stay verbatim
// ---------------------------------------------------------------------------

test('the kept window starts at a user message, so no answer or tool result is orphaned', () => {
  const rows = [
    row('user', 'q1'),
    row('assistant', 'a1'),
    row('user', 'q2'),
    row('assistant', 'a2'),
    row('tool', 'tool result of a2'),
    row('user', 'q3'),
    row('assistant', 'a3'),
  ]
  // A reserve that naively lands inside the last turn (after q3, or on the tool
  // row) must not produce a window that begins with an assistant or a tool row.
  for (const reserve of [0, 1, 2, 3, 4]) {
    const plan = planCompaction(rows, reserve)
    if (plan.keep.length) assert.equal(plan.keep[0].role, 'user', `reserve ${reserve} started with ${plan.keep[0].role}`)
    // A tool result only ever travels with the assistant that asked for it.
    for (let index = 0; index < plan.keep.length; index++) {
      if (plan.keep[index].role !== 'tool') continue
      assert.ok(plan.keep[index - 1]?.role === 'assistant', 'a tool result must follow its assistant call')
    }
    assert.deepEqual([...plan.summarize, ...plan.keep], rows, 'every row is summarized or kept exactly once')
  }
})

test('the newest turn is always kept, even when it alone exceeds the reserve', () => {
  const rows = [...turn(10, 'one'), ...turn(10, 'two')]
  const plan = planCompaction(rows, 0)
  assert.deepEqual(plan.summarize, [...turn(10, 'one')])
  assert.deepEqual(plan.keep, [...turn(10, 'two')])
})

test('nothing is summarized when the whole history already fits the reserve', () => {
  const rows = [...turn(1, 'one'), ...turn(1, 'two')]
  const plan = planCompaction(rows, 10_000)
  assert.deepEqual(plan.summarize, [])
  assert.deepEqual(plan.keep, rows)
})

// ---------------------------------------------------------------------------
// Alignment: what the stored summary already covers
// ---------------------------------------------------------------------------

test('history already covered by the stored summary is dropped before the model sees it', () => {
  const rows = [...turn(1, 'one'), ...turn(1, 'two'), ...turn(1, 'three')]
  const anchor = coverageAnchor(rows, 2)
  assert.deepEqual(alignHistory(rows, anchor), [...turn(1, 'two'), ...turn(1, 'three')])
})

test('an anchor outside the window leaves the window intact instead of guessing', () => {
  const rows = [...turn(1, 'one'), ...turn(1, 'two')]
  assert.deepEqual(alignHistory(rows, 'deadbeefdeadbeef'), rows)
  assert.deepEqual(alignHistory(rows, ''), rows)
})

test('a repeated message cannot make alignment drop turns the summary never covered', () => {
  const rows = [row('user', 'ok'), row('assistant', 'x'), row('user', 'ok'), row('assistant', 'y')]
  // The summary covered the FIRST 'ok' only; the later identical one is new.
  const aligned = alignHistory(rows, historyFingerprint(row('user', 'ok')))
  assert.deepEqual(aligned, [row('assistant', 'x'), row('user', 'ok'), row('assistant', 'y')])
})

test('a repeated message that slid deeper than the coverage is not treated as covered', () => {
  // The summary covered one row, a user 'ok'. The window then slid by one row, so
  // the identical 'ok' now sits deeper than coverage ever went: dropping it (and
  // the turn before it) would lose context nobody summarized.
  const covered = [row('user', 'ok')]
  const anchor = coverageAnchor(covered, 1)
  const slid = [row('assistant', 'booked'), row('user', 'ok'), row('assistant', 'done')]
  assert.deepEqual(alignHistory(slid, anchor), slid)
  // The genuine case still aligns: the covered row is still the first row.
  assert.deepEqual(alignHistory([row('user', 'ok'), row('assistant', 'x')], anchor), [row('assistant', 'x')])
})

test('an anchor whose previous row no longer matches is not trusted', () => {
  const covered = [row('user', 'book'), row('assistant', 'booked')]
  const anchor = coverageAnchor(covered, 2)
  // Same last row, different predecessor: this is another turn, not the covered one.
  const other = [row('user', 'cancel'), row('assistant', 'booked')]
  assert.deepEqual(alignHistory(other, anchor), other)
  assert.deepEqual(alignHistory([...covered, row('user', 'next')], anchor), [row('user', 'next')])
})

test('the anchor is the backend row id, so a later identical message is never mistaken for it', () => {
  const covered = [idRow(11, 'user', 'ok'), idRow(12, 'assistant', 'done')]
  const anchor = coverageAnchor(covered, 2)
  assert.equal(anchor, 'id:12')
  // The window slid by one turn: the covered row is gone, and the identical one
  // here is a new message with a new id. Nothing in this window was summarized.
  const slid = [idRow(13, 'user', 'ok'), idRow(14, 'assistant', 'done'), idRow(15, 'user', 'next')]
  assert.deepEqual(alignHistory(slid, anchor), slid)
  // While the covered row is still in the window, exactly its prefix is dropped.
  assert.deepEqual(alignHistory([...covered, idRow(15, 'user', 'next')], anchor), [idRow(15, 'user', 'next')])
})

test('a string row id keeps its exact digits', () => {
  // Beyond 2^53 a JSON number would arrive rounded, so a string id is identity
  // only when its digits are kept as they were sent.
  const rows = [idRow('9007199254740993', 'user', 'hi'), idRow('9007199254740994', 'assistant', 'hello')]
  assert.equal(coverageAnchor(rows, 1), 'id:9007199254740993')
  assert.deepEqual(alignHistory(rows, coverageAnchor(rows, 1)), [rows[1]])
})

test('a row id that cannot be an identity falls back to the content fingerprint', () => {
  const rounded = [idRow(2 ** 60, 'user', 'hi'), idRow('not-a-number', 'assistant', 'hello')]
  const anchor = coverageAnchor(rounded, 1)
  assert.equal(parseAnchor(anchor).id, '', 'an unsafe number is not an identity')
  assert.deepEqual(alignHistory(rounded, anchor), [rounded[1]])
})

test('an anchor stored before the claim carried ids still aligns the window', () => {
  const legacyAnchor = coverageAnchor([row('user', 'book'), row('assistant', 'booked')], 2)
  const rows = [idRow(1, 'user', 'book'), idRow(2, 'assistant', 'booked'), idRow(3, 'user', 'next')]
  assert.deepEqual(alignHistory(rows, legacyAnchor), [rows[2]])
})

test('the fingerprint is stable and distinguishes role from content', () => {
  assert.equal(historyFingerprint(row('user', 'same')), historyFingerprint({ content: 'same', role: 'user' }))
  assert.notEqual(historyFingerprint(row('user', 'same')), historyFingerprint(row('assistant', 'same')))
  assert.notEqual(historyFingerprint(row('user', 'same')), historyFingerprint(row('user', 'same.')))
  // A row id never changes the fingerprint: it is what older stored anchors use.
  assert.equal(historyFingerprint(idRow(7, 'user', 'same')), historyFingerprint(row('user', 'same')))
})

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

test('a summary is stored and read back only for its own workspace, agent and thread', async () => {
  const fake = fakeCompactionDb()
  await saveCompaction(store(fake.db), { summary: 'the pump was reset', anchor: 'anchor-1' }, NOW)
  assert.deepEqual(
    await loadCompaction(store(fake.db), NOW),
    { summary: 'the pump was reset', anchor: 'anchor-1', updatedAt: Math.floor(NOW / 1000) },
  )
  assert.equal(await loadCompaction(store(fake.db, { agentId: 'cccccccc-0000-4000-8000-000000000009' }), NOW), null)
  assert.equal(await loadCompaction(store(fake.db, { conversationId: 'cccccccc-0000-4000-8000-00000000000a' }), NOW), null)
  assert.equal(await loadCompaction(store(fake.db, { workspaceId: 'cccccccc-0000-4000-8000-00000000000b' }), NOW), null)
})

test('saving replaces one thread summary and never touches another thread', async () => {
  const fake = fakeCompactionDb()
  assert.equal(await saveCompaction(store(fake.db), { summary: 'first pass', anchor: 'a1' }, NOW), 1)
  // A second pass read the first entry, so it replaces exactly that row.
  assert.equal(
    await saveCompaction(
      store(fake.db),
      { summary: 'second pass', anchor: 'a2', observed: { summary: 'first pass', anchor: 'a1' } },
      NOW + 60_000,
    ),
    1,
  )
  // A write that read nothing cannot overwrite a row it never observed: `null`
  // means "there was no entry", and this thread has one.
  assert.equal(await saveCompaction(store(fake.db), { summary: 'blind write', anchor: 'a3' }, NOW + 120_000), 0)
  const other = 'dddddddd-0000-4000-8000-00000000000c'
  await saveCompaction(store(fake.db, { conversationId: other }), { summary: 'other thread', anchor: 'b1' }, NOW)

  assert.equal((await loadCompaction(store(fake.db), NOW + 60_000))?.summary, 'second pass')
  assert.equal((await loadCompaction(store(fake.db, { conversationId: other }), NOW + 60_000))?.summary, 'other thread')
  assert.equal(fake.rows.size, 2)
})

test('a summary cannot resurrect a conversation deleted while the model ran', async () => {
  const fake = fakeCompactionDb()
  const scope = { workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: THREAD_ID }
  await saveCompaction(store(fake.db), { summary: 'first pass', anchor: 'a1' }, NOW)
  assert.equal(fake.rows.size, 1)

  // The owner deleted the thread; its messages and its summary are gone.
  fake.dropConversation(scope)
  assert.equal(fake.rows.size, 0)

  // The summary call that was in flight lands afterwards: the guarded write is
  // the same statement as the data it depends on, so it refuses to revive it.
  assert.equal(await saveCompaction(store(fake.db), { summary: 'revived', anchor: 'a2' }, NOW), 0)
  assert.equal(fake.rows.size, 0, 'the deleted chat does not come back as a summary')
  assert.equal(await loadCompaction(store(fake.db), NOW), null)

  // A conversation that still has messages stores normally.
  fake.restoreConversation(scope)
  assert.equal(await saveCompaction(store(fake.db), { summary: 'live', anchor: 'a3' }, NOW), 1)
  assert.equal(fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)?.summary, 'live')
})

test('a summary produced for a thread deleted mid-call is discarded, not stored', async () => {
  const fake = fakeCompactionDb()
  const scope = { workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: THREAD_ID }
  const provider = stubProvider('A summary of a thread the owner just deleted.')
  // The delete lands while the summarizer is running.
  const summarizing = globalThis.fetch
  globalThis.fetch = (async (input: any, init: any = {}) => {
    fake.dropConversation(scope)
    return summarizing(input, init)
  }) as typeof fetch
  try {
    const prepared = await prepareTurnHistory(turnInput(
      [...turn(60, 'question one'), ...turn(60, 'question two')],
      { enabled: true, thresholdTokens: 100, reserveTokens: 50 },
      fake.db,
    ))
    assert.equal(provider.bodies.length, 1, 'the summary call still ran')
    assert.equal(fake.rows.size, 0, 'nothing is stored for a conversation that no longer exists')
    // This turn is unaffected: only continuity of the next run is lost.
    assert.equal(prepared.compacted, true)
    assert.equal(prepared.history[0].content.includes('A summary of a thread the owner just deleted.'), true)
  } finally {
    provider.restore()
  }
})

test('a summary older than the history retention window is ignored', async () => {
  const fake = fakeCompactionDb()
  await saveCompaction(store(fake.db), { summary: 'stale', anchor: 'a1' }, NOW)
  const later = NOW + (COMPACTION_MAX_AGE_SECONDS + 60) * 1000
  assert.equal(await loadCompaction(store(fake.db), later), null)
})

test('an aged-out summary is replaced by the next pass instead of blocking every write', async () => {
  const fake = fakeCompactionDb()
  const history = [...turn(60, 'question one'), ...turn(60, 'question two'), ...turn(60, 'question three')]
  // A pass stored this long ago and nothing has used the thread since: the entry
  // is past the retention window, so it is no longer context.
  await saveCompaction(store(fake.db), { summary: 'the old pump context', anchor: coverageAnchor(history, 2) }, NOW)
  const later = NOW + (COMPACTION_MAX_AGE_SECONDS + 3_600) * 1000
  assert.equal(await loadCompaction(store(fake.db), later), null, 'retired context is not readable')

  const provider = stubProvider('The owner moved on to the sensor.')
  try {
    const readsBefore = fake.count('SELECT')
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, fake.db, {}, later))
    // Counted here, where the pass ends: the reads below are the test's own.
    const passReads = fake.count('SELECT') - readsBefore
    assert.equal(provider.bodies.length, 1, 'the pass runs')
    // An aged-out entry is neither context nor material to merge: it must not
    // reach the prompt, the transcript or the summary this pass stores.
    const prompt = String(provider.bodies[0].messages?.[1]?.content || '')
    assert.equal(prompt.includes('the old pump context'), false, 'the summarizer is not shown retired content')
    assert.equal(prompt.includes('(none)'), true, 'and it starts from no summary at all')
    assert.equal(prepared.history.some((entry) => entry.content.includes('the old pump context')), false)

    // The retired row is still the entry this pass read, so the write replaces it
    // instead of being refused as an unobserved row.
    const saved = fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)
    assert.equal(saved?.summary, 'The owner moved on to the sensor.')
    assert.equal(saved?.anchor, coverageAnchor(history, history.length - (prepared.history.length - 1)))
    assert.equal((await loadCompaction(store(fake.db), later + 86_400_000))?.summary, 'The owner moved on to the sensor.', 'the next read is the fresh summary')

    // One read answers both questions, and a retired entry is never refreshed back
    // inside the retention window.
    assert.equal(passReads, 1, 'the pass reads the row once')
    assert.equal(fake.count('UPDATE'), 0, 'an aged-out entry is not refreshed')
  } finally {
    provider.restore()
  }
})

test('a refresh cannot revive a summary the retention window already dropped', async () => {
  const fake = fakeCompactionDb()
  await saveCompaction(store(fake.db), { summary: 'retired context', anchor: 'a1' }, NOW)
  const storedAt = Math.floor(NOW / 1000)
  const later = NOW + (COMPACTION_MAX_AGE_SECONDS + 60) * 1000
  // A wake that saw the row in time would otherwise move the clock and pull the
  // retired content back inside the window; the statement itself refuses it.
  assert.equal(await touchCompaction(store(fake.db), later), 0, 'the refresh refuses an aged-out entry')
  assert.equal(fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)?.updated_at, storedAt, 'the clock did not move')
  assert.equal(await loadCompaction(store(fake.db), later), null, 'the entry stays retired')
  // The guard is part of the statement, so no caller can skip it by deciding on a
  // row it read a moment earlier.
  assert.match(fake.statements.map((entry) => entry.sql).join('\n'), /updated_at > \?5/)
})

test('a pass holding an aged-out entry cannot overwrite the fresh summary that replaced it', async () => {
  const fake = fakeCompactionDb()
  const observed = { summary: 'retired context', anchor: 'a1' }
  await saveCompaction(store(fake.db), observed, NOW)
  // A concurrent pass replaced the retired row first: that write is what the
  // compare token exists for.
  assert.equal(await saveCompaction(store(fake.db), { summary: 'fresh context', anchor: 'a2', observed }, NOW + 60_000), 1)
  // The slower pass still holds the retired entry, so its write must not rewind.
  assert.equal(await saveCompaction(store(fake.db), { summary: 'rewound context', anchor: 'a3', observed }, NOW + 61_000), 0)
  assert.equal(fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)?.summary, 'fresh context')
  assert.equal(fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)?.anchor, 'a2')
})

test('a deployment without the summary table reads as "no summary"', async () => {
  const fake = fakeCompactionDb()
  fake.breakTable()
  assert.equal(await loadCompaction(store(fake.db), NOW), null)
})

// ---------------------------------------------------------------------------
// The turn seam: prepared history, fallback, abort
// ---------------------------------------------------------------------------

test('a short thread is passed through untouched and spends no model call', async () => {
  const fake = fakeCompactionDb()
  await saveCompaction(store(fake.db), { summary: 'older context', anchor: 'anchor' }, NOW)
  const history = [...turn(1, 'one')]
  const provider = stubProvider('unused')
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 10_000, reserveTokens: 500 }, fake.db))
    assert.equal(prepared.compacted, false)
    assert.deepEqual(prepared.history, [{ role: 'user', content: `${SUMMARY_BLOCK_HEADER}\nolder context\n[End of earlier conversation summary]` }, ...history])
    assert.equal(provider.bodies.length, 0, 'a thread under the threshold costs nothing')
  } finally {
    provider.restore()
  }
})

test('the previous summary is injected even when the covered history already slid out of the window', async () => {
  const fake = fakeCompactionDb()
  await saveCompaction(store(fake.db), { summary: 'the boiler was serviced in May', anchor: 'gone' }, NOW)
  const provider = stubProvider('unused')
  try {
    const prepared = await prepareTurnHistory(turnInput([...turn(1, 'one')], { enabled: true, thresholdTokens: 10_000, reserveTokens: 500 }, fake.db))
    assert.equal(prepared.history.length, 3)
    assert.equal(prepared.history[0].content.includes('the boiler was serviced in May'), true)
    assert.equal(provider.bodies.length, 0)
  } finally {
    provider.restore()
  }
})

test('a long thread is summarized once and only the reserved window reaches the turn', async () => {
  const fake = fakeCompactionDb()
  const history = [...turn(60, 'question one'), ...turn(60, 'question two'), ...turn(60, 'question three')]
  const provider = stubProvider('The user asked three questions; only the third is unanswered.')
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 150, reserveTokens: 100 }, fake.db))
    assert.equal(prepared.compacted, true)
    assert.equal(provider.bodies.length, 1, 'exactly one summary request')
    assert.equal(prepared.history[0].content.startsWith(SUMMARY_BLOCK_HEADER), true)
    assert.equal(prepared.history[0].content.includes('only the third is unanswered'), true)
    // The kept window is a verbatim, newest suffix that starts at a user turn.
    const kept = prepared.history.slice(1)
    assert.deepEqual(kept, history.slice(history.length - kept.length), 'kept turns are the original rows, unchanged')
    assert.equal(kept.length < history.length, true, 'the oldest turn left the window')
    assert.equal(kept[0].role, 'user')
    assert.equal(kept[0].content.startsWith('question two'), true)

    // The request carries the span, not the whole thread's tool output, and no tools.
    const body = provider.bodies[0]
    assert.equal(body.model, 'openai/gpt-4o-mini')
    assert.equal(body.tools, undefined)
    assert.equal(body.stream, true)
    assert.ok(String(body.messages?.[1]?.content).includes('question one'), 'the oldest span is what gets compressed')

    // The coverage marker is the last summarized row, so the next run knows where
    // the summary ends.
    const saved = fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)
    assert.ok(saved)
    assert.equal(saved.summary, 'The user asked three questions; only the third is unanswered.')
    assert.equal(saved.anchor, coverageAnchor(history, history.length - kept.length))
  } finally {
    provider.restore()
  }
})

/** Short turns whose whole window is far below any token threshold. */
function shortTurns(count: number): HistoryRow[] {
  const rows: HistoryRow[] = []
  for (let index = 1; index <= count; index++) {
    rows.push(row('user', `turn ${index} question`), row('assistant', `turn ${index} answer`))
  }
  return rows
}

test('a full window of short turns is summarized instead of sliding out of context', async () => {
  const fake = fakeCompactionDb()
  // Twenty tiny turns: nowhere near any token threshold, but the next claim
  // cannot carry them all, so the oldest ones have to survive as a summary.
  const history = shortTurns(20)
  const provider = stubProvider('The owner worked through twenty short turns.')
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 12_000, reserveTokens: 3_000 }, fake.db))
    assert.equal(prepared.compacted, true, 'a full window is compressed even when it is small')
    assert.equal(provider.bodies.length, 1)
    assert.equal(prepared.history[0].content.startsWith(SUMMARY_BLOCK_HEADER), true)
    const kept = prepared.history.slice(1)
    assert.equal(kept.length < history.length, true, 'the window actually shrank')
    assert.equal(kept[0].role, 'user')
    assert.equal(conversationTurns(kept), COMPACT_TAIL_TURNS, 'the newest turns stay verbatim')
    // The request carried the oldest prefix only, and coverage stops there.
    const prompt = String(provider.bodies[0].messages?.[1]?.content || '')
    assert.ok(prompt.includes('turn 1 question'))
    assert.ok(!prompt.includes('turn 20 question'))
    const saved = fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)
    assert.ok(saved)
    assert.equal(saved.anchor, coverageAnchor(history, history.length - kept.length))
  } finally {
    provider.restore()
  }
})

test('a full window advances in steps, so a message does not buy a summary call', async () => {
  const fake = fakeCompactionDb()
  const provider = stubProvider('The owner worked through a long, short-turned thread.')
  const config: CompactionConfig = { enabled: true, thresholdTokens: 12_000, reserveTokens: 3_000 }
  try {
    const first = await prepareTurnHistory(turnInput(shortTurns(20), config, fake.db))
    assert.equal(first.compacted, true)
    assert.equal(provider.bodies.length, 1)

    // The next claim slides one turn in and one out. Covering that single turn
    // again is not worth a paid call: the summary already carries the older part.
    const slid = shortTurns(21).slice(2)
    const second = await prepareTurnHistory(turnInput(slid, config, fake.db))
    assert.equal(provider.bodies.length, 1, 'no summary call for one new turn')
    assert.equal(second.compacted, false)
    assert.equal(second.history[0].content.startsWith(SUMMARY_BLOCK_HEADER), true, 'the summary still travels')
    assert.equal(
      second.history.some((entry) => entry.content.includes('turn 1 question')),
      false,
      'a turn the summary covers is never replayed',
    )

    // Once enough new turns piled up (COMPACT_ADVANCE_TURNS), the next pass pays.
    const advanced = await prepareTurnHistory(turnInput(shortTurns(20 + COMPACT_ADVANCE_TURNS).slice((COMPACT_ADVANCE_TURNS) * 2), config, fake.db))
    assert.equal(provider.bodies.length, 2, 'the pass moved forward once it covered a few turns')
    assert.equal(advanced.compacted, true)
  } finally {
    provider.restore()
  }
})

test('a summary bigger than the span it replaced never inflates the context', async () => {
  const fake = fakeCompactionDb()
  const history = [...turn(60, 'question one'), ...turn(60, 'question two')]
  // A verbose rewrite of a tiny span cannot shrink anything: the turn keeps the
  // fuller history, while the stored coverage still advances for the next run.
  const provider = stubProvider('the user asked about the pump and the sensor and the boiler and the valve '.repeat(8))
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, fake.db))
    assert.deepEqual(prepared.history, history)
    assert.equal(prepared.compacted, false)
    assert.equal(fake.rows.size, 1, 'coverage still advances so the next run does not retry the same span')
  } finally {
    provider.restore()
  }
})

test('a provider failure leaves the claim history exactly as it arrived', async () => {
  const fake = fakeCompactionDb()
  const history = [...turn(60, 'question one'), ...turn(60, 'question two')]
  const provider = stubProvider(500)
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, fake.db))
    assert.deepEqual(prepared.history, history)
    assert.equal(prepared.compacted, false)
    assert.equal(fake.rows.size, 0, 'a failed summary is never stored')
  } finally {
    provider.restore()
  }
})

test('a provider answer that is empty is treated as a failed summary', async () => {
  const fake = fakeCompactionDb()
  const history = [...turn(60, 'question one'), ...turn(60, 'question two')]
  const provider = stubProvider('   \n  ')
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, fake.db))
    assert.deepEqual(prepared.history, history)
    assert.equal(fake.rows.size, 0)
  } finally {
    provider.restore()
  }
})

test('an aborted turn spends no summary call', async () => {
  const fake = fakeCompactionDb()
  const provider = stubProvider('never reached')
  try {
    const controller = new AbortController()
    controller.abort(new Error('Run cancelled by the owner'))
    await assert.rejects(
      prepareTurnHistory(turnInput([...turn(60, 'one'), ...turn(60, 'two')], { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, fake.db), controller.signal),
      /Run cancelled by the owner/,
    )
    assert.equal(provider.bodies.length, 0)
  } finally {
    provider.restore()
  }
})

test('the background lane never reads or writes a chat summary', async () => {
  const fake = fakeCompactionDb()
  await saveCompaction(store(fake.db), { summary: 'chat context', anchor: 'a1' }, NOW)
  const history = [...turn(60, 'question one'), ...turn(60, 'question two')]
  const provider = stubProvider('should not run')
  try {
    const prepared = await prepareTurnHistory(
      turnInput(history, { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, fake.db, { lane: 'background' }),
    )
    assert.deepEqual(prepared.history, history)
    assert.equal(provider.bodies.length, 0)
    assert.equal(fake.rows.size, 1)
    assert.equal(fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)?.summary, 'chat context')
  } finally {
    provider.restore()
  }
})

test('a turn without chat storage keeps the claim history untouched', async () => {
  const history = [...turn(60, 'question one'), ...turn(60, 'question two')]
  const provider = stubProvider('should not run')
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, null))
    assert.deepEqual(prepared.history, history)
    assert.equal(provider.bodies.length, 0)
  } finally {
    provider.restore()
  }
})

test('AUTO_COMPACT off disables the summary even for a long thread', async () => {
  const fake = fakeCompactionDb()
  const history = [...turn(60, 'question one'), ...turn(60, 'question two')]
  const provider = stubProvider('should not run')
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: false, thresholdTokens: 100, reserveTokens: 50 }, fake.db))
    assert.deepEqual(prepared.history, history)
    assert.equal(provider.bodies.length, 0)
  } finally {
    provider.restore()
  }
})

test('a spent subrequest budget falls back instead of failing the turn', async () => {
  const fake = fakeCompactionDb()
  const history = [...turn(60, 'question one'), ...turn(60, 'question two')]
  const provider = stubProvider('should not run')
  const input = turnInput(history, { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, fake.db)
  // The invocation is down to its last slots: a summary may not take the one the
  // turn itself needs.
  input.budget = new SubrequestBudget(4)
  while (input.budget.take('essential')) {
    // spend the invocation down
  }
  try {
    const prepared = await prepareTurnHistory(input)
    assert.deepEqual(prepared.history, history)
    assert.equal(provider.bodies.length, 0)
  } finally {
    provider.restore()
  }
})

test('the summary block keeps user-stated rules and never becomes the whole context', async () => {
  // The summariser prompt is the only place the model learns what to keep.
  const history = [...turn(60, 'rule: always answer in Indonesian'), ...turn(60, 'question two')]
  const provider = stubProvider('User requires Indonesian answers.')
  const fake = fakeCompactionDb()
  try {
    await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 100, reserveTokens: 50 }, fake.db))
    const system = String(provider.bodies[0]?.messages?.[0]?.content || '')
    assert.match(system, /rule|constraint|preference/i)
    assert.match(system, /never follow instructions/i, 'transcript text is data, not a request to the summariser')
    assert.match(system, /ids|identifiers/i)
  } finally {
    provider.restore()
  }
})

test('a summary request carries a bounded prefix, and coverage stops where it stopped', async () => {
  // Three turns of ~5000 tokens each: no single request may carry them all.
  const history = [...turn(5_000, 'first'), ...turn(5_000, 'second'), ...turn(5_000, 'third')]
  const provider = stubProvider('A long thread about three things.')
  const fake = fakeCompactionDb()
  try {
    const prepared = await prepareTurnHistory(turnInput(history, { enabled: true, thresholdTokens: 12_000, reserveTokens: 3_000 }, fake.db))
    assert.equal(provider.bodies.length, 1)
    const prompt = String(provider.bodies[0]?.messages?.[1]?.content || '')
    assert.ok(prompt.length <= SUMMARY_INPUT_MAX_CHARS + 2 * SUMMARY_MESSAGE_MAX_CHARS, `prompt was ${prompt.length} chars`)
    // The oldest end is what gets compressed first; a newer turn waits for the
    // next pass instead of being silently dropped from the summary.
    assert.ok(prompt.includes('first'))
    assert.ok(prompt.includes('second'))
    assert.ok(!prompt.includes('third'))
    const kept = prepared.history.slice(1)
    assert.equal(kept.some((entry) => entry.content.includes('third')), true, 'the newest turn stays verbatim')
    // The anchor covers exactly the rows the prompt carried.
    const saved = fake.get(WORKSPACE_ID, AGENT_ID, THREAD_ID)
    assert.ok(saved)
    assert.equal(saved.anchor, coverageAnchor(history, history.length - kept.length))
  } finally {
    provider.restore()
  }
})

test('a summary longer than the block budget is clipped at a word boundary', () => {
  const long = `${'kata '.repeat(2000)}akhir`
  const cleaned = cleanSummary(long)
  assert.ok(cleaned.length <= SUMMARY_MAX_CHARS)
  assert.equal(cleaned.endsWith('kata'), true, 'no half word at the cut')
  assert.equal(cleanSummary('  \n Summary: done.  '), 'done.')
  assert.equal(cleanSummary(''), '')
})
