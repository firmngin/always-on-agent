/**
 * Phase-1 review hardening tests (A–K). Each fails on the pre-fix code and
 * passes with the fixes: workspace identity separation, backend wire error
 * codes, offline auth, terminal ordering, expiry, abort-on-delete, atomic
 * writes and the remaining contract tests.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import test, { type TestContext } from 'node:test'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  completionToolCall,
  completionToolCalls,
  installMockBackend,
  type MockBackend,
} from '../../worker-cf/tests/support/worker-harness.ts'
import { CHANNEL_CONFIG_FILE, LOCAL_WORKSPACE_ID } from '../src/channel/config.ts'
import { createDashboardAuth } from '../src/channel/dashboard-auth.ts'
import { createChannelRuntime } from '../src/channel/index.ts'
import { createWorkspaceIdentity } from '../src/channel/workspace-identity.ts'
import { createServer, toRequest, writeResponse } from '../src/server.ts'
import { createUi } from '../src/ui.ts'
import { shimWorker, tempDataDir, type ShimWorker } from './support/harness.ts'

const LOCAL_TOKEN = 'l'.repeat(40)
const LOCAL_SCOPE = LOCAL_WORKSPACE_ID
const CLOUD_WORKSPACE = 'c9d6b1e3-77a1-4b5f-9c1e-0f2a3b4c5d6e'
const OTHER_CLOUD = 'a1b2c3d4-1111-4222-8333-444455556666'
const AGENT_ID = 'local'
// The real fetch, captured before any test installs the provider mock, so a
// cleanup always returns the process to the real one.
const REAL_FETCH = globalThis.fetch

function writeConfig(dataDir: string, filesEnabled = false): void {
  writeFileSync(join(dataDir, CHANNEL_CONFIG_FILE), JSON.stringify({ agent: {
    id: AGENT_ID, workspace_id: LOCAL_SCOPE, name: 'Local agent', model: 'test-model',
    provider: 'openai-compatible', task_prompt: 'You are the local assistant.', history_limit: 20,
    files_enabled: filesEnabled,
  } }, null, 2))
}

function writeUiDir(dataDir: string): string {
  const uiDir = join(dataDir, 'ui')
  mkdirSync(uiDir, { recursive: true })
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>ui</title>')
  return uiDir
}

interface RuntimeHarness {
  runtime: NonNullable<ReturnType<typeof createChannelRuntime>>
  worker: ShimWorker
  db: ShimWorker['db']
  mock: MockBackend
  call: (path: string, init?: RequestInit) => Promise<{ status: number, body: any, text: string }>
  raw: (path: string, init?: RequestInit) => Promise<Response>
}

async function startRuntime(t: TestContext, options: {
  completions?: string[]
  files?: boolean
  cloud?: string | null
  modelStatus?: number
  log?: (line: string) => void
  delayProviderMs?: number
} = {}): Promise<RuntimeHarness> {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir, options.files ?? false)
  if (options.files) mkdirSync(join(dataDir, 'files'), { recursive: true })
  const originalFetch = REAL_FETCH
  const mock = installMockBackend(options.modelStatus
    ? { completions: options.completions ?? [], modelStatus: options.modelStatus }
    : { completions: options.completions ?? [completionText('Local reply.')] })
  if (options.delayProviderMs) {
    const wrapped = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url || input)
      if (url.startsWith(MODEL_BASE)) await new Promise(r => setTimeout(r, options.delayProviderMs))
      return await wrapped(input, init)
    }) as typeof fetch
  }
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY, URL_SERVICES: 'https://cloud.test.local',
  })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true,
    servicesUrl: 'https://cloud.test.local', filesDir: options.files ? join(dataDir, 'files') : undefined,
    log: options.log,
  })!
  assert.ok(runtime.workspaceIdentity, 'workspace identity exists')
  if (options.cloud !== null) await runtime.workspaceIdentity!.learn(options.cloud ?? CLOUD_WORKSPACE)
  await runtime.start()
  t.after(async () => {
    globalThis.fetch = originalFetch
    await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close()
  })
  const raw = async (path: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${LOCAL_TOKEN}`,
      'x-workspace-id': CLOUD_WORKSPACE,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    }
    const res = await runtime.dashboard!.handle(new Request(`http://localhost${path}`, { ...init, headers }))
    assert.ok(res, `${path} answered`)
    return res!
  }
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await raw(path, init)
    const text = await res.text()
    let body: any = null
    try { body = text ? JSON.parse(text) : null } catch { body = null }
    return { status: res.status, body, text }
  }
  return { runtime, worker, db: worker.db, mock, call, raw }
}

async function createConversation(h: RuntimeHarness, agentId = AGENT_ID): Promise<string> {
  const res = await h.call(`/api/v1/always-on/agents/${agentId}/conversations`, { method: 'POST', body: '{}' })
  assert.equal(res.status, 201, res.text)
  return res.body.data.id
}

async function send(h: RuntimeHarness, conversationId: string, payload: Record<string, unknown>): Promise<{ status: number, body: any }> {
  const res = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, { method: 'POST', body: JSON.stringify(payload) })
  return { status: res.status, body: res.body }
}

async function waitRun(h: RuntimeHarness, agentId: string, runId: string, timeoutMs = 8000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const { body } = await h.call(`/api/v1/always-on/agents/${agentId}/runs/${runId}`)
    if (body?.data && !['queued', 'running', 'streaming'].includes(body.data.status)) return body.data
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error('run did not finish in time')
}


/** Raw HTTP to a listening node server (global fetch is the provider mock in these tests). */
function httpRaw(url: string, options: { method?: string, headers?: Record<string, string>, body?: string } = {}): Promise<{ status: number, text: string }> {
  return new Promise((resolve, reject) => {
    // Keep the raw request-target byte-for-byte: WHATWG URL would normalize %2e%2e itself.
    const match = /^http:\/\/([^/]+)(\/.*)?$/.exec(url)
    const authority = match?.[1] ?? ''
    const target = match?.[2] ?? '/'
    const [hostname, port] = authority.split(':')
    const req = httpRequest({
      hostname, port: port ?? '80', path: target,
      method: options.method ?? 'GET', headers: options.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function headerWithExp(expSeconds: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ exp: Math.floor(expSeconds) })}.sig`
}

// A. workspace identity -------------------------------------------------------

test('A1: cloud workspace differs from local storage scope and drives DTO workspace_id', async t => {
  const h = await startRuntime(t)
  const agents = await h.call('/api/v1/always-on/agents')
  assert.equal(agents.status, 200)
  for (const agent of agents.body.data) assert.equal(agent.workspace_id, CLOUD_WORKSPACE)
  const conv = await h.call(`/api/v1/always-on/agents/${AGENT_ID}/conversations`, { method: 'POST' })
  assert.equal(conv.body.data.workspace_id, CLOUD_WORKSPACE)
  const stored = await h.db.prepare('SELECT workspace_id FROM local_dashboard_conversations WHERE id = ?').bind(conv.body.data.id).first<{ workspace_id: string }>()
  assert.equal(stored?.workspace_id, LOCAL_SCOPE, 'storage row keeps the local scope')
  const deployment = await h.call('/api/v1/always-on/deployment')
  assert.equal(deployment.body.data.workspace_id, CLOUD_WORKSPACE)
})

test('A2: before pairing, Firmngin tokens get 503 LOCAL_WORKSPACE_PENDING; local token works', async t => {
  const h = await startRuntime(t, { cloud: null })
  const jwt = headerWithExp(Math.floor(Date.now() / 1000) + 7200)
  const pending = await h.raw('/api/v1/always-on/agents', { headers: { authorization: `Bearer ${jwt}`, 'x-workspace-id': CLOUD_WORKSPACE } })
  assert.equal(pending.status, 503)
  assert.equal(((await pending.json()) as any).error, 'LOCAL_WORKSPACE_PENDING')
  // before pairing a local token works only without a workspace header
  const noHeader = await h.raw('/api/v1/always-on/agents', { headers: { 'x-workspace-id': '' } })
  assert.equal(noHeader.status, 200)
  const beforeKnown = await h.raw('/api/v1/always-on/agents', { headers: { 'x-workspace-id': CLOUD_WORKSPACE } })
  assert.equal(beforeKnown.status, 403, 'an unverified workspace header is refused until pairing')
  // once paired, the known id and no header both work; a foreign one is refused
  await h.runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  for (const extra of [{}, { 'x-workspace-id': '' }, { 'x-workspace-id': CLOUD_WORKSPACE }]) {
    const res = await h.raw('/api/v1/always-on/agents', { headers: { ...extra } })
    assert.equal(res.status, 200, JSON.stringify(extra))
  }
  const foreign = await h.raw('/api/v1/always-on/agents', { headers: { 'x-workspace-id': OTHER_CLOUD } })
  assert.equal(foreign.status, 403)
})

test('A3: identity persists 0600, ignores changed token, replaces on a new ready frame and clears auth cache', async t => {
  const dataDir = tempDataDir(t)
  const first = createWorkspaceIdentity({ dataDir, workerToken: 'token-one' })
  assert.equal(await first.learn(CLOUD_WORKSPACE), true)
  const file = join(dataDir, 'local-workspace.json')
  assert.equal((statSync(file).mode & 0o077), 0, 'owner-only file mode')
  const stored = JSON.parse(readFileSync(file, 'utf8')) as { workspace_id: string, token_sha256: string }
  assert.equal(stored.workspace_id, CLOUD_WORKSPACE)
  assert.equal(stored.token_sha256.length, 64)
  assert.equal(createWorkspaceIdentity({ dataDir, workerToken: 'token-one' }).get(), CLOUD_WORKSPACE)
  assert.equal(createWorkspaceIdentity({ dataDir, workerToken: 'token-two' }).get(), undefined, 'new token ignores the old file')
  let changed = 0
  first.onWorkspaceChanged(() => { changed += 1 })
  assert.equal(await first.learn('not-a-uuid'), false)
  assert.equal(first.get(), CLOUD_WORKSPACE)
  assert.equal(await first.learn(OTHER_CLOUD), true)
  assert.equal(first.get(), OTHER_CLOUD)
  assert.equal(changed, 1)
  assert.equal(await first.learn(OTHER_CLOUD), false, 'same id is not a change')
  // restart with the same token reads the replaced id
  assert.equal(createWorkspaceIdentity({ dataDir, workerToken: 'token-one' }).get(), OTHER_CLOUD)
})

test('A3b: changing the cloud workspace clears the verified-token cache (re-verify)', async t => {
  const dataDir = tempDataDir(t)
  const identity = createWorkspaceIdentity({ dataDir, workerToken: 'tok' })
  await identity.learn(CLOUD_WORKSPACE)
  let calls = 0
  const auth = createDashboardAuth({
    localToken: LOCAL_TOKEN, workspaceId: LOCAL_SCOPE, cloudWorkspaceId: () => identity.get(),
    servicesUrl: 'https://cloud.test.local', now: () => 1_000_000,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      calls += 1
      assert.equal(new Headers(init?.headers).get('x-workspace-id'), identity.get())
      return Response.json({ data: { connected: true } })
    }) as typeof fetch,
  })
  identity.onWorkspaceChanged(() => auth.clearVerified())
  const jwt = headerWithExp(1_000_000 / 1000 + 7200)
  const headers = (ws: string) => ({ get: (n: string) => n.toLowerCase() === 'authorization' ? `Bearer ${jwt}` : n.toLowerCase() === 'x-workspace-id' ? ws : null })
  assert.equal((await auth.check(headers(CLOUD_WORKSPACE))).ok, true)
  assert.equal(calls, 1)
  await identity.learn(OTHER_CLOUD)
  // Cache cleared: the old header is refused by workspace mismatch, the new one re-verifies.
  assert.equal((await auth.check(headers(CLOUD_WORKSPACE))).ok, false)
  assert.equal((await auth.check(headers(OTHER_CLOUD))).ok, true)
  assert.equal(calls, 2, 'the changed workspace forced a fresh cloud verification')
})

test('A4: a connector ready frame carries workspace_id into the identity callback', async t => {
  const dataDir = tempDataDir(t)
  const { createConnector } = await import('../src/connector.ts')
  const identity = createWorkspaceIdentity({ dataDir, workerToken: 'fng_aow_conn' })
  class FakeSocket {
    readyState = 1
    listeners = new Map<string, Array<(event: any) => void>>()
    addEventListener(name: string, fn: (event: any) => void) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]) }
    send() {}
    close() { this.readyState = 3; this.emit('close', {}) }
    emit(name: string, event: any) { for (const fn of this.listeners.get(name) ?? []) fn(event) }
    deliver(frame: unknown) { this.emit('message', { data: JSON.stringify(frame) }) }
  }
  const socket = new FakeSocket()
  const connector = createConnector({
    apiUrl: 'http://127.0.0.1:1', workerToken: 'fng_aow_conn', env: {}, worker: { async fetch() { return new Response('') } }, log: () => {},
    connect: () => socket as any, random: () => 0,
    onReady: (frame) => { void identity.learn(frame.workspace_id) },
  })
  connector.start()
  socket.emit('open', {})
  socket.deliver({ type: 'ready', deployment_id: 'd', workspace_id: CLOUD_WORKSPACE })
  for (let i = 0; i < 100 && identity.get() !== CLOUD_WORKSPACE; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(identity.get(), CLOUD_WORKSPACE)
  await connector.stop(0)
})

test('A5: default install without channel-agents.json, wired through createUi + createChannelRuntime like main.ts', async t => {
  const dataDir = tempDataDir(t)
  const uiDir = writeUiDir(dataDir)
  const originalFetch = globalThis.fetch
  const mock = installMockBackend({ completions: [completionText('Default install.')] })
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY, URL_SERVICES: 'https://cloud.test.local',
  })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: 'https://cloud.test.local',
  })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  const dashboard = runtime.dashboard!
  const ui = createUi({
    enabled: true, dir: uiDir, dashboardUrl: 'https://firmngin.dev', regionCode: null, servicesUrl: 'https://cloud.test.local',
    workerToken: 'w', localChatEnabled: true, localFirst: true,
    localDashboard: async (request, response) => {
      const controller = new AbortController()
      response.on('close', () => { if (!response.writableEnded) controller.abort(new Error('client disconnected')) })
      const bridged = toRequest(request, controller.signal)
      const result = await dashboard.handle(bridged)
      if (!result) return false
      await writeResponse(result, response)
      return true
    },
  })!
  const server = createServer({ worker: { async fetch() { return Response.json({ worker: true }) } }, env: {}, ui })
  const port = await server.listen(0)
  t.after(async () => { globalThis.fetch = originalFetch; await server.shutdown(1000); await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const headers = { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE }
  const res = await httpRaw(`http://127.0.0.1:${port}/api/v1/always-on/agents`, { headers })
  assert.equal(res.status, 200, res.text)
  const body = JSON.parse(res.text) as any
  const primary = body.data.find((a: any) => a.id === AGENT_ID)
  assert.ok(primary, 'default local agent listed')
  assert.equal(primary.workspace_id, CLOUD_WORKSPACE)
  const conv = await httpRaw(`http://127.0.0.1:${port}/api/v1/always-on/agents/${AGENT_ID}/conversations`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(conv.status, 201, conv.text)
  const convBody = JSON.parse(conv.text) as any
  assert.equal(convBody.data.workspace_id, CLOUD_WORKSPACE)
})

// B. wire error codes ---------------------------------------------------------

test('B: wire error codes use backend values (INVALID_INPUT, RESOURCE_NOT_FOUND, RESOURCE_CONFLICT, FORBIDDEN)', async t => {
  const h = await startRuntime(t)
  const bad = await h.call('/api/v1/always-on/agents', { method: 'POST', body: JSON.stringify({ name: 'X', goal: 'Y', model: 'm', provider_key: 'leak' }) })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error, 'INVALID_INPUT')
  const missing = await h.call('/api/v1/always-on/agents/nope')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error, 'RESOURCE_NOT_FOUND')
  const missingRun = await h.call('/api/v1/always-on/runs/nope/cancel', { method: 'POST' })
  assert.equal(missingRun.body.error, 'RESOURCE_NOT_FOUND')
  const unknownProvider = await h.call('/api/v1/always-on/providers/nope/models')
  assert.equal(unknownProvider.body.error, 'INVALID_INPUT')
  // ui.ts internal error code too
  const uiSource = readFileSync(join(import.meta.dirname, '..', 'src', 'ui.ts'), 'utf8')
  assert.ok(!uiSource.includes('ERR_'), 'no ERR_* codes remain in ui.ts')
})

