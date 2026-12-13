import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { openDatabase, rewritePlaceholders, toBoundValue } from '../src/sqlite.ts'
import { tempDataDir } from './support/harness.ts'

const CHAT_DDL = `CREATE TABLE IF NOT EXISTS chat_messages (
  workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  message_key TEXT NOT NULL, part INTEGER NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, agent_id, conversation_id, message_key, part)
) WITHOUT ROWID`

test('numbered placeholders are rewritten in textual order', () => {
  // The shape of compaction's SUMMARY_TOUCH_SQL: ?4 comes first, ?3 later.
  const rewritten = rewritePlaceholders('UPDATE t SET a = ?4 WHERE b = ?1 AND c = ?2 AND d = ?3 AND a < ?4 AND a > ?5')
  assert.equal(rewritten.sql, 'UPDATE t SET a = ? WHERE b = ? AND c = ? AND d = ? AND a < ? AND a > ?')
  assert.deepEqual(rewritten.order, [4, 1, 2, 3, 4, 5])
  // A '?' or a '?N' inside a literal or comment is not a placeholder.
  assert.deepEqual(rewritePlaceholders("SELECT '?' AS q -- ?9\n").order, [])
})

test('values bind through the allowlist and a non-allowlisted value throws', () => {
  assert.equal(toBoundValue(true), 1)
  assert.equal(toBoundValue(false), 0)
  assert.equal(toBoundValue(null), null)
  assert.throws(() => toBoundValue(undefined), /unsupported bound value/)
  assert.throws(() => toBoundValue({ a: 1 }), /unsupported bound value/)
  assert.throws(() => toBoundValue(Number.NaN), /non-finite number/)
})

test('a statement binds in placeholder order and reports its changes', async () => {
  const db = openDatabase(':memory:')
  await db.prepare('CREATE TABLE t (a TEXT, b TEXT, c TEXT, touched INTEGER, floor INTEGER)').run()
  await db.prepare('INSERT INTO t (a, b, c, touched, floor) VALUES (?, ?, ?, ?, ?)').bind('x', 'y', 'z', 0, 0).run()

  const result = await db
    .prepare('UPDATE t SET touched = ?4 WHERE a = ?1 AND b = ?2 AND c = ?3 AND touched < ?4 AND touched > ?5')
    .bind('x', 'y', 'z', 50, -5)
    .run()
  assert.equal(result.meta.changes, 1)
  assert.equal(await db.prepare('SELECT touched FROM t WHERE a = ?1').bind('x').first('touched'), 50)

  // A value count that does not match the statement is refused, never bound as NULL.
  await assert.rejects(
    async () => db.prepare('SELECT ?1 AS one').bind().all(),
    /takes 1 value\(s\), got 0/,
  )
})

test('batch answers one result per statement and rolls back on failure', async () => {
  const db = openDatabase(':memory:')
  await db.prepare('CREATE TABLE n (k TEXT PRIMARY KEY)').run()
  const results = await db.batch([
    db.prepare('INSERT OR IGNORE INTO n (k) VALUES (?)').bind('a'),
    db.prepare('INSERT OR IGNORE INTO n (k) VALUES (?)').bind('a'),
    db.prepare('SELECT k FROM n'),
  ])
  assert.equal(results.length, 3)
  assert.equal(results[0].meta.changes, 1)
  assert.equal(results[1].meta.changes, 0) // the replay the nonce claim keys on
  assert.deepEqual(results[2].results, [{ k: 'a' }])

  await assert.rejects(
    async () => db.batch([db.prepare('INSERT INTO n (k) VALUES (?)').bind('b'), db.prepare('INSERT INTO missing (k) VALUES (?)').bind('c')]),
    /no such table/,
  )
  assert.deepEqual((await db.prepare('SELECT k FROM n ORDER BY k').all()).results, [{ k: 'a' }])
})

test('first() answers a row, a column, or null', async () => {
  const db = openDatabase(':memory:')
  await db.prepare('CREATE TABLE f (k TEXT, v TEXT)').run()
  assert.equal(await db.prepare('SELECT k FROM f').first(), null)
  await db.prepare('INSERT INTO f (k, v) VALUES (?, ?)').bind('a', 'b').run()
  assert.deepEqual(await db.prepare('SELECT k, v FROM f').first(), { k: 'a', v: 'b' })
  assert.equal(await db.prepare('SELECT k, v FROM f').first('v'), 'b')
})

test('WAL, busy_timeout and foreign keys are on, and rows survive a reopen', async (t) => {
  const file = join(tempDataDir(t), 'chat.sqlite')
  const first = openDatabase(file)
  assert.equal(await first.prepare('PRAGMA journal_mode').first('journal_mode'), 'wal')
  assert.equal(await first.prepare('PRAGMA busy_timeout').first('timeout'), 5000)
  assert.equal(await first.prepare('PRAGMA foreign_keys').first('foreign_keys'), 1)
  await first.prepare(CHAT_DDL).run()
  await first
    .prepare('INSERT INTO chat_messages (workspace_id, agent_id, conversation_id, message_key, part, value, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind('w', 'a', 'c', 'msg:1', 0, '{"content":"hi"}', 16)
    .run()
  first.close()

  const second = openDatabase(file)
  t.after(() => second.close())
  const { results } = await second
    .prepare('SELECT message_key, value FROM chat_messages WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3')
    .bind('w', 'a', 'c')
    .all()
  assert.deepEqual(results, [{ message_key: 'msg:1', value: '{"content":"hi"}' }])
})
