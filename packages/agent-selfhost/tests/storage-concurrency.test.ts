/**
 * Two agents, one SQLite file, one connection.
 *
 * `node:sqlite` is synchronous, so the runtime opens ONE connection and shares
 * it (docs/self-host.md §10). Two objects therefore share one connection's
 * transaction state: if each object's mutex is all the serialization there is,
 * the second `BEGIN IMMEDIATE` lands inside the first one's transaction and
 * SQLite refuses the whole call — `cannot start a transaction within a
 * transaction`. That is not a slowdown, it is a failed write on an agent that
 * did nothing wrong, and it only happens when two agents are active at once,
 * which is exactly the case a busy workspace is in.
 *
 * The tests below are the two writers that can meet: an object's storage
 * transaction, and the chat-storage `batch()` the Worker runs for recall and
 * compaction.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'

import { openObjectStorage, type ObjectStorage } from '../src/storage.ts'
import { openDatabase, type D1DatabaseLike } from '../src/sqlite.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Files {
  db: D1DatabaseLike
  first: ObjectStorage
  second: ObjectStorage
}

async function fixture(t: TestContext): Promise<Files> {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-selfhost-concurrency-'))
  const db = openDatabase(join(dataDir, 'chat.sqlite'))
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return {
    db,
    first: await openObjectStorage(db, 'w:ws-1:a:agent-1'),
    second: await openObjectStorage(db, 'w:ws-1:a:agent-2'),
  }
}

test('two agents write at the same time and both succeed', async (t) => {
  const { first, second } = await fixture(t)

  // Read-decide-write, with an await in the middle: the shape every object
  // method has (get the inbox, decide, put it back).
  const write = (storage: ObjectStorage, key: string) => storage.transaction(async (txn) => {
    const current = await txn.get<number>(key)
    await sleep(5)
    await txn.put(key, (current ?? 0) + 1)
  })

  await Promise.all([
    write(first, 'steer_inbox_v1'),
    write(second, 'steer_inbox_v1'),
  ])

  assert.equal(await first.get<number>('steer_inbox_v1'), 1)
  assert.equal(await second.get<number>('steer_inbox_v1'), 1)
})

test('a chat-storage batch and an object transaction do not collide', async (t) => {
  const { db, first } = await fixture(t)

  // What `runtime/chat-storage.ts` does on every put: one D1 batch.
  const batch = db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS chat_messages (id TEXT PRIMARY KEY, body TEXT)'),
    db.prepare('INSERT OR REPLACE INTO chat_messages (id, body) VALUES (?1, ?2)').bind('m-1', 'hello'),
  ])

  const transaction = first.transaction(async (txn) => {
    const current = await txn.get<number>('applied_version')
    await sleep(5)
    await txn.put('applied_version', (current ?? 0) + 1)
  })

  const [results] = await Promise.all([batch, transaction])
  assert.equal(results.length, 2)
  assert.equal(await first.get<number>('applied_version'), 1)
})

test('a nested transaction still joins the outer one, so one rollback undoes both', async (t) => {
  const { first } = await fixture(t)

  await first.transaction(async () => {
    await first.put('outer', 1)
    // A nested call is part of the outer transaction, not a second BEGIN.
    await first.transaction(async (txn) => {
      await txn.put('inner', 2)
    })
    throw new Error('rollback both')
  }).catch(() => {})

  assert.equal(await first.get<number>('outer'), undefined, 'the outer write rolled back')
  assert.equal(await first.get<number>('inner'), undefined, 'the nested write went with it')
})

test('a failing writer does not strand the next one', async (t) => {
  const { first, second } = await fixture(t)

  await assert.rejects(first.transaction(async () => {
    throw new Error('boom')
  }), /boom/)

  // The queue behind a failed writer still runs.
  await second.transaction(async (txn) => { await txn.put('after_failure', 'ok') })
  assert.equal(await second.get<string>('after_failure'), 'ok')
})