// C. offline auth -------------------------------------------------------------

test('C1: never-verified offline gives 503 SERVICE_UNAVAILABLE; 401 and 403 stay; 404/429 unavailable', async () => {
  let offline = true
  let cloudStatus = 200
  const auth = createDashboardAuth({
    localToken: LOCAL_TOKEN, workspaceId: LOCAL_SCOPE, cloudWorkspaceId: () => CLOUD_WORKSPACE,
    servicesUrl: 'https://cloud.test.local', now: () => 1_000_000,
    fetch: (async () => {
      if (offline || cloudStatus === 200) return Response.json({ data: { connected: true } })
      return Response.json({ error: 'X' }, { status: cloudStatus })
    }) as typeof fetch,
  })
  // Simulate real network failure with an offline flag.
  const authOffline = createDashboardAuth({
    localToken: LOCAL_TOKEN, workspaceId: LOCAL_SCOPE, cloudWorkspaceId: () => CLOUD_WORKSPACE,
    servicesUrl: 'https://cloud.test.local', now: () => 1_000_000,
    fetch: (async () => { throw new Error('network down') }) as typeof fetch,
  })
  void auth
  const token = headerWithExp(1_000_000 / 1000 + 7200)
  const headers = { get: (n: string) => n.toLowerCase() === 'authorization' ? `Bearer ${token}` : n.toLowerCase() === 'x-workspace-id' ? CLOUD_WORKSPACE : null }
  const offlineResult = await authOffline.check(headers)
  assert.equal(offlineResult.ok, false)
  if (!offlineResult.ok) {
    assert.equal(offlineResult.status, 503)
    assert.equal(offlineResult.error, 'SERVICE_UNAVAILABLE')
  }
  // Cloud 404 and 429 are unavailable, not denial.
  for (const status of [404, 429]) {
    const probe = createDashboardAuth({
      localToken: LOCAL_TOKEN, workspaceId: LOCAL_SCOPE, cloudWorkspaceId: () => CLOUD_WORKSPACE,
      servicesUrl: 'https://cloud.test.local', now: () => 1_000_000,
      fetch: (async () => Response.json({ error: 'X' }, { status })) as typeof fetch,
    })
    const result = await probe.check(headers)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.error, 'SERVICE_UNAVAILABLE', `HTTP ${status}`)
  }
  // Real cloud 401 → 401; cloud 403 → 403.
  for (const status of [401, 403]) {
    const probe = createDashboardAuth({
      localToken: LOCAL_TOKEN, workspaceId: LOCAL_SCOPE, cloudWorkspaceId: () => CLOUD_WORKSPACE,
      servicesUrl: 'https://cloud.test.local', now: () => 1_000_000,
      fetch: (async () => Response.json({ error: 'X' }, { status })) as typeof fetch,
    })
    const result = await probe.check(headers)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, status)
  }
  void offline
})

