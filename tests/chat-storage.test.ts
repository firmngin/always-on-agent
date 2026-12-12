import assert from 'node:assert/strict'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import test from 'node:test'
import { Miniflare } from 'miniflare'
import worker from '../src/index.ts'
import { deriveWakeSigningKey, wakeCanonical } from '../src/runtime/wake-auth.ts'

const workspace = randomUUID()
const deployment = randomUUID()
const token = 'fng_aow_chat_storage_test'
const scope = { workspace_id: workspace, agent_id: randomUUID(), conversation_id: randomUUID() }
const path = '/v1/chat-storage'

async function signed(body: object, nonce = randomUUID()) {
  const data = JSON.stringify(body)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const digest = createHash('sha256').update(data).digest('hex')
  const canonical = wakeCanonical('POST', path, timestamp, nonce, digest, deployment, workspace)
  const mac = createHmac('sha256', await deriveWakeSigningKey(token)).update(canonical).digest('hex')
  return new Request('https://worker.example.com' + path, {
    method: 'POST', body: data, headers: {
      'X-Firmngin-Timestamp': timestamp, 'X-Firmngin-Nonce': nonce,
      'X-Firmngin-Deployment-ID': deployment, 'X-Firmngin-Workspace-ID': workspace,
      'X-Firmngin-Body-SHA256': digest, 'X-Firmngin-Signature': 'v1=' + mac,
    },
  })
}

async function fixture(t: test.TestContext) {
  const mf = new Miniflare({
    script: 'addEventListener("fetch", event => event.respondWith(new Response()))',
    d1Databases: ['CHAT_DB'], r2Buckets: ['CHAT_FILES'],
  })
  t.after(() => mf.dispose())
  const env = {
    URL_BACKEND: 'https://api.example.com', WORKER_TOKEN: token,
    WORKER_BASE_URL: 'https://worker.example.com', WORKSPACE_AGENT: {},
    CHAT_DB: await mf.getD1Database('CHAT_DB'), CHAT_FILES: await mf.getR2Bucket('CHAT_FILES'),
  }
  return async (body: object, nonce?: string) =>
    worker.fetch(await signed({ ...scope, ...body }, nonce), env as any, {} as any)
}

test('signed chat storage retries with a fresh nonce and returns full turns in request order', async t => {
  const send = await fixture(t)
  const a = { key: 'msg:' + randomUUID(), value: '📬'.repeat(550_000) }
  const b = { key: 'msg:' + randomUUID(), value: '{"content":"answer"}' }
  const nonce = randomUUID()
  const write = { op: 'put', items: [a, b] }
  assert.equal((await send(write, nonce)).status, 200)
  assert.equal((await send(write, nonce)).status, 409)
  assert.deepEqual(await (await send(write)).json(), { items: [] })
  const read = { op: 'get', items: [{ key: b.key }, { key: a.key }] }
  assert.deepEqual(await (await send(read)).json(), { items: [b, a] })
  assert.equal((await send({ ...read, agent_id: randomUUID() })).status, 404)
  assert.equal((await send({ ...read, conversation_id: randomUUID() })).status, 404)
  assert.equal((await send({ ...read, workspace_id: randomUUID() })).status, 403)
})

test('deleting a conversation clears its D1 messages and R2 objects without touching other threads', async t => {
  const send = await fixture(t)
  const other = randomUUID()
  const file = { key: 'file:' + randomUUID(), value: 'AP+A' }
  const msg = { key: 'msg:' + randomUUID(), value: 'hello' }
  for (const item of [file, msg]) {
    assert.equal((await send({ op: 'put', items: [item] })).status, 200)
    assert.equal((await send({ op: 'put', items: [item], conversation_id: other })).status, 200)
  }
  assert.equal((await send({ op: 'delete', items: [] })).status, 200)
  for (const item of [file, msg]) {
    const lookup = { op: 'get', items: [{ key: item.key }] }
    assert.equal((await send(lookup)).status, 404)
    assert.deepEqual(await (await send({ ...lookup, conversation_id: other })).json(), { items: [item] })
  }
})

test('storage fails closed with missing bindings or a modified signature', async t => {
  const mf = new Miniflare({
    script: 'addEventListener("fetch", event => event.respondWith(new Response()))',
    d1Databases: ['CHAT_DB'], r2Buckets: ['CHAT_FILES'],
  })
  t.after(() => mf.dispose())
  const env = {
    WORKER_TOKEN: token, WORKER_BASE_URL: 'https://worker.example.com', WORKSPACE_AGENT: {},
    URL_BACKEND: 'https://api.example.com',
  }
  const request = await signed({ ...scope, op: 'delete', items: [] })
  assert.equal((await worker.fetch(request.clone(), env as any, {} as any)).status, 503)
  request.headers.delete('X-Firmngin-Signature')
  const configured = { ...env, CHAT_DB: await mf.getD1Database('CHAT_DB'), CHAT_FILES: await mf.getR2Bucket('CHAT_FILES') }
  assert.equal((await worker.fetch(request, configured as any, {} as any)).status, 401)
  const health = await worker.fetch(new Request('https://worker.example.com/'), configured as any, {} as any)
  assert.equal((await health.json()).chat_storage_ready, true)
})
