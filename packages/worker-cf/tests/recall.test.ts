/**
 * The recall tool reads this workspace's own D1: no runtime request, no MCP
 * scope, no per-thread round trip. These tests pin what makes that safe:
 *
 *  1. a message is only readable after its parts are joined,
 *  2. the word search never reads the current thread and never reads a chunk,
 *  3. only a stored user/assistant turn is recalled, capped and oldest-first,
 *  4. limit is clamped, so a model cannot ask for the whole database.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RECALL_CHARS,
  RECALL_DEFAULT_LIMIT,
  RECALL_MAX_LIMIT,
  recallLimit,
  recallThreads,
  type AgentChatStore,
} from '../src/runtime/recall.ts'

const WORKSPACE_ID = 'aaaaaaaa-0000-4000-8000-000000000001'
const AGENT_ID = 'aaaaaaaa-0000-4000-8000-000000000002'
const CURRENT_THREAD = 'aaaaaaaa-0000-4000-8000-000000000003'
const OTHER_THREAD = 'aaaaaaaa-0000-4000-8000-000000000004'

type Row = { conversation_id: string, message_key: string, part: number, value: string }

/** Minimal D1 double: answers with canned rows and records the SQL it was given. */
function fakeDb(rows: Row[]) {
  const statements: string[] = []
  const db = {
    prepare(sql: string) {
      statements.push(sql)
      return {
        bind: (..._args: unknown[]) => ({
          all: async () => ({ results: rows }),
        }),
      }
    },
  }
  return { db: db as unknown as D1Database, statements }
}

function store(db: D1Database): AgentChatStore {
  return { db, workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: CURRENT_THREAD }
}

function body(content: string, role = 'assistant', at = '2026-12-13T01:00:00.000Z'): string {
  return JSON.stringify({ content, role, created_at: at })
}

test('a message is readable only after its parts are joined', async () => {
  const full = body('a long answer split across chunks')
  const { db } = fakeDb([
    { conversation_id: OTHER_THREAD, message_key: 'msg:a', part: 1, value: full.slice(10) },
    { conversation_id: OTHER_THREAD, message_key: 'msg:a', part: 0, value: full.slice(0, 10) },
  ])

  const hits = await recallThreads({ ...store(db), threadId: OTHER_THREAD })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].content, 'a long answer split across chunks')
  assert.equal(hits[0].conversation_id, OTHER_THREAD)
})

test('the word search reads part 0 of the agent other threads only', async () => {
  const { db, statements } = fakeDb([
    { conversation_id: OTHER_THREAD, message_key: 'msg:b', part: 0, value: body('VENDING is at 31 degrees') },
    { conversation_id: OTHER_THREAD, message_key: 'msg:c', part: 0, value: body('the freezer door was open') },
    { conversation_id: OTHER_THREAD, message_key: 'msg:d', part: 0, value: body('a tool row', 'tool') },
  ])

  const hits = await recallThreads({ ...store(db), words: 'vending temperature' })
  const sql = statements.join('\n')

  assert.match(sql, /conversation_id <> \?3/, 'the current thread is already in the prompt')
  assert.match(sql, /part = 0/, 'a chunk of a longer value is not parseable JSON')
  // The extract is guarded: a chunk of a longer value is not valid JSON, and one
  // such row would fail the whole read instead of being skipped.
  assert.match(sql, /json_valid\(value\)/)
  assert.match(sql, /CASE WHEN json_valid\(value\) THEN json_extract\(value, '\$\.role'\) END IN \('user', 'assistant'\)/)
  assert.match(sql, /LIKE \?4/)
  assert.match(sql, /LIKE \?5/)

  // The double returns every row, so this proves which turns the tool drops; the
  // LIKE match itself is the database's job.
  assert.deepEqual(hits.map((hit) => hit.content), ['VENDING is at 31 degrees', 'the freezer door was open'])
})

test('recall answers oldest-first, capped, and never on a draft', async () => {
  const { db } = fakeDb([
    { conversation_id: OTHER_THREAD, message_key: 'msg:e', part: 0, value: body('second', 'assistant', '2026-12-13T02:00:00.000Z') },
    { conversation_id: OTHER_THREAD, message_key: 'msg:f', part: 0, value: body('third', 'user', '2026-12-13T03:00:00.000Z') },
    { conversation_id: OTHER_THREAD, message_key: 'msg:g', part: 0, value: body('first', 'user', '2026-12-13T01:00:00.000Z') },
    { conversation_id: OTHER_THREAD, message_key: 'msg:h', part: 0, value: body('   ') },
  ])

  const hits = await recallThreads({ ...store(db), threadId: OTHER_THREAD, limit: 2 })
  assert.deepEqual(hits.map((hit) => hit.content), ['second', 'third'])
})

test('an excerpt is capped so recall stays a pointer', async () => {
  const long = 'x'.repeat(RECALL_CHARS * 2)
  const { db } = fakeDb([
    { conversation_id: OTHER_THREAD, message_key: 'msg:i', part: 0, value: body(long) },
  ])

  const hits = await recallThreads({ ...store(db), threadId: OTHER_THREAD })
  assert.equal(hits[0].content.length, RECALL_CHARS + 1)
  assert.ok(hits[0].content.endsWith('…'))
})

test('limit is clamped to the tool bounds', () => {
  assert.equal(recallLimit(undefined), RECALL_DEFAULT_LIMIT)
  assert.equal(recallLimit(0), RECALL_DEFAULT_LIMIT)
  assert.equal(recallLimit(99), RECALL_MAX_LIMIT)
  assert.equal(recallLimit(3), 3)
})