test('C2: a token whose exp passed gets 401 even inside the 5-minute re-verify window', async () => {
  let clock = 1_000_000
  const auth = createDashboardAuth({
    localToken: LOCAL_TOKEN, workspaceId: LOCAL_SCOPE, cloudWorkspaceId: () => CLOUD_WORKSPACE,
    servicesUrl: 'https://cloud.test.local', now: () => clock,
    fetch: (async () => Response.json({ data: { connected: true } })) as typeof fetch,
  })
  const token = headerWithExp(clock / 1000 + 60)
  const headers = { get: (n: string) => n.toLowerCase() === 'authorization' ? `Bearer ${token}` : n.toLowerCase() === 'x-workspace-id' ? CLOUD_WORKSPACE : null }
  assert.equal((await auth.check(headers)).ok, true)
  clock += 61_000
  const res = await auth.check(headers)
  assert.equal(res.ok, false)
  if (!res.ok) assert.equal(res.status, 401)
})

// D. terminal ordering --------------------------------------------------------

test('D1: success writes run+assistant rows before message.final, exactly one terminal event', async t => {
  const h = await startRuntime(t, { completions: [completionText('Committed first.')] })
  await h.db.prepare(`CREATE TRIGGER probe_terminal BEFORE INSERT ON local_dashboard_run_events
    WHEN NEW.type = 'message.final'
    AND NOT EXISTS (SELECT 1 FROM local_dashboard_messages m WHERE m.run_id = NEW.run_id AND m.role = 'assistant' AND m.status = 'complete')
    BEGIN SELECT RAISE(ABORT, 'terminal event before committed rows'); END`).run()
  const conv = await createConversation(h)
  const sent = await send(h, conv, { content: 'go' })
  const run = await waitRun(h, AGENT_ID, sent.body.data.run_id)
  assert.equal(run.status, 'succeeded')
  const msg = await h.db.prepare("SELECT status, content FROM local_dashboard_messages WHERE run_id = ? AND role = 'assistant'").bind(sent.body.data.run_id).first<{ status: string, content: string }>()
  assert.equal(msg?.status, 'complete', 'the trigger proved the assistant row was complete before message.final')
  assert.equal(msg?.content, 'Committed first.')
  const terminal = await h.db.prepare(`SELECT count(*) AS n FROM local_dashboard_run_events WHERE run_id = ? AND type IN ('message.final','error')`).bind(sent.body.data.run_id).first<{ n: number }>()
  assert.equal(Number(terminal?.n), 1)
})

test('D2: failure writes the failed rows before error, exactly one terminal event', async t => {
  const h = await startRuntime(t, { modelStatus: 401 })
  await h.db.prepare(`CREATE TRIGGER probe_terminal BEFORE INSERT ON local_dashboard_run_events
    WHEN NEW.type = 'error'
    AND NOT EXISTS (SELECT 1 FROM local_dashboard_messages m WHERE m.run_id = NEW.run_id AND m.role = 'assistant' AND m.status = 'failed')
    BEGIN SELECT RAISE(ABORT, 'terminal event before committed rows'); END`).run()
  const conv = await createConversation(h)
  const sent = await send(h, conv, { content: 'fail me' })
  const run = await waitRun(h, AGENT_ID, sent.body.data.run_id)
  assert.equal(run.status, 'failed')
  const msg = await h.db.prepare("SELECT status FROM local_dashboard_messages WHERE run_id = ? AND role = 'assistant'").bind(sent.body.data.run_id).first<{ status: string }>()
  assert.equal(msg?.status, 'failed', 'the trigger proved the failed reply row was committed before error')
  const terminal = await h.db.prepare(`SELECT count(*) AS n FROM local_dashboard_run_events WHERE run_id = ? AND type IN ('message.final','error')`).bind(sent.body.data.run_id).first<{ n: number }>()
  assert.equal(Number(terminal?.n), 1)
})

