/**
 * Recall contract: chronology, JSON safety, bounds (unit seam).
 *
 * `recall_thread` reads this workspace's D1 directly, so the query *is* the
 * contract. What these tests pin:
 *
 *  1. a thread read takes its newest page by the message's own `created_at`, not
 *     by `message_key` — a key is a random uuid, and ordering by it over a bound
 *     returns an arbitrary slice of a long thread, dropping the newest turns;
 *  2. every `json_extract` is guarded by `json_valid`: a chunk of a longer value
 *     is not JSON, and one such row would fail the whole read instead of being
 *     skipped (so a single long message used to make recall unusable);
 *  3. reads are bounded (newest messages, joined parts, value size, matching
 *     rows) and read-only: no backend call, no write, no whole-database scan of
 *     values the tool cannot quote;
 *  4. a search never answers with the current thread, and a message is only
 *     recalled after its parts are joined.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RECALL_MAX_MESSAGES,
  RECALL_MAX_PARTS,
  RECALL_SEARCH_MAX_BYTES,
  RECALL_SEARCH_ROWS,
  recallThreads,
  type AgentChatStore,
} from '../src/runtime/recall.ts'
import { fakeRecallDb } from './support/fake-continuity-d1.ts'

const WORKSPACE_ID = 'eeeeeeee-0000-4000-8000-000000000001'
const AGENT_ID = 'eeeeeeee-0000-4000-8000-000000000002'
const CURRENT_THREAD = 'eeeeeeee-0000-4000-8000-000000000003'
const OTHER_THREAD = 'eeeeeeee-0000-4000-8000-000000000004'

function store(db: D1Database): AgentChatStore {
  return { db, workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: CURRENT_THREAD }
}

function body(content: string, role = 'assistant', at = '2026-12-13T01:00:00.000Z'): string {
  return JSON.stringify({ content, role, created_at: at })
}

test('a thread read takes its newest page in chronology, not by message_key', async () => {
  // The keys sort the opposite way to the timestamps: ordering by key would keep
  // the wrong end of the thread, which is the whole point of the bound.
  const fake = fakeRecallDb([
    { conversation_id: OTHER_THREAD, message_key: 'msg:ffff', part: 0, value: body('newest', 'assistant', '2026-12-13T03:00:00.000Z') },
    { conversation_id: OTHER_THREAD, message_key: 'msg:0000', part: 0, value: body('oldest', 'user', '2026-12-13T01:00:00.000Z') },
    { conversation_id: OTHER_THREAD, message_key: 'msg:aaaa', part: 0, value: body('middle', 'user', '2026-12-13T02:00:00.000Z') },
  ])

  const hits = await recallThreads({ ...store(fake.db), threadId: OTHER_THREAD, limit: 2 })
  assert.deepEqual(hits.map((hit) => hit.content), ['middle', 'newest'], 'the newest two turns, oldest-first')

  const sql = fake.sql()
  assert.match(sql, /ORDER BY created_at DESC, message_key DESC LIMIT \?4/, 'the page is chosen by time')
  assert.match(sql, /ORDER BY page\.created_at, page\.message_key, m\.part LIMIT \?5/)
  assert.equal(sql.includes('ORDER BY message_key, part'), false, 'a random uuid is not a clock')
  // Both bounds are passed as values, so neither can be widened by a caller.
  const args = fake.args()
  assert.deepEqual(args.slice(-2), [RECALL_MAX_MESSAGES, RECALL_MAX_PARTS])
  assert.ok(RECALL_MAX_MESSAGES < RECALL_MAX_PARTS)
})

test('a chunk that is not JSON cannot fail the search, and every extract is guarded', async () => {
  const long = body('x'.repeat(600_000), 'user')
  const fake = fakeRecallDb([
    // part 0 of a message split into chunks: the head of a JSON body, so parsing
    // it (or extracting from it) fails — the row has to be skipped, not thrown.
    { conversation_id: OTHER_THREAD, message_key: 'msg:long', part: 0, value: long.slice(0, 500_000) },
    { conversation_id: OTHER_THREAD, message_key: 'msg:long', part: 1, value: long.slice(500_000) },
    { conversation_id: OTHER_THREAD, message_key: 'msg:small', part: 0, value: body('the pump was reset') },
  ])

  const hits = await recallThreads({ ...store(fake.db), words: 'pump' })
  assert.deepEqual(hits.map((hit) => hit.content), ['the pump was reset'], 'the unparseable chunk is skipped')

  const sql = fake.sql()
  assert.match(sql, /json_valid\(value\)/, 'the guard is what keeps one long message from failing the read')
  const guards = (sql.match(/json_valid\(value\)/g) || []).length
  const extracts = (sql.match(/json_extract\(value/g) || []).length
  assert.ok(guards >= extracts, `${guards} guards for ${extracts} extracts`)
  assert.match(sql, /CASE WHEN json_valid\(value\) THEN json_extract\(value, '\$\.role'\) END IN \('user', 'assistant'\)/)
})

test('a long message is still readable by thread, because its parts are joined', async () => {
  const full = body('the pump answered after the restart', 'assistant', '2026-12-13T02:00:00.000Z')
  const fake = fakeRecallDb([
    { conversation_id: OTHER_THREAD, message_key: 'msg:big', part: 1, value: full.slice(8) },
    { conversation_id: OTHER_THREAD, message_key: 'msg:big', part: 0, value: full.slice(0, 8) },
  ])

  const hits = await recallThreads({ ...store(fake.db), threadId: OTHER_THREAD })
  assert.deepEqual(hits.map((hit) => hit.content), ['the pump answered after the restart'])
})

test('a search is bounded and its words are literal', async () => {
  const fake = fakeRecallDb([])

  await recallThreads({ ...store(fake.db), words: '100% pump_x' })
  const sql = fake.sql()
  const args = fake.args()

  // A word is data: `%` and `_` match themselves instead of widening the search.
  assert.ok(args.includes('%100\\%%'), `args were ${JSON.stringify(args)}`)
  assert.ok(args.includes('%pump\\_x%'))
  assert.match(sql, /LIKE \?4 ESCAPE '\\'/)
  assert.match(sql, /LIKE \?5 ESCAPE '\\'/)

  // Bounded on both axes: the value size the tool can quote, and the rows it reads.
  assert.match(sql, /bytes <= \?6/)
  assert.match(sql, /ORDER BY created_at DESC LIMIT \?7/)
  assert.ok(args.includes(RECALL_SEARCH_MAX_BYTES))
  assert.ok(args.includes(RECALL_SEARCH_ROWS))
  assert.match(sql, /conversation_id <> \?3/, 'the current thread is already in the prompt')
})

test('a search never answers with the current thread, even if the database returns it', async () => {
  const fake = fakeRecallDb([
    { conversation_id: CURRENT_THREAD, message_key: 'msg:self', part: 0, value: body('the pump is in this thread') },
    { conversation_id: OTHER_THREAD, message_key: 'msg:other', part: 0, value: body('the pump was reset elsewhere') },
  ])

  const hits = await recallThreads({ ...store(fake.db), words: 'pump' })
  assert.deepEqual(hits.map((hit) => hit.conversation_id), [OTHER_THREAD], 'the current thread is never "other context"')
})

test('a thread read is scoped to the store it was given', async () => {
  const fake = fakeRecallDb([])
  await recallThreads({ ...store(fake.db), threadId: OTHER_THREAD })

  const args = fake.args()
  assert.deepEqual(args.slice(0, 3), [WORKSPACE_ID, AGENT_ID, OTHER_THREAD], 'workspace, agent and thread are all bound')
})
