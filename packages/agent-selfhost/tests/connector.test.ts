/**
 * The outbound transport: one socket the runtime opens, the backend's calls
 * arriving as frames over it, and the same `fetch` handler answering them.
 *
 * The fake backend is a real WebSocket server (`ws`, already in the tree), so
 * the client under test is the real one: Node's global WebSocket, with the token
 * in the subprotocol and no `Authorization` header — the WHATWG client cannot
 * set one. Nothing about the Worker is stubbed: `shimWorker` boots the same
 * entrypoint the deployed process serves, and every frame is signed with the key
 * the backend derives.
 */

import assert from 'node:assert/strict'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'

import worker from '../../worker-cf/src/index.ts'
import {
  CONNECTOR_SUBPROTOCOL,
  TOKEN_SUBPROTOCOL_PREFIX,
  connectorUrl,
  connectorWakeSecret,
  createConnector,
} from '../src/connector.ts'
import { startFakeBackend, type FakeBackend } from './support/fake-backend.ts'
import {
  AGENT_ID,
  CONVERSATION_ID,
  DEPLOYMENT_ID,
  WORKER_TOKEN,
  WORKSPACE_ID,
  chatBody,
  shimWorker,
  signedChatHeaders,
  signedWorkerHeaders,
  tempDataDir,
} from './support/harness.ts'

const RUN_ID = '7d6d5e4f-5555-4555-8555-eeeeeeeeeeee'
const MESSAGE_ID = 4242

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Polls a predicate that is not "one frame arrived" (a count, a state). */
async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** The connector under test: the real Worker, the fake backend's socket. */
function startConnector(t: TestContext, input: {
  backend: FakeBackend
  dataDir: string
  overrides?: Record<string, string>
}) {
  // An empty WORKER_BASE_URL is outbound mode: no inbound route, no public URL.
  const shim = shimWorker(input.dataDir, {
    WORKER_BASE_URL: '',
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: 'https://provider.example.test/v1',
    ...input.overrides,
  })
  t.after(() => shim.db.close())
  const connector = createConnector({
    apiUrl: input.backend.url,
    workerToken: WORKER_TOKEN,
    env: shim.env,
    worker,
    log: () => {},
    // No jitter, so a forced drop reconnects on the first, shortest timer.
    random: () => 0,
  })
  connector.start()
  t.after(() => connector.stop())
  return { shim, connector }
}

test('the socket carries the token as a subprotocol and pairs with the wake secret', async (t) => {
  const backend = await startFakeBackend()
  t.after(() => backend.close())
  const { shim } = startConnector(t, { backend, dataDir: tempDataDir(t) })
  await backend.waitForRuntime()

  // The WHATWG client cannot set Authorization, so the credential is the second
  // offered protocol; the backend selects the first and never echoes the token.
  assert.deepEqual(backend.offered, [`${CONNECTOR_SUBPROTOCOL}, ${TOKEN_SUBPROTOCOL_PREFIX}${WORKER_TOKEN}`])
  assert.equal(backend.hello?.protocol, 1)
  assert.match(String(backend.hello?.runtime_version), /^firmngin-data-agent-worker\//)
  assert.deepEqual(backend.hello?.wake_secret, await connectorWakeSecret(shim.env))

  // The backend's liveness probe, unanswered in inbound mode.
  backend.send({ type: 'ping' })
  await until(() => backend.frames.some((frame) => frame.type === 'pong'), 'the runtime to answer a ping')
})

test('a signed frame is answered by the same fetch handler and streamed back', async (t) => {
  const backend = await startFakeBackend()
  t.after(() => backend.close())
  startConnector(t, { backend, dataDir: tempDataDir(t) })
  await backend.waitForRuntime()

  // `/v1/chat-storage` needs the wake gate configured, which in this mode comes
  // from the socket alone: no WORKER_BASE_URL exists anywhere in the env.
  const body = chatBody('put', [{ key: `msg:${crypto.randomUUID()}`, value: 'over the socket' }])
  const stored = await backend.request('/v1/chat-storage', body, await signedChatHeaders(body))
  assert.equal(stored.status, 200)
  assert.deepEqual(JSON.parse(stored.body), { items: [] })

  // A frame whose signature does not verify is refused by the handler, not
  // trusted because it arrived on the socket.
  const tampered = { ...(await signedChatHeaders(body)), 'x-firmngin-signature': `v1=${'0'.repeat(64)}` }
  const forged = await backend.request('/v1/chat-storage', body, tampered)
  assert.equal(forged.status, 401)

  // Not a general-purpose proxy: only the four inbound routes are served.
  await assert.rejects(
    backend.request('/v1/anything', '{}', {}),
    /unsupported path/,
  )
})

test('a signed wake streams its ndjson back as frames', async (t) => {
  const backend = await startFakeBackend()
  t.after(() => backend.close())
  const stub = await startStubBackend(t, { runId: RUN_ID })
  // A custom base that is not https is refused before any request leaves, so the
  // turn fails fast and deterministically: the point here is the stream, not a
  // provider.
  startConnector(t, {
    backend,
    dataDir: tempDataDir(t),
    overrides: { URL_SERVICES: stub.url, MODEL_BASE_URL: 'http://127.0.0.1:1/v1' },
  })
  await backend.waitForRuntime()

  const body = JSON.stringify({
    event_id: crypto.randomUUID(),
    deployment_id: DEPLOYMENT_ID,
    workspace_id: WORKSPACE_ID,
    agent_id: AGENT_ID,
    run_id: RUN_ID,
    message_id: MESSAGE_ID,
    lane: 'interactive',
  })
  const wake = await backend.request('/v1/wake', body, await signedWorkerHeaders('/v1/wake', body))

  assert.equal(wake.status, 200)
  // The wake is a live stream, exactly as it is inbound: the same content type,
  // chunked into frames while the turn is still running.
  assert.match(wake.body, /^\{"type":"accepted"/)
  const markers = wake.body.trim().split('\n').map((line) => JSON.parse(line).type)
  assert.deepEqual(markers.slice(0, 1), ['accepted'])
  // The turn reaches its terminal state (the stub provider base is refused, so
  // the run ends as a reported failure) and the stream says so: a wake that ends
  // without a terminal marker is exactly what the backend refuses.
  assert.equal(markers.at(-1), 'complete')
  assert.ok(stub.claims.length > 0, 'the run was claimed from the stub backend over the socket-delivered wake')
})

test('two requests are multiplexed on one socket, each answered under its own id', async (t) => {
  const backend = await startFakeBackend()
  t.after(() => backend.close())
  startConnector(t, { backend, dataDir: tempDataDir(t) })
  await backend.waitForRuntime()

  const first = chatBody('put', [{ key: `msg:${crypto.randomUUID()}`, value: 'first' }])
  const second = chatBody('put', [{ key: `msg:${crypto.randomUUID()}`, value: 'second' }])
  const [a, b] = await Promise.all([
    backend.request('/v1/chat-storage', first, await signedChatHeaders(first)),
    backend.request('/v1/chat-storage', second, await signedChatHeaders(second)),
  ])

  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.deepEqual(JSON.parse(a.body), { items: [] })
  assert.deepEqual(JSON.parse(b.body), { items: [] })
  assert.equal(backend.connections, 1, 'both requests used the one connection')
})

test('a request is answered while another is still streaming on the same socket', async (t) => {
  // A wake streams for as long as its turn runs (minutes). A steer for that very
  // run, a schedule push or another agent's wake arrives on the same socket in the
  // meantime and must be answered then, not after the stream ends: a steer that
  // waits for its own turn to finish is refused as stale.
  const backend = await startFakeBackend()
  t.after(() => backend.close())
  let releaseWake!: () => void
  const wakeHeld = new Promise<void>((resolve) => { releaseWake = resolve })
  const encoder = new TextEncoder()
  const fakeWorker = {
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname
      if (path === '/v1/wake') {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode('{"type":"accepted"}\n'))
            await wakeHeld
            controller.enqueue(encoder.encode('{"type":"complete"}\n'))
            controller.close()
          },
        })
        return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
      }
      return Response.json({ accepted: true })
    },
  }
  const connector = createConnector({
    apiUrl: backend.url,
    workerToken: WORKER_TOKEN,
    env: {},
    worker: fakeWorker,
    log: () => {},
    random: () => 0,
  })
  connector.start()
  t.after(() => connector.stop())
  await backend.waitForRuntime()

  const wake = backend.request('/v1/wake', '{}', {})
  const steer = await backend.request('/v1/steer', '{}', {}, 5_000)
  assert.equal(steer.status, 200)
  assert.deepEqual(JSON.parse(steer.body), { accepted: true })

  releaseWake()
  const finished = await wake
  assert.equal(finished.status, 200)
  assert.equal(finished.body, '{"type":"accepted"}\n{"type":"complete"}\n')
})