test('D3: restart marks an interrupted run failed and writes its terminal error event once', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const mock = installMockBackend({ completions: [] })
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: '' })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  const store = await import('../src/channel/dashboard-store.ts')
  await store.ensureDashboardSchema(worker.db)
  const convId = randomUUID()
  const at = new Date().toISOString()
  await store.createConversation(worker.db, { workspaceId: LOCAL_SCOPE, agentId: AGENT_ID, id: convId, title: 'T', now: at })
  const msgId = await store.insertMessage(worker.db, { workspaceId: LOCAL_SCOPE, agentId: AGENT_ID, conversationId: convId, role: 'user', source: 'chat', content: 'hi', status: 'running', now: at })
  const runId = randomUUID()
  await worker.db.prepare(`INSERT INTO local_dashboard_runs (id, workspace_id, agent_id, conversation_id, message_id, status, source, lane, config_revision, created_at, started_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', 'interactive', 'interactive', 0, ?, ?, ?)`)
    .bind(runId, LOCAL_SCOPE, AGENT_ID, convId, msgId, at, at, at).run()
  await worker.db.prepare(`INSERT INTO local_dashboard_run_events (run_id, workspace_id, seq, type, content, created_at) VALUES (?, ?, 1, 'message.start', '', ?)`).bind(runId, LOCAL_SCOPE, at).run()
  await runtime.start()
  t.after(async () => { await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const events = await worker.db.prepare('SELECT seq, type FROM local_dashboard_run_events WHERE run_id = ? ORDER BY seq').bind(runId).all<{ seq: number, type: string }>()
  assert.equal(events.results.at(-1)?.type, 'error')
  assert.equal(events.results.filter(e => e.type === 'error' || e.type === 'message.final').length, 1)
  const run = await worker.db.prepare('SELECT status, error_code FROM local_dashboard_runs WHERE id = ?').bind(runId).first<{ status: string, error_code: string }>()
  assert.equal(run?.status, 'failed')
  assert.equal(run?.error_code, 'STALE_RUN')
})

test('D4: cancel writes one terminal event and no late event lands after it', async t => {
  const h = await startRuntime(t, { completions: [completionText('Never.')], delayProviderMs: 1500 })
  const conv = await createConversation(h)
  const sent = await send(h, conv, { content: 'long turn' })
  const runId = sent.body.data.run_id
  for (let i = 0; i < 100; i++) {
    const ev = await h.call(`/api/v1/always-on/runs/${runId}/events`)
    if ((ev.body?.data ?? []).some((e: any) => e.type === 'step.start')) break
    await new Promise(r => setTimeout(r, 20))
  }
  const cancel = await h.call(`/api/v1/always-on/runs/${runId}/cancel`, { method: 'POST' })
  assert.equal(cancel.status, 200, cancel.text)
  assert.equal(cancel.body.data.status, 'cancelled')
  await new Promise(r => setTimeout(r, 1800))
  const events = await h.db.prepare('SELECT seq, type FROM local_dashboard_run_events WHERE run_id = ? ORDER BY seq').bind(runId).all<{ seq: number, type: string }>()
  const terminals = events.results.filter(e => e.type === 'error' || e.type === 'message.final')
  assert.equal(terminals.length, 1)
  assert.equal(events.results.at(-1)?.type, 'error', 'terminal event is last')
})

test('D5: approval expiry writes failed rows and one terminal error event', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const mock = installMockBackend({})
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: '' })!
  const store = await import('../src/channel/dashboard-store.ts')
  await store.ensureDashboardSchema(worker.db)
  const convId = randomUUID()
  const msgId = await store.insertMessage(worker.db, { workspaceId: LOCAL_SCOPE, agentId: AGENT_ID, conversationId: convId, role: 'user', source: 'chat', content: 'write', status: 'running', now: new Date().toISOString() })
  await store.createConversation(worker.db, { workspaceId: LOCAL_SCOPE, agentId: AGENT_ID, id: convId, title: '', now: new Date().toISOString() })
  const runId = randomUUID()
  const at = new Date().toISOString()
  await worker.db.prepare(`INSERT INTO local_dashboard_runs
    (id, workspace_id, agent_id, conversation_id, message_id, status, source, lane, config_revision, created_at, started_at, updated_at,
     approval_checkpoint, approval_tool, approval_tool_args, approval_created, approval_expires)
    VALUES (?, ?, ?, ?, ?, 'waiting_approval', 'interactive', 'interactive', 0, ?, ?, ?, 'ckpt-1', 'write_file', '{}', ?, ?)`)
    .bind(runId, LOCAL_SCOPE, AGENT_ID, convId, msgId, at, at, at, at, String(Date.now() - 1000)).run()
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  t.after(async () => { await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const run = await worker.db.prepare('SELECT status, error_code FROM local_dashboard_runs WHERE id = ?').bind(runId).first<{ status: string, error_code: string }>()
  assert.equal(run?.status, 'failed')
  assert.equal(run?.error_code, 'APPROVAL_EXPIRED')
  const assistant = await worker.db.prepare("SELECT status, error_code FROM local_dashboard_messages WHERE run_id = ? AND role = 'assistant'").bind(runId).first<{ status: string, error_code: string }>()
  assert.equal(assistant?.status, 'failed')
  assert.equal(assistant?.error_code, 'APPROVAL_EXPIRED')
  const events = await worker.db.prepare('SELECT seq, type FROM local_dashboard_run_events WHERE run_id = ? ORDER BY seq').bind(runId).all<{ seq: number, type: string }>()
  assert.equal(events.results.filter(e => e.type === 'error' || e.type === 'message.final').length, 1)
  assert.equal(events.results.at(-1)?.type, 'error')
})

// E. delegation expiry --------------------------------------------------------

test('E: waiting delegation older than 120s stays waiting until its expires passes', async t => {
  const h = await startRuntime(t)
  const convId = await createConversation(h)
  const now = Date.now()
  const insert = (runId: string, request: string, created: number, expects: number) => h.db.prepare(`INSERT INTO local_delegations
    (workspace, run_id, parent_run_id, request_id, thread, agent_id, agent_name, revision, task, status, output, created, deadline, approval, expires)
    VALUES (?, ?, ?, ?, ?, ?, 'Spec', 'rev', 'task', 'waiting_approval', '', ?, ?, ?, ?)`)
    .bind(LOCAL_SCOPE, runId, randomUUID(), request, convId, AGENT_ID, created, now + 120_000, JSON.stringify({ checkpoint_id: 'c1', tool_name: 'write_file', tool_args: {} }), expects).run()
  await insert(randomUUID(), 'r1', now - 200_000, now + 30 * 60_000)
  const listed = await h.call(`/api/v1/always-on/conversations/${convId}/delegations`)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.data[0].status, 'waiting_approval', 'a 30-minute approval is not expired at 200s')
  assert.equal(listed.body.data[0].approval.checkpoint_id, 'c1')
  await insert(randomUUID(), 'r2', now - 60_000, now - 1)
  const listed2 = await h.call(`/api/v1/always-on/conversations/${convId}/delegations`)
  const row = listed2.body.data.find((r: any) => r.run_id && r.status === 'failed')
  assert.ok(row, 'past-expires delegation is failed')
  assert.equal(row.approval, undefined)
})

// F. abort on delete -----------------------------------------------------------

test('F1: deleting a conversation aborts its active run; no row is recreated afterwards', async t => {
  const h = await startRuntime(t, { completions: [completionText('late')], delayProviderMs: 1200 })
  const convId = await createConversation(h)
  const sent = await send(h, convId, { content: 'slow' })
  assert.equal(sent.status, 202)
  await new Promise(r => setTimeout(r, 100))
  const del = await h.call(`/api/v1/always-on/conversations/${convId}`, { method: 'DELETE' })
  assert.equal(del.status, 204)
  await new Promise(r => setTimeout(r, 1600))
  const msgs = await h.db.prepare('SELECT id FROM local_dashboard_messages WHERE conversation_id = ?').bind(convId).all()
  assert.equal(msgs.results.length, 0)
  const runs = await h.db.prepare('SELECT id FROM local_dashboard_runs WHERE conversation_id = ?').bind(convId).all()
  assert.equal(runs.results.length, 0)
})

