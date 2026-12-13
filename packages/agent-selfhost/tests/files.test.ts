import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createFilesBucket, safeObjectKey } from '../src/files.ts'
import { tempDataDir } from './support/harness.ts'

const KEY = 'chat/3f2f1c1a-1111-4111-8111-aaaaaaaaaaaa/5b4b3c3d-3333-4333-8333-cccccccccccc/6c5c4d4e-4444-4444-8444-dddddddddddd/file:7d6d5e5f-5555-4555-8555-eeeeeeeeeeee'

test('bytes round-trip through the scoped on-disk layout', async (t) => {
  const dataDir = tempDataDir(t)
  const bucket = createFilesBucket(dataDir)
  const bytes = new Uint8Array([0, 1, 2, 250, 255])
  const stored = await bucket.put(KEY, bytes)
  assert.equal(stored.size, 5)
  assert.ok(existsSync(join(dataDir, 'files', ...KEY.split('/'))), 'the key is the path under <DATA_DIR>/files')

  const object = await bucket.get(KEY)
  assert.ok(object)
  assert.equal(object.size, 5)
  assert.deepEqual(new Uint8Array(await object.arrayBuffer()), bytes)
  // The Worker cancels the reader instead of consuming it (chat-storage.ts:132).
  await object.body.cancel()

  await bucket.delete(KEY)
  assert.equal(await bucket.get(KEY), null)
})

test('list answers a prefix and reports truncation', async (t) => {
  const bucket = createFilesBucket(tempDataDir(t))
  const scope = 'chat/w/a/c/'
  for (const key of ['msg:1', 'msg:2', 'msg:3']) await bucket.put(scope + key, new Uint8Array([1]))
  await bucket.put('chat/w/other/c/msg:4', new Uint8Array([1]))

  const page = await bucket.list({ prefix: scope, limit: 2 })
  assert.deepEqual(page.objects.map((object) => object.key), [scope + 'msg:1', scope + 'msg:2'])
  assert.equal(page.truncated, true)

  const all = await bucket.list({ prefix: scope })
  assert.deepEqual(all.objects.map((object) => object.key), [scope + 'msg:1', scope + 'msg:2', scope + 'msg:3'])
  assert.equal(all.truncated, false)

  await bucket.delete(all.objects.map((object) => object.key))
  assert.deepEqual((await bucket.list({ prefix: scope })).objects, [])
})

test('a key that could escape the data directory fails closed', async (t) => {
  const bucket = createFilesBucket(tempDataDir(t))
  for (const key of ['../etc/passwd', 'chat/../../etc/passwd', '/etc/passwd', 'chat/w/a/c/../x', 'chat/w/a/c/msg:\u0000', 'chat\\w']) {
    assert.throws(() => safeObjectKey(key), /files: refusing key/, key)
    await assert.rejects(async () => bucket.get(key), /files: refusing key/)
    await assert.rejects(async () => bucket.put(key, new Uint8Array([1])), /files: refusing key/)
  }
  assert.equal(await bucket.get('chat/w/a/c/msg:missing'), null)
})
