import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from '../../worker-cf/src/index.ts'
import { fakeContext, listen, shimWorker, tempDataDir } from './support/harness.ts'

test('GET / answers exactly what the Worker answers when called directly', async (t) => {
  const dataDir = tempDataDir(t)
  const shim = shimWorker(dataDir)
  t.after(() => shim.db.close())

  // The same env, the same shim, the same request: only the transport differs.
  // The Worker's `Env` is assembled at runtime from process.env + the shim
  // bindings, so the test names that type once instead of restating it.
  const workerEnv = shim.env as unknown as Parameters<typeof worker.fetch>[1]
  const directContext = fakeContext()
  const direct = await worker.fetch(new Request('http://selfhost.example.test/', { method: 'GET' }), workerEnv, directContext)
  const directBody = (await direct.json()) as Record<string, unknown>
  await Promise.allSettled(directContext.tasks)

  const bridge = await listen(t, { worker, env: workerEnv })
  const response = await fetch(`${bridge.url}/`)
  assert.equal(response.status, direct.status)
  assert.deepEqual(await response.json(), directBody)
  assert.equal(response.headers.get('vary'), 'Accept')

  // The shim's bindings are the ones the Worker reports.
  assert.equal(directBody.ok, true)
  assert.equal(directBody.chat_storage_ready, true)
  assert.equal(directBody.wake_configured, true)
  assert.equal(directBody.token_configured, true)
})