test('F2: deleting an agent aborts its active runs and removes its rows', async t => {
  const h = await startRuntime(t, { completions: [
    completionText('{"task_prompt":"Temp.","warning":""}'),
    completionText('late answer'),
    completionText('late answer'),
  ], delayProviderMs: 1200 })
  const created = await h.call('/api/v1/always-on/agents', { method: 'POST', body: JSON.stringify({ name: 'Temp', goal: 'Temp', model: 'test-model' }) })
  assert.equal(created.status, 201, created.text)
  const botId = created.body.data.id
  const conv = await h.call(`/api/v1/always-on/agents/${botId}/conversations`, { method: 'POST', body: '{}' })
  const convId = conv.body.data.id
  const sent = await send(h, convId, { content: 'slow' })
  assert.equal(sent.status, 202)
  await new Promise(r => setTimeout(r, 100))
  const del = await h.call(`/api/v1/always-on/agents/${botId}`, { method: 'DELETE' })
  assert.equal(del.status, 200, del.text)
  await new Promise(r => setTimeout(r, 1600))
  const rows = await h.db.prepare('SELECT id FROM local_dashboard_runs WHERE agent_id = ? OR conversation_id = ?').bind(botId, convId).all()
  assert.equal(rows.results.length, 0)
  const msgs = await h.db.prepare('SELECT id FROM local_dashboard_messages WHERE agent_id = ? OR conversation_id = ?').bind(botId, convId).all()
  assert.equal(msgs.results.length, 0)
})

// G. atomic writes -------------------------------------------------------------

test('G1: withWriteTransaction rolls back a failed closure (no orphan message)', async t => {
  const dataDir = tempDataDir(t)
  const worker = shimWorker(dataDir)
  t.after(async () => { await worker.namespace.shutdown(); worker.db.close() })
  const store = await import('../src/channel/dashboard-store.ts')
  await store.ensureDashboardSchema(worker.db)
  const convId = randomUUID()
  const at = new Date().toISOString()
  await store.createConversation(worker.db, { workspaceId: LOCAL_SCOPE, agentId: AGENT_ID, id: convId, title: '', now: at })
  const { withWriteTransaction } = await import('../src/sqlite.ts')
  await assert.rejects(async () => {
    await withWriteTransaction(worker.db, async () => {
      await store.insertMessage(worker.db, { workspaceId: LOCAL_SCOPE, agentId: AGENT_ID, conversationId: convId, role: 'user', source: 'chat', content: 'orphan', status: 'queued', now: at })
      throw new Error('simulated crash')
    })
  }, /simulated crash/)
  const rows = await worker.db.prepare('SELECT id FROM local_dashboard_messages WHERE conversation_id = ?').bind(convId).all()
  assert.equal(rows.results.length, 0)
})

test('G2: message + run + conversation bump are one atomic batch', async t => {
  const h = await startRuntime(t)
  await h.db.prepare(`CREATE TRIGGER fail_run BEFORE INSERT ON local_dashboard_runs
    BEGIN SELECT RAISE(ABORT, 'simulated run insert failure'); END`).run()
  const conv = await createConversation(h)
  const sent = await send(h, conv, { content: 'atomic' })
  assert.equal(sent.status, 500)
  const msgs = await h.db.prepare('SELECT id FROM local_dashboard_messages WHERE conversation_id = ?').bind(conv).all()
  assert.equal(msgs.results.length, 0, 'no orphan message')
  const bump = await h.db.prepare('SELECT message_count FROM local_dashboard_conversations WHERE id = ?').bind(conv).first<{ message_count: number }>()
  assert.equal(Number(bump?.message_count), 0)
})

test('G3: two concurrent claims of one queued run yield one winner', async t => {
  const dataDir = tempDataDir(t)
  const worker = shimWorker(dataDir)
  t.after(async () => { await worker.namespace.shutdown(); worker.db.close() })
  const store = await import('../src/channel/dashboard-store.ts')
  await store.ensureDashboardSchema(worker.db)
  const convId = randomUUID()
  const at = new Date().toISOString()
  await store.createConversation(worker.db, { workspaceId: LOCAL_SCOPE, agentId: AGENT_ID, id: convId, title: '', now: at })
  const msgId = await store.insertMessage(worker.db, { workspaceId: LOCAL_SCOPE, agentId: AGENT_ID, conversationId: convId, role: 'user', source: 'chat', content: 'x', status: 'queued', now: at })
  const runId = randomUUID()
  await worker.db.prepare(`INSERT INTO local_dashboard_runs (id, workspace_id, agent_id, conversation_id, message_id, status, source, lane, config_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'queued', 'interactive', 'interactive', 0, ?, ?)`)
    .bind(runId, LOCAL_SCOPE, AGENT_ID, convId, msgId, at, at).run()
  const [a, b] = await Promise.all([
    store.claimRunRunning(worker.db, LOCAL_SCOPE, runId, at),
    store.claimRunRunning(worker.db, LOCAL_SCOPE, runId, at),
  ])
  assert.equal([a, b].filter(Boolean).length, 1)
})

// H. event write failure + env bounds ------------------------------------------

test('H1: a failed event write fails the run instead of reporting success', async t => {
  const logs: string[] = []
  const h = await startRuntime(t, { completions: [completionText('Broken.')], log: (line) => logs.push(line) })
  await h.db.prepare(`CREATE TRIGGER fail_delta BEFORE INSERT ON local_dashboard_run_events
    WHEN NEW.type = 'delta'
    BEGIN SELECT RAISE(ABORT, 'simulated event log failure'); END`).run()
  const conv = await createConversation(h)
  const sent = await send(h, conv, { content: 'go' })
  const run = await waitRun(h, AGENT_ID, sent.body.data.run_id)
  assert.equal(run.status, 'failed')
  assert.ok(logs.filter(l => l.includes(sent.body.data.run_id) && l.includes('event_write_failed')).length <= 1, 'logged at most once')
})

test('H2: LOCAL_FIRST_RUN_CONCURRENCY is parsed in env.ts with a bound', async () => {
  const { loadConfig, BootError } = await import('../src/env.ts')
  const base = { WORKER_TOKEN: 'fng_aow_c', PROVIDER_MODEL_API_KEY: 'sk', LOCAL_FIRST: '1' }
  assert.equal(loadConfig(base).localFirstRunConcurrency, 4)
  assert.equal(loadConfig({ ...base, LOCAL_FIRST_RUN_CONCURRENCY: '9' }).localFirstRunConcurrency, 9)
  for (const bad of ['0', '65', 'abc']) {
    assert.throws(() => loadConfig({ ...base, LOCAL_FIRST_RUN_CONCURRENCY: bad }), (error: unknown) => error instanceof BootError)
  }
})

// I. approval resume history ---------------------------------------------------

test('I: a resumed approved turn still contains the earlier conversation and original request', async t => {
  const h = await startRuntime(t, { files: true, completions: [
    completionText('First answer about the pump.'),
    completionText('Report saved.'),
    completionText('Resumed answer after approval.'),
  ] })
  const conv = await createConversation(h)
  const first = await send(h, conv, { content: 'Prime question: check the pump.' })
  assert.equal((await waitRun(h, AGENT_ID, first.body.data.run_id)).status, 'succeeded')
  const second = await send(h, conv, { content: 'Second request: save the report file.' })
  const runId = second.body.data.run_id
  const claimed = await h.db.prepare('SELECT status FROM local_dashboard_runs WHERE id = ?').bind(runId).first<{ status: string }>()
  void claimed
  // Wait for the run to finish normally, then rebuild it as a parked approval
  // whose checkpoint lives in the object store (how a write_file park persists).
  await waitRun(h, AGENT_ID, runId)
  const checkpoint = { checkpoint_id: 'ckpt-resume-1', tool: 'write_file', call_name: 'write_file', args: { path: 'report.txt', content: 'ok' }, call_id: 'call-1', seq: 1 }
  await h.worker.namespace.getByName(`w:${LOCAL_SCOPE}:a:${AGENT_ID}`).parkApprovalCheckpoint({ run_id: runId, ...checkpoint })
  const at = new Date().toISOString()
  await h.db.prepare(`UPDATE local_dashboard_runs SET status = 'waiting_approval', completed_at = NULL, approval_checkpoint = ?, approval_tool = 'write_file', approval_tool_args = '{}', approval_created = ?, approval_expires = ? WHERE id = ?`)
    .bind(checkpoint.checkpoint_id, at, String(Date.now() + 30 * 60_000), runId).run()
  await h.db.prepare(`UPDATE local_dashboard_messages SET status = 'running', content = '' WHERE run_id = ? AND role = 'assistant'`).bind(runId).run()
  const approve = await h.call(`/api/v1/always-on/runs/${runId}/approval`, { method: 'POST', body: JSON.stringify({ decision: 'approve', checkpoint_id: checkpoint.checkpoint_id }) })
  assert.equal(approve.status, 200, approve.text)
  const final = await waitRun(h, AGENT_ID, runId)
  assert.equal(final.status, 'succeeded', JSON.stringify(final))
  const resumeRequest = h.mock.completions.at(-1) ?? ''
  assert.ok(resumeRequest.includes('check the pump'), 'earlier conversation reached the resumed turn')
  assert.ok(resumeRequest.includes('First answer about the pump'), 'earlier assistant reply reached the resumed turn')
  assert.ok(resumeRequest.includes('save the report file'), 'original request reached the resumed turn')
})

