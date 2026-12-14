import assert from 'node:assert/strict'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import test from 'node:test'
import { Miniflare } from 'miniflare'
import worker from '../src/index.ts'
import { deriveWakeSigningKey, wakeCanonical } from '../src/runtime/wake-auth.ts'
import { loadCompaction, saveCompaction } from '../src/runtime/compaction.ts'

/**
 * Miniflare 5 replaced the flat V4 options with one wrangler-shaped worker
 * config per entry (see MiniflareWorkerConfig in its .d.ts). `config` is strict:
 * `script`/`d1Databases`/`r2Buckets` are rejected, the bindings move into `env`.
 */
function miniflare(): Miniflare {
  return new Miniflare({
    workers: [{
      config: {
        name: 'chat-storage',
        compatibilityDate: '2026-11-15',
        compatibilityFlags: ['nodejs_compat'],
        manifest: {
          mainModule: 'index.mjs',
          modules: { 'index.mjs': { type: 'esm', contents: 'export default { fetch() { return new Response() } }' } },
        },
        env: { CHAT_DB: { type: 'd1', id: 'chat-db' }, CHAT_FILES: { type: 'r2', name: 'chat-files' } },
      },
    }],
  })
}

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
  const mf = miniflare()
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

test('deleting a conversation also clears the compaction summary of that thread only', async t => {
  const mf = miniflare()
  t.after(() => mf.dispose())
  const db = await mf.getD1Database('CHAT_DB')
  const env = {
    URL_BACKEND: 'https://api.example.com', WORKER_TOKEN: token,
    WORKER_BASE_URL: 'https://worker.example.com', WORKSPACE_AGENT: {},
    CHAT_DB: db, CHAT_FILES: await mf.getR2Bucket('CHAT_FILES'),
  }
  const send = async (body: object) => worker.fetch(
    await signed({ ...scope, ...body }), env as any, {} as any,
  )
  const own = { db, workspaceId: scope.workspace_id, agentId: scope.agent_id, conversationId: scope.conversation_id }
  const other = { ...own, conversationId: randomUUID() }
  // A summary only belongs to a thread that still has messages (saveCompaction
  // checks that in the same statement it writes with), so both threads are
  // written to chat storage first.
  const write = (conversationId: string) => send({
    conversation_id: conversationId,
    op: 'put',
    items: [{ key: 'msg:' + randomUUID(), value: 'hello' }],
  })
  assert.equal((await write(scope.conversation_id)).status, 200)
  assert.equal((await write(other.conversationId)).status, 200)
  assert.equal(await saveCompaction(own, { summary: 'turns the user deleted with this thread', anchor: 'a1' }), 1)
  assert.equal(await saveCompaction(other, { summary: 'another thread', anchor: 'b1' }), 1)

  assert.equal((await send({ op: 'delete', items: [] })).status, 200)

  assert.equal(await loadCompaction(own), null, 'a deleted chat must not survive as a summary')
  assert.equal((await loadCompaction(other))?.summary, 'another thread', 'another thread keeps its own summary')
})

test('storage fails closed with missing bindings or a modified signature', async t => {
  const mf = miniflare()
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
