import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import worker from '../../worker-cf/src/index.ts'
import {
  AGENT_ID, CONVERSATION_ID, WORKSPACE_ID,
  chatBody, listen, postChatStorage, shimWorker, signedChatHeaders, tempDataDir,
} from './support/harness.ts'

test('a msg: value round-trips through SQLite and a replayed nonce is refused', async (t) => {
  const dataDir = tempDataDir(t)
  const shim = shimWorker(dataDir)
  t.after(() => shim.db.close())
  const bridge = await listen(t, { worker, env: shim.env })

  const key = `msg:${crypto.randomUUID()}`
  const putBody = chatBody('put', [{ key, value: 'hello from the self-hosted bridge' }])
  const putHeaders = await signedChatHeaders(putBody)
  const put = await postChatStorage(bridge.url, putBody, putHeaders)
  assert.equal(put.status, 200)
  assert.deepEqual(put.body, { items: [] })

  // The value is a row in the SQLite database the Worker writes, split into parts.
  const stored = await shim.db
    .prepare('SELECT message_key, part, value FROM chat_messages WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3')
    .bind(WORKSPACE_ID, AGENT_ID, CONVERSATION_ID)
    .all()
  assert.deepEqual(stored.results, [{ message_key: key, part: 0, value: 'hello from the self-hosted bridge' }])

  const getBody = chatBody('get', [{ key }])
  const read = await postChatStorage(bridge.url, getBody, await signedChatHeaders(getBody))
  assert.equal(read.status, 200)
  assert.deepEqual(read.body, { items: [{ key, value: 'hello from the self-hosted bridge' }] })

  // The exact signed request again: the nonce was claimed in the batch above.
  const replay = await postChatStorage(bridge.url, putBody, putHeaders)
  assert.equal(replay.status, 409)
  assert.deepEqual(replay.body, { ok: false, error: 'NONCE_REUSED' })
})

test('a file: value round-trips through the files driver', async (t) => {
  const dataDir = tempDataDir(t)
  const shim = shimWorker(dataDir)
  t.after(() => shim.db.close())
  const bridge = await listen(t, { worker, env: shim.env })

  const key = `file:${crypto.randomUUID()}`
  const value = Buffer.from('binary attachment bytes').toString('base64')
  const putBody = chatBody('put', [{ key, value }])
  const put = await postChatStorage(bridge.url, putBody, await signedChatHeaders(putBody))
  assert.equal(put.status, 200)

  const objectKey = ['chat', WORKSPACE_ID, AGENT_ID, CONVERSATION_ID, key].join('/')
  assert.ok(existsSync(join(dataDir, 'files', ...objectKey.split('/'))), 'the R2 key is the path under <DATA_DIR>/files')

  const getBody = chatBody('get', [{ key }])
  const read = await postChatStorage(bridge.url, getBody, await signedChatHeaders(getBody))
  assert.equal(read.status, 200)
  assert.deepEqual(read.body, { items: [{ key, value }] })

  const deleteBody = chatBody('delete', [{ key }])
  const deleted = await postChatStorage(bridge.url, deleteBody, await signedChatHeaders(deleteBody))
  assert.equal(deleted.status, 200)
  assert.equal(await shim.files.get(objectKey), null)
})

test('an unsigned chat-storage call is refused', async (t) => {
  const dataDir = tempDataDir(t)
  const shim = shimWorker(dataDir)
  t.after(() => shim.db.close())
  const bridge = await listen(t, { worker, env: shim.env })

  const body = chatBody('get', [{ key: `msg:${crypto.randomUUID()}` }])
  const unsigned = await postChatStorage(bridge.url, body, { 'content-type': 'application/json' })
  assert.equal(unsigned.status, 401)
  assert.deepEqual(unsigned.body, { ok: false, error: 'INVALID_WAKE_SIGNATURE' })
})