// J. no cloud call on the first dashboard turn ---------------------------------

test('J: a first dashboard turn makes no cloud request at all (no /title)', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const cloudHits: string[] = []
  const cloud = (await import('node:http')).createServer((req, res) => {
    cloudHits.push(req.url || '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"data":{}}')
  })
  await new Promise<void>(resolve => cloud.listen(0, '127.0.0.1', () => resolve()))
  const port = ((cloud.address() as any).port as number)
  t.after(async () => { await new Promise<void>(r => cloud.close(() => r())) })
  const mock = installMockBackend({ completions: [completionText('First reply.')] })
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true,
    servicesUrl: `http://127.0.0.1:${port}`,
  })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  t.after(async () => { await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await runtime.dashboard!.handle(new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE, ...(init.body ? { 'content-type': 'application/json' } : {}) }, ...init,
    }))
    const text = await res!.text()
    let body: any = null
    try { body = text ? JSON.parse(text) : null } catch { body = null }
    return { status: res!.status, body }
  }
  const conv = await call('/api/v1/always-on/agents/local/conversations', { method: 'POST', body: '{}' })
  const sent = await call(`/api/v1/always-on/conversations/${conv.body.data.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'hello first' }) })
  const run = await (async () => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const r = await call(`/api/v1/always-on/agents/local/runs/${sent.body.data.run_id}`)
      if (r.body?.data && !['queued', 'running', 'streaming'].includes(r.body.data.status)) return r.body.data
      await new Promise(r => setTimeout(r, 40))
    }
    throw new Error('run did not finish')
  })()
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(cloudHits, [], 'the dashboard first turn made no cloud call')
})

// K. remaining contract tests ----------------------------------------------------

test('K1: two different threads execute concurrently', async t => {
  const h = await startRuntime(t, { completions: [completionText('A'), completionText('B')] })
  // Wrap the provider mock AFTER startRuntime installed it, holding both answers
  // on a barrier so they can only complete together.
  let arrived = 0
  const gate: Array<() => void> = []
  const installed = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url || input)
    if (url.startsWith(MODEL_BASE)) {
      arrived += 1
      await new Promise<void>(resolve => { gate.push(resolve); if (arrived >= 2) for (const r of gate.splice(0)) r() })
    }
    return await installed(input, init)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = REAL_FETCH })
  const c1 = await createConversation(h)
  const c2 = await createConversation(h)
  const m1 = await send(h, c1, { content: 'one' })
  const m2 = await send(h, c2, { content: 'two' })
  const deadline = Date.now() + 8000
  let s1: any, s2: any
  while (Date.now() < deadline) {
    s1 = (await h.call(`/api/v1/always-on/agents/${AGENT_ID}/runs/${m1.body.data.run_id}`)).body.data
    s2 = (await h.call(`/api/v1/always-on/agents/${AGENT_ID}/runs/${m2.body.data.run_id}`)).body.data
    if (arrived >= 2 && s1.status === 'succeeded' && s2.status === 'succeeded') break
    // Release the gate once both arrived (or let the executor catch up).
    if (arrived >= 2 && gate.length) for (const r of gate.splice(0)) r()
    await new Promise(r => setTimeout(r, 40))
  }
  assert.equal(arrived >= 2, true, 'both conversations reached the provider concurrently')
  assert.equal(s1.status, 'succeeded')
  assert.equal(s2.status, 'succeeded')
})

test('K2: client_message_id conflict answers 409 RESOURCE_CONFLICT', async t => {
  const h = await startRuntime(t)
  const conv = await createConversation(h)
  assert.equal((await send(h, conv, { content: 'first', client_message_id: 'key-1' })).status, 202)
  const conflict = await send(h, conv, { content: 'different', client_message_id: 'key-1' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error, 'RESOURCE_CONFLICT')
})

test('K3: reconnect with after_seq loses no events and duplicates none', async t => {
  const h = await startRuntime(t, { completions: [completionText('Reconnect answer.')] })
  const conv = await createConversation(h)
  const sent = await send(h, conv, { content: 'Reconnect me' })
  const runId = sent.body.data.run_id
  await waitRun(h, AGENT_ID, runId)
  const readStream = async (afterSeq: number): Promise<Array<{ seq: number, type: string }>> => {
    const res = await h.raw(`/api/v1/always-on/conversations/${conv}/stream?run_id=${runId}&after_seq=${afterSeq}`, {
      headers: { 'last-event-id': String(afterSeq), accept: 'text/event-stream' },
    })
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    while (true) {
      const next = await Promise.race([
        reader.read(),
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 400)),
      ])
      if (next === 'timeout') break
      if (next.done) break
      text += decoder.decode(next.value)
    }
    await reader.cancel().catch(() => {})
    return [...text.matchAll(/^event: ([a-z.]+)\ndata: (.*)$/gm)]
      .filter(m => !['hello', 'ping', 'run.status'].includes(m[1]))
      .map(m => { try { return { seq: Number((JSON.parse(m[2]) as any).seq), type: m[1] } } catch { return null } })
      .filter((v): v is { seq: number, type: string } => Boolean(v))
  }
  const first = await readStream(0)
  assert.ok(first.length > 0, 'stream replayed the events')
  assert.equal(first.at(-1)?.type, 'message.final', 'stream closed on the terminal event')
  const lastSeq = first.at(-1)!.seq
  const second = await readStream(lastSeq)
  assert.deepEqual(second, [], 'reconnect after the terminal seq replayed nothing')
  const stored = (await h.call(`/api/v1/always-on/runs/${runId}/events`)).body.data as Array<{ seq: number, type: string }>
  assert.deepEqual(first.map(e => e.seq), stored.map(e => e.seq), 'stream replayed every stored event in order')
  assert.equal(new Set(first.map(e => e.seq)).size, first.length, 'no duplicates')
  assert.equal(stored.at(-1)?.type, 'message.final')
})

test('K4: no local id appears in any recorded cloud request during a full session', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const hits: Array<{ url: string, body: string }> = []
  const cloud = (await import('node:http')).createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      hits.push({ url: req.url || '', body })
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":"RESOURCE_NOT_FOUND"}')
    })
  })
  await new Promise<void>(resolve => cloud.listen(0, '127.0.0.1', () => resolve()))
  const port = ((cloud.address() as any).port as number)
  t.after(async () => { await new Promise<void>(r => cloud.close(() => r())) })
  const mock = installMockBackend({ completions: [completionText('{"task_prompt":"Help.","warning":""}'), completionText('Answer.')] })
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true,
    servicesUrl: `http://127.0.0.1:${port}`,
  })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  t.after(async () => { await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const raw = async (path: string, init: RequestInit = {}) => (await runtime.dashboard!.handle(new Request(`http://localhost${path}`, {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE, ...(init.body ? { 'content-type': 'application/json' } : {}) }, ...init,
  })))!
  const agents = (await raw('/api/v1/always-on/agents'))
  const created = (await raw('/api/v1/always-on/agents', { method: 'POST', body: JSON.stringify({ name: 'NewBot', goal: 'Help', model: 'test-model' }) }))
  const agentId = ((await created.json()) as any).data.id
  const conv = (await raw(`/api/v1/always-on/agents/${agentId}/conversations`, { method: 'POST', body: '{}' }))
  const convId = ((await conv.json()) as any).data.id
  const sent = (await raw(`/api/v1/always-on/conversations/${convId}/messages`, { method: 'POST', body: JSON.stringify({ content: 'hello' }) }))
  const sentBody = (await sent.json()) as any
  const runId = sentBody.data.run_id
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const r = (await raw(`/api/v1/always-on/agents/${agentId}/runs/${runId}`))
    const body = (await r.json()) as any
    if (!['queued', 'running', 'streaming'].includes(body.data.status)) break
    await new Promise(r => setTimeout(r, 40))
  }
  for (const p of [
    `/api/v1/always-on/runs/${runId}/events`,
    `/api/v1/always-on/agents/${agentId}/tokens`,
    `/api/v1/always-on/agents/${agentId}/monitors`,
    `/api/v1/always-on/agents/${agentId}/schedules`,
    `/api/v1/always-on/agents/${agentId}/followups`,
    `/api/v1/always-on/conversations/${convId}/delegations`,
    `/api/v1/always-on/agents/${agentId}/runs`,
    `/api/v1/always-on/agents/${agentId}/prompt-versions`,
    `/api/v1/always-on/agents/${agentId}/deferred-tools`,
    `/api/v1/always-on/agents/${agentId}/tool-cost`,
    `/api/v1/always-on/agents/${agentId}/tool-budget`,
  ]) {
    await raw(p)
  }
  const ids = [agentId, convId, runId, String(sentBody.data.message_id), ((await agents.clone().json()) as any).data[0].id]
  assert.equal(hits.length, 0, `no cloud request: ${JSON.stringify(hits)}`)
  for (const hit of hits) {
    for (const id of ids) assert.ok(!hit.url.includes(id) && !hit.body.includes(id), `local id ${id} leaked: ${hit.url}`)
  }
})

