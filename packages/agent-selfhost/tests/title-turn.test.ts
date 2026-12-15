/**
 * Thread naming on the self-host runtime.
 *
 * The first interactive turn of a thread also names it (AGENTS.md invariant 3),
 * and the label has to reach the backend from a Node process exactly as it does
 * from a Worker. Each case drives one signed `POST /v1/wake` over `node:http` —
 * never through the mocked `fetch`, or the wake itself would land in the mock —
 * and asserts on the request the backend received.
 */
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { deriveWakeSigningKey, wakeCanonical } from '../../worker-cf/src/runtime/wake-auth.ts'
import {
  MESSAGE_ID,
  completionText,
  installMockBackend,
} from '../../worker-cf/tests/support/worker-harness.ts'
import worker from '../../worker-cf/src/index.ts'
import { loadConfig } from '../src/env.ts'
import { createFilesBucket } from '../src/files.ts'
import { createObjectNamespace } from '../src/namespace.ts'
import { openDatabase } from '../src/sqlite.ts'
import { listen, tempDataDir, WORKER_TOKEN } from './support/harness.ts'

const TITLE = 'Pump Station Check'
const ANSWER = 'Two devices: living-room-sensor is online, garage-door is offline.'

/**
 * The environment a self-hosted operator provides, over this test's mock
 * backend: `URL_SERVICES` is what `main.ts` turns into `env.URL_BACKEND`, and the
 * claim's own provider/base URL are used because no `MODEL_PROVIDER` is pinned.
 */
function selfHostEnv(dataDir: string, backend: string, extra: Record<string, string> = {}): Record<string, unknown> {
  const config = loadConfig({
    DATA_DIR: dataDir,
    WORKER_TOKEN,
    PROVIDER_MODEL_API_KEY: 'sk-selfhost-test-model-key',
    URL_SERVICES: backend,
    WORKER_BASE_URL: 'https://selfhost.example.test',
    MAX_STEPS: '8',
    MODEL_MAX_TOKENS: '512',
    ...extra,
  })
  const db = openDatabase(join(dataDir, 'chat.sqlite'))
  const files = createFilesBucket(dataDir)
  return {
    ...config.env,
    CHAT_DB: db,
    CHAT_FILES: files,
    WORKSPACE_AGENT: createObjectNamespace({ db, env: config.env }),
  }
}

/** One signed wake over `node:http`, read to its end. */
function dispatchWake(url: string, body: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const call = httpRequest({
      host: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
    call.on('error', reject)
    call.end(body)
  })
}

const DEPLOYMENT_ID = '0df766cb-ad1f-4422-b6ba-937ba706b87c'
const WORKSPACE_ID = '7492252c-72a3-4d68-befb-07da8484cc23'
const AGENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const RUN_ID = '11111111-2222-4333-8444-555555555555'

function hex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}

/** The body and headers the backend signs for a wake (see runtime/wake-auth.ts). */
async function signedWake(): Promise<{ body: string, headers: Record<string, string> }> {
  const body = JSON.stringify({
    event_id: 'event-selfhost-title-0001',
    deployment_id: DEPLOYMENT_ID,
    workspace_id: WORKSPACE_ID,
    agent_id: AGENT_ID,
    run_id: RUN_ID,
    message_id: MESSAGE_ID,
    lane: 'interactive',
  })
  const key = await deriveWakeSigningKey(WORKER_TOKEN)
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = 'nonce-selfhost-title-01'
  const bodyHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))))
  const canonical = wakeCanonical('POST', '/v1/wake', String(timestamp), nonce, bodyHash, DEPLOYMENT_ID, WORKSPACE_ID)
  const hmacKey = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const signature = hex(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical))))
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-firmngin-timestamp': String(timestamp),
      'x-firmngin-nonce': nonce,
      'x-firmngin-deployment-id': DEPLOYMENT_ID,
      'x-firmngin-workspace-id': WORKSPACE_ID,
      'x-firmngin-body-sha256': bodyHash,
      'x-firmngin-signature': `v1=${signature}`,
    },
  }
}

/** The first turn of a thread: empty history, so the run also names it. */
const TITLE_COMPLETIONS = [completionText(TITLE), completionText(ANSWER)]

function titlePosts(mock: { requests: Array<{ method: string, url: string, body: string }> }) {
  return mock.requests
    .filter((entry) => entry.method === 'POST' && entry.url.endsWith(`/runs/${RUN_ID}/title`))
    .map((entry) => JSON.parse(entry.body))
}

/** One self-hosted first turn, asserting the label reached the backend. */
async function firstTurnNames(
  t: test.TestContext,
  extra: Record<string, string> = {},
): Promise<{ mock: ReturnType<typeof installMockBackend>, stream: string }> {
  const mock = installMockBackend({ history: [], mcpEnabled: false, completions: TITLE_COMPLETIONS })
  const dataDir = tempDataDir(t)
  const server = await listen(t, { worker, env: selfHostEnv(dataDir, mock.env.URL_BACKEND, extra) })
  try {
    const wake = await signedWake()
    const stream = await dispatchWake(`${server.url}/v1/wake`, wake.body, wake.headers)
    assert.match(stream, /"type":"complete"/, 'the turn completes')
    assert.deepEqual(titlePosts(mock), [{ title: TITLE }], 'the label reached the backend')
    assert.equal(mock.patches.length, 1, 'and the answer is reported once')
    assert.equal(mock.patches[0].body.content, ANSWER)
    return { mock, stream }
  } finally {
    mock.restore()
  }
}

test('the first interactive turn names the thread on the self-host runtime', async (t) => {
  await firstTurnNames(t)
})

test('a spent best-effort budget cannot cost the thread its name', async (t) => {
  // 16 subrequests leaves no best-effort headroom at all (`remaining` must stay
  // above the runs' report reservation plus the essential headroom), which is the
  // state a long first turn on a self-hosted deployment reaches long before it
  // reports. The label is a data write, so it still goes out.
  await firstTurnNames(t, { SUBREQUEST_BUDGET: '16' })
})
