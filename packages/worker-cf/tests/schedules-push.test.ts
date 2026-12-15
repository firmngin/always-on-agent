/**
 * Backend -> Worker schedule push (`POST /v1/schedules`).
 *
 * The push reuses the wake HMAC scheme, so these cases pin both halves of the
 * contract: an unsigned body must never reach a Durable Object, and a signed
 * body must sync every named agent through the same path a cron tick used.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import worker from '../src/index.ts'
import { deriveWakeSigningKey, wakeCanonical } from '../src/runtime/wake-auth.ts'

const API = 'https://api.test.local'
const WORKER_BASE = 'https://worker.test.local'
const WORKER_TOKEN = 'fng_aow_schedules_push_token'
const WORKSPACE_ID = '7492252c-72a3-4d68-befb-07da8484cc23'
const DEPLOYMENT_ID = '0df766cb-ad1f-4422-b6ba-937ba706b87c'
const AGENT_A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const AGENT_B = '11111111-2222-4333-8444-555555555555'

const DESIRED = [{ schedule_id: 'sched-1', name: 'daily', kind: 'cron', cron: '0 9 * * *', enabled: true, desired_version: 4 }]

interface SyncCall {
  name: string
  desired: unknown
  configRevision: number
}

test('an unsigned schedule push is refused and syncs nothing', async () => {
  const calls: SyncCall[] = []
  const backend = installBackend()
  try {
    const body = JSON.stringify({ agents: [agent(AGENT_A, 7)] })
    const response = await dispatch(await signedRequest(body, 'a-different-key-of-the-same-length'), namespaceStub(calls))

    assert.equal(response.status, 401)
    // Nothing about the refusal is echoed back to the caller.
    assert.deepEqual(await response.json(), { ok: false, error: 'INVALID_WAKE_SIGNATURE' })
    assert.deepEqual(calls, [], 'no Durable Object was touched')
    assert.deepEqual(backend.requests, [], 'no backend work was spent')
  } finally {
    backend.restore()
  }
})

test('a signed push syncs each named agent once with its desired schedules', async () => {
  const calls: SyncCall[] = []
  const backend = installBackend()
  const key = await deriveWakeSigningKey(WORKER_TOKEN)
  try {
    const body = JSON.stringify({ agents: [agent(AGENT_A, 7), agent(AGENT_B, 9)] })
    const response = await dispatch(await signedRequest(body, key), namespaceStub(calls))

    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, agents: [AGENT_A, AGENT_B] })
    assert.deepEqual(calls.map((call) => call.name), [
      `w:${WORKSPACE_ID}:a:${AGENT_A}`,
      `w:${WORKSPACE_ID}:a:${AGENT_B}`,
    ])
    assert.deepEqual(calls.map((call) => call.configRevision), [7, 9])
    for (const call of calls) {
      assert.deepEqual(call.desired, DESIRED, 'the backend schedule set is what the object receives')
    }
    // The runtime-binding report stays part of the same sync path and carries
    // the config revision the push named.
    assert.deepEqual(
      backend.requests.filter((request) => request.url.endsWith('/runtime-binding')).map((request) => request.body),
      [[AGENT_A, 7], [AGENT_B, 9]].map(([id, revision]) =>
        JSON.stringify({ do_name: `w:${WORKSPACE_ID}:a:${id}`, applied_config_version: revision })),
    )
  } finally {
    backend.restore()
  }
})

test('a push whose schedule read fails is answered as retryable, not as converged', async () => {
  // The backend considers a 200 delivered. Reading a failed schedule set as "no
  // schedules" answered 200 before, so the Durable Object kept the previous set
  // and nothing anywhere recorded that this push never landed.
  const calls: SyncCall[] = []
  const backend = installBackend(503)
  const key = await deriveWakeSigningKey(WORKER_TOKEN)
  try {
    const body = JSON.stringify({ agents: [agent(AGENT_A, 7)] })
    const response = await dispatch(await signedRequest(body, key), namespaceStub(calls))

    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { ok: false, error: 'SCHEDULE_SYNC_FAILED', agents: [] })
    assert.equal(response.headers.get('retry-after'), '60')
    assert.deepEqual(calls, [], 'an unreadable set must not be pushed into the object as an empty one')
  } finally {
    backend.restore()
  }
})

test('a push over the agent limit is a bad body, not a partial sync', async () => {
  const calls: SyncCall[] = []
  const backend = installBackend()
  const key = await deriveWakeSigningKey(WORKER_TOKEN)
  try {
    const body = JSON.stringify({
      agents: Array.from({ length: 21 }, (_, index) => agent(AGENT_A, index)),
    })
    const response = await dispatch(await signedRequest(body, key), namespaceStub(calls))

    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { ok: false, error: 'INVALID_SCHEDULES_BODY' })
    assert.deepEqual(calls, [])
  } finally {
    backend.restore()
  }
})

function agent(id: string, configRevision: number) {
  return { id, workspace_id: WORKSPACE_ID, config_revision: configRevision }
}

/** One Durable Object per agent, recording what the sync handed it. */
function namespaceStub(calls: SyncCall[]) {
  return {
    getByName(name: string) {
      return {
        async syncSchedules(desired: unknown, configRevision: number) {
          calls.push({ name, desired, configRevision })
          return {
            agent_id: name, applied_version: 4, applied_config_version: configRevision,
            created: 0, cancelled: 0, unchanged: 1,
          }
        },
      }
    },
  }
}

function dispatch(request: Request, namespace: unknown): Promise<Response> {
  return (worker as any).fetch(request, {
    URL_BACKEND: API,
    WORKER_TOKEN,
    MODEL_API_KEY: 'sk-test-key-never-leaked',
    WORKER_BASE_URL: WORKER_BASE,
    WORKSPACE_AGENT: namespace,
  }, {})
}

/** The backend side of the sync: desired schedules per agent, plus the binding report. */
function installBackend(schedulesStatus = 200) {
  const requests: Array<{ method: string, url: string, body: string }> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input?.url || input)
    const body = String(init?.body || '')
    requests.push({ method: String(init?.method || 'GET').toUpperCase(), url, body })
    if (/\/agents\/[^/]+\/schedules$/.test(url)) {
      return schedulesStatus === 200 ? json({ data: DESIRED }) : json({ error: 'UNAVAILABLE' }, schedulesStatus)
    }
    if (url.endsWith('/runtime-binding')) return json({ ok: true })
    return json({ error: 'UNEXPECTED_REQUEST', url }, 404)
  }) as typeof fetch
  return {
    requests,
    restore() { globalThis.fetch = originalFetch },
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** The wake HMAC scheme, signing POST /v1/schedules instead of /v1/wake. */
async function signedRequest(body: string, key: string): Promise<Request> {
  const bytes = new TextEncoder().encode(body)
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = 'nonce-schedules-push-01'
  const bodyHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
  const canonical = wakeCanonical('POST', '/v1/schedules', String(timestamp), nonce, bodyHash, DEPLOYMENT_ID, WORKSPACE_ID)
  const hmacKey = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const signature = hex(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical))))
  return new Request(`${WORKER_BASE}/v1/schedules`, {
    method: 'POST',
    body: bytes,
    headers: {
      'X-Firmngin-Timestamp': String(timestamp),
      'X-Firmngin-Nonce': nonce,
      'X-Firmngin-Deployment-ID': DEPLOYMENT_ID,
      'X-Firmngin-Workspace-ID': WORKSPACE_ID,
      'X-Firmngin-Body-SHA256': bodyHash,
      'X-Firmngin-Signature': `v1=${signature}`,
    },
  })
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}