test('K5: path bypass variants make zero cloud calls and leak nothing unauthenticated', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const uiDir = writeUiDir(dataDir)
  let cloudHits = 0
  const cloud = (await import('node:http')).createServer((_req, res) => {
    cloudHits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"data":[{"id":"leak"}]}')
  })
  await new Promise<void>(resolve => cloud.listen(0, '127.0.0.1', () => resolve()))
  const port = ((cloud.address() as any).port as number)
  t.after(async () => { await new Promise<void>(r => cloud.close(() => r())) })
  const mock = installMockBackend({})
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true,
    servicesUrl: `http://127.0.0.1:${port}`,
  })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  const ui = createUi({
    enabled: true, dir: uiDir, dashboardUrl: 'https://firmngin.dev', regionCode: null, servicesUrl: `http://127.0.0.1:${port}`,
    workerToken: 'w', localChatEnabled: true, localFirst: true,
    localDashboard: async (request, response) => {
      const controller = new AbortController()
      const result = await runtime.dashboard!.handle(toRequest(request, controller.signal))
      if (!result) return false
      await writeResponse(result, response)
      return true
    },
  })!
  const server = createServer({ worker: { async fetch() { return Response.json({ worker: true }) } }, env: {}, ui })
  const sPort = await server.listen(0)
  t.after(async () => { await server.shutdown(1000); await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const variants = [
    '/api/v1/always-on%2Fagents',
    '/api/v1/always-on/%2e%2e/agents',
    '/api/v1/%2561lways-on/agents',
    '/api/v1/always-on/agents/',
    '/API/V1/Always-On/agents',
    '/api/v1/always-on//agents',
    '//api/v1/always-on/agents',
    '/api/v1/always-on/agents/%2e%2e/agents',
  ]
  for (const variant of variants) {
    const unauth = await httpRaw(`http://127.0.0.1:${sPort}${variant}`, { headers: { accept: 'application/json' } })
    assert.ok(!unauth.text.includes('orchestrator'), `${variant} leaked data without auth (status ${unauth.status})`)
    assert.equal(cloudHits, 0, `${variant} unauth reached cloud`)
    await httpRaw(`http://127.0.0.1:${sPort}${variant}`, { headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE, accept: 'application/json' } })
    assert.equal(cloudHits, 0, `${variant} authed reached cloud`)
  }
})

