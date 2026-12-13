import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openDatabase, type D1DatabaseLike } from '../src/sqlite.ts'
import { openObjectStorage, type ObjectStorage } from '../src/storage.ts'
import { tempDataDir } from './support/harness.ts'

/** One agent's object name (`durableObjectName`, agent.ts:120). */
const OBJECT = 'w:3f2f1c1a-1111-4111-8111-aaaaaaaaaaaa:a:5b4b3c3d-3333-4333-8333-cccccccccccc'

function database(t: TestContext, file = join(tempDataDir(t), 'object.sqlite')): D1DatabaseLike {
  const db = openDatabase(file)
  t.after(() => db.close())
  return db
}

async function storageOf(t: TestContext): Promise<ObjectStorage> {
  return await openObjectStorage(database(t), OBJECT)
}

async function keys(store: ObjectStorage, prefix?: string): Promise<string[]> {
  return [...(await store.list({ prefix })).keys()]
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('values round-trip through JSON, undefined deletes and null is a value', async (t) => {
  const store = await storageOf(t)
  assert.equal(await store.get('never_written'), undefined)
  assert.equal((await store.list()).size, 0)

  await store.put('wake_security_v1', { nonces: { n1: 1 }, events: {}, requests: [] })
  assert.deepEqual(await store.get('wake_security_v1'), { nonces: { n1: 1 }, events: {}, requests: [] })
  await store.put('applied_version', 0)
  assert.equal(await store.get<number>('applied_version'), 0)

  // `null` is a stored value, so it reads back as null instead of as a missing key.
  await store.put('cleared', null)
  assert.equal(await store.get('cleared'), null)

  // Durable Object storage: `put(key, undefined)` deletes the key, and `delete`
  // answers whether a key was actually there.
  await store.put('cleared', undefined)
  assert.equal(await store.get('cleared'), undefined)
  assert.equal(await store.delete('cleared'), false)
  assert.equal(await store.delete('applied_version'), true)
  assert.equal(await store.delete('applied_version'), false)

  // A property holding undefined is the one thing JSON drops without changing what
  // a reader sees, and the Worker's own call records rely on it (`request_id?`).
  await store.put('call_record', { key: 'k', request_id: undefined })
  assert.deepEqual(await store.get('call_record'), { key: 'k' })
})

test('list answers a prefix, and objects sharing the file never share keys', async (t) => {
  const db = database(t)
  const store = await openObjectStorage(db, OBJECT)
  await store.put('run_journal_v2:run:r1', { run_id: 'r1' })
  await store.put('run_journal_v2:call:r1:clairic_extract:abc', { key: 'clairic_extract:abc' })
  await store.put('steer_inbox_v1', { items: [] })

  assert.deepEqual(await keys(store), ['run_journal_v2:call:r1:clairic_extract:abc', 'run_journal_v2:run:r1', 'steer_inbox_v1'])
  assert.deepEqual(await keys(store, 'run_journal_v2:run'), ['run_journal_v2:run:r1'])
  assert.deepEqual((await store.list({ prefix: 'run_journal_v2:run' })).get('run_journal_v2:run:r1'), { run_id: 'r1' })
  assert.deepEqual(await keys(store, 'nothing'), [])

  // A prefix is matched literally: `_` is a key character, not a LIKE wildcard, or
  // `run_journal_v2` would also select a key spelled `runXjournalXv2`.
  await store.put('aXb', 1)
  assert.deepEqual(await keys(store, 'a_b'), [])

  const other = await openObjectStorage(db, 'w:another-workspace:a:another-agent')
  assert.deepEqual(await keys(other), [])
})

test('a value JSON cannot carry is refused, and nothing is written', async (t) => {
  const store = await storageOf(t)
  const cyclic: Record<string, unknown> = { key: 'k' }
  cyclic.self = cyclic
  const refusals: Array<[string, unknown, RegExp]> = [
    ['not_finite', { n: Number.NaN }, /non-finite number \(NaN\) reads back as null/],
    ['infinite', { n: Number.POSITIVE_INFINITY }, /non-finite number \(Infinity\) reads back as null/],
    ['big', { n: 1n }, /bigint has no JSON form/],
    ['callback', { f: () => 'no' }, /function has no JSON form/],
    ['stamped', { at: new Date(0) }, /Date object reads back as a plain object/],
    ['indexed', { m: new Map() }, /Map object reads back as a plain object/],
    ['holey', [1, undefined], /an array item of undefined reads back as null/],
    ['cyclic', cyclic, /cyclic reference has no JSON form/],
  ]
  for (const [key, value, reason] of refusals) {
    await assert.rejects(async () => await store.put(key, value), reason)
    assert.equal(await store.get(key), undefined, `${key} must not have been stored`)
  }
  // A refusal is not a wedged connection: the object still works afterwards.
  await store.put('last_wake_at', '2026-01-01T00:00:00.000Z')
  assert.equal(await store.get('last_wake_at'), '2026-01-01T00:00:00.000Z')
})

test('a nested transaction joins the outer one: one BEGIN, one rollback for both', async (t) => {
  const inner = openDatabase(join(tempDataDir(t), 'object.sqlite'))
  t.after(() => inner.close())
  let begins = 0
  const counted: D1DatabaseLike = {
    prepare(sql) {
      // A second BEGIN on one connection is what SQLite refuses, so counting them
      // is the direct check that the nested closure did not open its own.
      if (sql === 'BEGIN IMMEDIATE') begins += 1
      return inner.prepare(sql)
    },
    batch(statements) {
      return inner.batch(statements)
    },
    close() {
      inner.close()
    },
  }
  const store = await openObjectStorage(counted, OBJECT)

  await assert.rejects(
    async () =>
      await store.transaction(async (txn) => {
        await txn.put('pending_reports_v1', { run_id: 'r1' })
        await store.transaction(async (nested) => {
          // One transaction, not two: the nested closure reads the outer write.
          assert.deepEqual(await nested.get('pending_reports_v1'), { run_id: 'r1' })
          await nested.put('steer_inbox_v1', { conversation_id: 'c1' })
        })
        assert.equal(begins, 1, 'the outer closure is the only one that began a transaction')
        assert.deepEqual(await txn.get('steer_inbox_v1'), { conversation_id: 'c1' })
        throw new Error('roll back both')
      }),
    /roll back both/,
  )

  assert.equal(await store.get('pending_reports_v1'), undefined)
  assert.equal(await store.get('steer_inbox_v1'), undefined)
  // The failed closure left no transaction open behind it.
  await store.put('applied_version', 3)
  assert.equal(await store.get('applied_version'), 3)
})

test('two concurrent transactions serialize: the second body starts after the first ends', async (t) => {
  const store = await storageOf(t)
  const events: string[] = []
  const first = store.transaction(async (txn) => {
    events.push('first:start')
    await txn.put('last_wake_at', '2026-01-01T00:00:00.000Z')
    await sleep(20) // a suspension point a second execution could otherwise slip through
    events.push('first:end')
  })
  const second = store.transaction(async (txn) => {
    events.push('second:start')
    assert.equal(await txn.get('last_wake_at'), '2026-01-01T00:00:00.000Z')
    events.push('second:end')
  })
  await Promise.all([first, second])
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start', 'second:end'])
})

test('values live in the file, not in memory: a reopen still has them', async (t) => {
  const file = join(tempDataDir(t), 'object.sqlite')
  const before = openDatabase(file)
  const written = await openObjectStorage(before, OBJECT)
  await written.put('wake_security_v1', { nonces: { n1: 1 }, events: {}, requests: [] })
  before.close()

  const reopened = openDatabase(file)
  t.after(() => reopened.close())
  const after = await openObjectStorage(reopened, OBJECT)
  assert.deepEqual(await after.get('wake_security_v1'), { nonces: { n1: 1 }, events: {}, requests: [] })
})