test('a dropped socket reconnects and serves the next frame', async (t) => {
  const backend = await startFakeBackend()
  t.after(() => backend.close())
  const { connector } = startConnector(t, { backend, dataDir: tempDataDir(t) })
  await backend.waitForRuntime()
  assert.equal(connector.ready, true)

  backend.drop()
  // The assertion is that the runtime dials again, not how fast: a loaded machine
  // must not turn a backoff into a failure.
  await until(() => backend.connections >= 2 && backend.hello !== null, 'the runtime to dial again', 30_000)
  // The second connection pairs again, so the backend learns the runtime is back
  // before it sends it any work (that is the reconnect-delivery path).

  const body = chatBody('put', [{ key: `msg:${crypto.randomUUID()}`, value: 'after reconnect' }])
  const after = await backend.request('/v1/chat-storage', body, await signedChatHeaders(body))
  assert.equal(after.status, 200)
  assert.deepEqual(JSON.parse(after.body), { items: [] })
})

test('the connector URL is the backend origin plus the worker connect route', () => {
  assert.equal(connectorUrl('https://api.firmngin.dev'), 'wss://api.firmngin.dev/api/v1/agent-runtime/worker/connect')
  assert.equal(connectorUrl('http://127.0.0.1:8787/'), 'ws://127.0.0.1:8787/api/v1/agent-runtime/worker/connect')
})

/** The backend's claim endpoint, over which a wake becomes a run. */
interface StubBackend {
  url: string
  claims: string[]
}

async function startStubBackend(t: TestContext, input: { runId: string }): Promise<StubBackend> {
  const stub: StubBackend = { url: '', claims: [] }
  const server: HttpServer = createHttpServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const path = new URL(request.url || '/', 'http://stub').pathname
      if (request.method === 'POST' && path.endsWith(`/inbox/${MESSAGE_ID}/claim`)) {
        stub.claims.push(path)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          data: {
            message: { id: MESSAGE_ID, content: 'Is the socket up?', created_at: new Date().toISOString() },
            run_id: input.runId,
            conversation_id: CONVERSATION_ID,
            history: [{ role: 'user', content: 'Is the socket up?', id: MESSAGE_ID - 1 }],
            lane: 'interactive',
            task_prompt: 'Answer in one sentence.',
            platform_prompt: 'You are a test agent.',
            agent_name: 'Socket Agent',
            model: 'socket-model',
            provider: 'openai-compatible',
            config_revision: 1,
          },
        }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return stub
}