test('K6: cross-origin POST on the local-first surface is refused before auth', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const uiDir = writeUiDir(dataDir)
  let cloudHits = 0
  const cloud = (await import('node:http')).createServer((_req, res) => { cloudHits += 1; res.writeHead(200); res.end('{}') })
  await new Promise<void>(resolve => cloud.listen(0, '127.0.0.1', () => resolve()))
  const cPort = ((cloud.address() as any).port as number)
  t.after(async () => { await new Promise<void>(r => cloud.close(() => r())) })
  const mock = installMockBackend({})
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: `http://127.0.0.1:${cPort}` })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  const ui = createUi({
    enabled: true, dir: uiDir, dashboardUrl: 'https://firmngin.dev', regionCode: null, servicesUrl: `http://127.0.0.1:${cPort}`,
    workerToken: 'w', localChatEnabled: true, localFirst: true,
    localDashboard: async (request, response) => {
      const result = await runtime.dashboard!.handle(toRequest(request, new AbortController().signal))
      if (!result) return false
      await writeResponse(result, response)
      return true
    },
  })!
  const server = createServer({ worker: { async fetch() { return Response.json({}) } }, env: {}, ui })
  const port = await server.listen(0)
  t.after(async () => { await server.shutdown(1000); await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const res = await httpRaw(`http://127.0.0.1:${port}/api/v1/always-on/agents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE, origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x', goal: 'y', model: 'z' }),
  })
  assert.equal(res.status, 403, res.text)
  assert.equal(cloudHits, 0)
})

test('K7: a valid Firmngin account of another workspace (cloud 403) is refused', async t => {
  let verifyCalls = 0
  const cloud = (await import('node:http')).createServer((_req, res) => {
    verifyCalls += 1
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end('{"error":"FORBIDDEN","message":"Workspace access denied"}')
  })
  await new Promise<void>(resolve => cloud.listen(0, '127.0.0.1', () => resolve()))
  const port = ((cloud.address() as any).port as number)
  t.after(async () => { await new Promise<void>(r => cloud.close(() => r())) })
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const origFetch = REAL_FETCH
  globalThis.fetch = REAL_FETCH
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: `http://127.0.0.1:${port}` })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  t.after(async () => { globalThis.fetch = origFetch; await runtime.stop(); await worker.namespace.shutdown(); worker.db.close() })
  const jwt = headerWithExp(Math.floor(Date.now() / 1000) + 7200)
  const res = await runtime.dashboard!.handle(new Request('http://localhost/api/v1/always-on/agents', {
    headers: { authorization: `Bearer ${jwt}`, 'x-workspace-id': CLOUD_WORKSPACE },
  }))
  assert.equal(verifyCalls, 1)
  assert.equal(res!.status, 403)
  const body = await res!.json() as any
  assert.equal(body.error, 'FORBIDDEN')
})

test('K8: orchestrator creates a bot from a dashboard turn and GET agents lists it', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const mock = installMockBackend({ completions: [
    completionToolCalls([{ id: 'create', name: 'create_bot', args: { name: 'Checker', goal: 'Check the report' } }]),
    completionText('{"task_prompt":"Check the report.","warning":""}'),
    completionText('Bot is ready.'),
  ] })
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: '' })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  t.after(async () => { await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await runtime.dashboard!.handle(new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE, ...(init.body ? { 'content-type': 'application/json' } : {}) }, ...init,
    }))
    const text = await res!.text()
    let body: any = null
    try { body = text ? JSON.parse(text) : null } catch { body = null }
    return { status: res!.status, body }
  }
  const agents = await call('/api/v1/always-on/agents')
  const orchestrator = agents.body.data.find((a: any) => a.is_orchestrator)
  assert.ok(orchestrator?.enabled)
  const conv = await call(`/api/v1/always-on/agents/${orchestrator.id}/conversations`, { method: 'POST', body: '{}' })
  const sent = await call(`/api/v1/always-on/conversations/${conv.body.data.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Create a bot named Checker' }) })
  const runId = sent.body.data.run_id
  const deadline = Date.now() + 8000
  let run: any = null
  while (Date.now() < deadline) {
    const r = await call(`/api/v1/always-on/agents/${orchestrator.id}/runs/${runId}`)
    if (r.body?.data && !['queued', 'running', 'streaming'].includes(r.body.data.status)) { run = r.body.data; break }
    await new Promise(r => setTimeout(r, 40))
  }
  assert.equal(run?.status, 'succeeded', JSON.stringify(run))
  const after = await call('/api/v1/always-on/agents')
  const bot = after.body.data.find((a: any) => a.name === 'Checker')
  assert.ok(bot, 'created bot is listed')
  assert.equal(bot.workspace_id, CLOUD_WORKSPACE)
})

test('K9: an existing chat.sqlite from the current release opens with its bots intact', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const first = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const { createLocalRegistry } = await import('../src/channel/registry.ts')
  const { loadChannelConfig } = await import('../src/channel/config.ts')
  const config = loadChannelConfig(dataDir)!
  const registry = createLocalRegistry(first.db, () => config, first.env as any, false)
  const created = await registry.createBot({ name: 'Existing bot', goal: 'Keep me', model: 'test-model' })
  assert.equal(created.status, 201, JSON.stringify(created))
  const botId = (created.body as any).agent.id
  first.db.close()
  const mock = installMockBackend({})
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: '' })!
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  t.after(async () => { await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const res = await runtime.dashboard!.handle(new Request('http://localhost/api/v1/always-on/agents', {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE },
  }))
  const body = await res!.json() as any
  const bot = body.data.find((a: any) => a.id === botId)
  assert.ok(bot, 'pre-existing bot still listed')
  assert.equal(bot.name, 'Existing bot')
  assert.equal(bot.workspace_id, CLOUD_WORKSPACE)
})

test('K10: an agent whose workspace_id differs is not shown (DTO workspace matches selection)', async t => {
  const h = await startRuntime(t)
  // Simulate the UI's filter: every returned agent must match the selected cloud workspace.
  const listed = await h.call('/api/v1/always-on/agents')
  assert.ok(listed.body.data.every((a: any) => a.workspace_id === CLOUD_WORKSPACE))
  assert.equal(existsSync(join(tempDataDir(t), 'nope')), false)
  assert.equal(listed.body.data.length > 0, true)
})

// L. second review -------------------------------------------------------------

test('L1: refusing to delete a built-in agent leaves its running turn alone', async t => {
  const h = await startRuntime(t, { completions: [completionText('Still here.')], delayProviderMs: 400 })
  const conv = await createConversation(h)
  const sent = await send(h, conv, { content: 'keep going' })
  await new Promise(r => setTimeout(r, 150))
  const refused = await h.call(`/api/v1/always-on/agents/${AGENT_ID}`, { method: 'DELETE' })
  assert.equal(refused.status, 409, refused.text)
  assert.equal(refused.body.error, 'RESOURCE_CONFLICT')
  assert.equal((await waitRun(h, AGENT_ID, sent.body.data.run_id)).status, 'succeeded')
})

test('L2: an event write that fails early in a slow turn fails the run without an unhandled rejection', async t => {
  const unhandled: unknown[] = []
  const listener = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', listener)
  t.after(() => { process.off('unhandledRejection', listener) })
  const logs: string[] = []
  const h = await startRuntime(t, { completions: [completionText('Late.')], delayProviderMs: 300, log: line => logs.push(line) })
  await h.db.prepare(`CREATE TRIGGER fail_start BEFORE INSERT ON local_dashboard_run_events
    WHEN NEW.type = 'message.start'
    BEGIN SELECT RAISE(ABORT, 'simulated event log failure'); END`).run()
  const sent = await send(h, await createConversation(h), { content: 'go' })
  const run = await waitRun(h, AGENT_ID, sent.body.data.run_id)
  assert.equal(run.status, 'failed')
  assert.equal(logs.filter(l => l.includes('event_write_failed')).length, 1, 'logged once')
  assert.deepEqual(unhandled, [])
})

test('L3: a run that breaks before its turn starts is failed, and its thread keeps working', async t => {
  const h = await startRuntime(t, { completions: [completionText('Second works.')] })
  const conv = await createConversation(h)
  await h.db.prepare(`CREATE TRIGGER fail_assistant BEFORE INSERT ON local_dashboard_messages
    WHEN NEW.role = 'assistant' AND NEW.status = 'running'
    BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`).run()
  const first = await send(h, conv, { content: 'one' })
  assert.equal((await waitRun(h, AGENT_ID, first.body.data.run_id)).status, 'failed')
  await h.db.prepare('DROP TRIGGER fail_assistant').run()
  const second = await send(h, conv, { content: 'two' })
  assert.equal((await waitRun(h, AGENT_ID, second.body.data.run_id)).status, 'succeeded')
})

test('L4: an approval that expires while the host is running is settled without a restart', async t => {
  const h = await startRuntime(t)
  const conv = await createConversation(h)
  const at = new Date().toISOString()
  const runId = randomUUID()
  await h.db.prepare(`INSERT INTO local_dashboard_runs
    (id, workspace_id, agent_id, conversation_id, status, source, lane, config_revision, created_at, started_at, updated_at,
     approval_checkpoint, approval_tool, approval_tool_args, approval_created, approval_expires)
    VALUES (?, ?, ?, ?, 'waiting_approval', 'interactive', 'interactive', 0, ?, ?, ?, 'ck', 'write_file', '{}', ?, ?)`)
    .bind(runId, LOCAL_SCOPE, AGENT_ID, conv, at, at, at, at, String(Date.now() + 200)).run()
  const deadline = Date.now() + 9000
  let status = ''
  while (Date.now() < deadline && status !== 'failed') {
    status = (await h.db.prepare('SELECT status FROM local_dashboard_runs WHERE id = ?').bind(runId).first<{ status: string }>())!.status
    await new Promise(r => setTimeout(r, 100))
  }
  assert.equal(status, 'failed')
})

test('L5: a verification still in flight when the workspace changes does not vouch for the new one', async () => {
  let workspace = CLOUD_WORKSPACE
  let release: () => void = () => {}
  const seen: string[] = []
  const auth = createDashboardAuth({
    localToken: LOCAL_TOKEN, workspaceId: LOCAL_SCOPE, cloudWorkspaceId: () => workspace, servicesUrl: 'https://cloud.test.local',
    fetch: (async (_url: any, init: any) => {
      const id = init.headers['X-Workspace-ID']
      seen.push(id)
      if (id === CLOUD_WORKSPACE) await new Promise<void>(r => { release = r })
      return new Response('{}', { status: id === CLOUD_WORKSPACE ? 200 : 403 })
    }) as typeof fetch,
  })
  const token = headerWithExp(Date.now() / 1000 + 3600)
  const headers = (id: string) => new Headers({ authorization: `Bearer ${token}`, 'x-workspace-id': id })
  const first = auth.check(headers(CLOUD_WORKSPACE))
  await new Promise(r => setTimeout(r, 10))
  workspace = OTHER_CLOUD
  auth.clearVerified()
  release()
  await first
  const second = await auth.check(headers(OTHER_CLOUD))
  assert.equal(second.ok, false)
  assert.deepEqual(seen, [CLOUD_WORKSPACE, OTHER_CLOUD])
})
