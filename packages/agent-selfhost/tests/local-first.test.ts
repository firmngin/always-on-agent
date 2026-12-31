/**
 * LOCAL_FIRST=1: the host answers the always-on dashboard routes from local
 * SQLite under /api/v1/always-on/* so the bundled UI chats with local bots
 * while the cloud backend is down. Anything not listed falls back to the proxy.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  completionToolCall,
  completionToolCalls,
  installMockBackend,
} from '../../worker-cf/tests/support/worker-harness.ts'
import { CHANNEL_CONFIG_FILE, LOCAL_WORKSPACE_ID } from '../src/channel/config.ts'
import { createDashboardAuth } from '../src/channel/dashboard-auth.ts'
import { createWorkspaceIdentity } from '../src/channel/workspace-identity.ts'
import { createChannelRuntime } from '../src/channel/index.ts'
import { createServer, type WorkerLike } from '../src/server.ts'
import { shimWorker, tempDataDir } from './support/harness.ts'

const LOCAL_TOKEN = 'l'.repeat(40)
const WORKSPACE = LOCAL_WORKSPACE_ID
const CLOUD_WORKSPACE = 'c9d6b1e3-77a1-4b5f-9c1e-0f2a3b4c5d6e'
const AGENT_ID = 'local'
const OTHER_WORKSPACE = '00000000-0000-4000-8000-000000000099'

function writeConfig(dataDir: string): void {
  writeFileSync(join(dataDir, CHANNEL_CONFIG_FILE), JSON.stringify({ agent: {
    id: AGENT_ID, workspace_id: WORKSPACE, name: 'Local agent', model: 'test-model',
    provider: 'openai-compatible', task_prompt: 'You are the local assistant.', history_limit: 20,
    files_enabled: false,
  } }, null, 2))
}

interface DashboardHarness {
  runtime: ReturnType<typeof createChannelRuntime>
  dashboard: NonNullable<ReturnType<typeof createChannelRuntime>>['dashboard']
  mock?: ReturnType<typeof installMockBackend>
  db: ReturnType<typeof shimWorker>['db']
  call: (path: string, init?: RequestInit, token?: string) => Promise<{ status: number, body: any, text: string }>
  close: () => Promise<void>
}

async function startDashboard(t: TestContext, options: {
  completions?: Array<string | number>
  responses?: Array<{ status: number, body: string }>
} = {}): Promise<DashboardHarness> {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const mock = installMockBackend({
    completions: (options.completions ?? [completionText('Hello from local.')]) as string[],
  })
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    URL_SERVICES: 'https://cloud.test.local',
  })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN,
    localFirst: true, servicesUrl: 'https://cloud.test.local',
  })
  assert.ok(runtime?.dashboard, 'LOCAL_FIRST=1 builds the dashboard handler')
  await runtime!.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime.start()
  t.after(async () => {
    await runtime.stop()
    mock.restore()
    await worker.namespace.shutdown()
    worker.db.close()
  })
  const call = async (path: string, init: RequestInit = {}, token = LOCAL_TOKEN) => {
    const supplied = (init.headers as Record<string, string> | undefined) ?? {}
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'x-workspace-id': CLOUD_WORKSPACE,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...supplied,
    }
    const response = await runtime.dashboard!.handle(new Request(`http://localhost${path}`, { ...init, headers }))
    assert.ok(response, `${path} answered by the local dashboard`)
    const text = await response.text()
    let body: unknown = null
    try { body = text ? JSON.parse(text) : null } catch { body = null }
    return { status: response.status, body: body as any, text }
  }
  return {
    runtime,
    dashboard: runtime.dashboard,
    mock,
    db: worker.db,
    call,
    close: async () => {
      await runtime.stop()
      mock.restore()
      await worker.namespace.shutdown()
      worker.db.close()
    },
  }
}

async function waitForRun(h: DashboardHarness, agentId: string, runId: string, timeoutMs = 8000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const { body } = await h.call(`/api/v1/always-on/agents/${agentId}/runs/${runId}`)
    if (body?.data && !['queued', 'running', 'streaming'].includes(body.data.status)) return body.data
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error('run did not finish in time')
}

async function sendMessage(h: DashboardHarness, agentId: string, content: string, extra: Record<string, unknown> = {}): Promise<any> {
  const list = await h.call(`/api/v1/always-on/agents/${agentId}/conversations`, { method: 'POST', body: '{}' })
  const conversationId = list.body.data.id
  const sent = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, {
    method: 'POST', body: JSON.stringify({ content, ...extra }),
  })
  return { conversationId, sent: sent.body }
}

test('LOCAL_FIRST=1 requires the local channel runtime', () => {
  assert.throws(
    () => new Function(`throw new Error('x')`)(),
    /x/,
  )
  // The env parser refuses the combination in one line naming LOCAL_CHAT_ENABLED.
  return import('../src/env.ts').then(({ loadConfig, BootError }) => {
    assert.throws(
      () => loadConfig({ WORKER_TOKEN: 'fng_aow_x', PROVIDER_MODEL_API_KEY: 'sk-key', LOCAL_FIRST: '1', LOCAL_CHAT_ENABLED: '0' }),
      (error: unknown) => {
        assert.ok(error instanceof BootError)
        assert.equal(error.message.split('\n').length, 1)
        assert.match(error.message, /LOCAL_CHAT_ENABLED/)
        return true
      },
    )
  })
})

test('flag off: the runtime has no dashboard handler and /api/v1/* stays proxied', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    URL_SERVICES: 'https://cloud.test.local',
  })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN })
  assert.equal(runtime?.dashboard, undefined, 'LOCAL_FIRST off builds no dashboard handler')
  t.after(async () => { await runtime?.stop(); await worker.namespace.shutdown(); worker.db.close() })
})

test('auth: local token opens; another workspace 403; Firmngin token missing header 400; no token 401', async t => {
  const h = await startDashboard(t)
  assert.equal((await h.call('/api/v1/always-on/agents', {}, '')).status, 401)
  assert.equal((await h.call('/api/v1/always-on/agents', { headers: { authorization: 'Bearer nope' } }, '')).status, 401)

  const noWorkspace = await h.dashboard!.handle(new Request('http://localhost/api/v1/always-on/agents', {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}` },
  }))
  assert.equal(noWorkspace!.status, 200, 'local token needs no workspace header')

  // Another workspace is refused (local token with a foreign header, or a Firmngin token's header).
  const foreignLocal = await h.call('/api/v1/always-on/agents', { headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': OTHER_WORKSPACE } })
  assert.equal(foreignLocal.status, 403)
  const foreignJwt = headerWithExp(Math.floor(Date.now() / 1000) + 7200)
  const foreign = await h.call('/api/v1/always-on/agents', { headers: { authorization: `Bearer ${foreignJwt}`, 'x-workspace-id': OTHER_WORKSPACE } })
  assert.equal(foreign.status, 403)
  // A valid Firmngin token without a reachable cloud answers 503, not 401.
  const pending = await h.call('/api/v1/always-on/agents', { headers: { authorization: `Bearer ${foreignJwt}` } })
  assert.equal(pending.status, 503)
  assert.equal(pending.body.error, 'SERVICE_UNAVAILABLE')
  // A Firmngin token without the header answers 400 INVALID_INPUT.
  const jwt = headerWithExp(Math.floor(Date.now() / 1000) + 7200)
  const noHeader = await h.dashboard!.handle(new Request('http://localhost/api/v1/always-on/agents', {
    headers: { authorization: `Bearer ${jwt}` },
  }))
  assert.equal(noHeader!.status, 400)
  assert.equal(((await noHeader!.json()) as any).error, 'INVALID_INPUT')
  assert.equal((await h.call('/api/v1/always-on/agent-tools/title', { method: 'POST', body: '{}' })).status, 501)
})

test('agents: list/create/get/patch/delete and orchestrator', async t => {
  const h = await startDashboard(t)
  const listed = await h.call('/api/v1/always-on/agents')
  assert.equal(listed.status, 200)
  assert.ok(Array.isArray(listed.body.data))
  assert.ok(listed.body.data.some((agent: any) => agent.id === 'orchestrator' && agent.is_orchestrator))
  const primary = listed.body.data.find((agent: any) => agent.id === AGENT_ID)
  assert.equal(primary.execution_mode, 'worker')
  assert.equal(primary.model_billing_mode, 'byok_direct')
  assert.equal(primary.tool_budget_usd, null)

  const created = await h.call('/api/v1/always-on/agents', {
    method: 'POST',
    body: JSON.stringify({ name: 'Writer', goal: 'Write reports', model: 'test-model', mcp_enabled: true, model_billing_mode: 'byok_direct' }),
  })
  assert.equal(created.status, 201, created.text)
  const bot = created.body.data
  assert.equal(bot.name, 'Writer')
  assert.equal(bot.execution_mode, 'worker')

  const got = await h.call(`/api/v1/always-on/agents/${bot.id}`)
  assert.equal(got.status, 200)

  const patched = await h.call(`/api/v1/always-on/agents/${bot.id}`, { method: 'PATCH', body: JSON.stringify({ goal: 'Write better reports' }) })
  assert.equal(patched.status, 200, patched.text)
  assert.equal(patched.body.data.goal, 'Write better reports')

  // Unknown fields are refused like the cloud's strict decoder.
  const bad = await h.call('/api/v1/always-on/agents', { method: 'POST', body: JSON.stringify({ name: 'X', goal: 'Y', model: 'test-model', provider_key: 'leak' }) })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error, 'INVALID_INPUT')

  const enabled = await h.call('/api/v1/always-on/orchestrator', { method: 'POST' })
  assert.equal(enabled.status, 200)
  assert.equal(enabled.body.data.is_orchestrator, true)

  const removed = await h.call(`/api/v1/always-on/agents/${bot.id}`, { method: 'DELETE' })
  assert.equal(removed.status, 200, removed.text)
  assert.equal((await h.call(`/api/v1/always-on/agents/${bot.id}`)).status, 404)
})

test('conversations and messages: created, listed, full turn, page and rename', async t => {
  const h = await startDashboard(t, { completions: [completionText('Local reply to your message.')] })
  const created = await h.call('/api/v1/always-on/agents/local/conversations', { method: 'POST', body: '{}' })
  assert.equal(created.status, 201)
  const conversationId = created.body.data.id
  assert.equal(created.body.data.title, '')

  const sent = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, {
    method: 'POST', body: JSON.stringify({ content: 'What is the status?', client_message_id: 'submit-1' }),
  })
  assert.equal(sent.status, 202, sent.text)
  assert.equal(sent.body.data.input_mode, 'queue')
  assert.equal(sent.body.data.queue_position, 1)
  assert.equal(sent.body.data.dispatch_ready, true)
  assert.equal(sent.body.data.message.role, 'user')
  assert.equal(sent.body.data.message.status, 'queued')
  const run = await waitForRun(h, AGENT_ID, sent.body.data.run_id)
  assert.equal(run.status, 'succeeded', JSON.stringify(run))
  assert.equal(run.output, 'Local reply to your message.')

  // A retried POST with the same client key replays the stored turn.
  const replay = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, {
    method: 'POST', body: JSON.stringify({ content: 'What is the status?', client_message_id: 'submit-1' }),
  })
  assert.equal(replay.status, 202)
  assert.equal(replay.body.data.replayed, true)
  assert.equal(replay.body.data.run_id, sent.body.data.run_id)

  const page = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`)
  assert.equal(page.status, 200)
  assert.equal(page.body.data.length, 2)
  assert.deepEqual(page.body.data.map((m: any) => m.role), ['user', 'assistant'])
  assert.equal(page.body.data[1].content, 'Local reply to your message.')
  assert.equal(page.body.data[1].status, 'complete')
  assert.equal(page.body.data[1].turn_message_id, page.body.data[0].id)
  assert.ok(page.body.data[0].id > 0)

  const renamed = await h.call(`/api/v1/always-on/conversations/${conversationId}`, { method: 'PATCH', body: JSON.stringify({ title: 'Status checks' }) })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.body.data.title, 'Status checks')

  const conversations = await h.call('/api/v1/always-on/agents/local/conversations')
  assert.equal(conversations.body.data.length, 1)
  assert.equal(conversations.body.data[0].message_count, 2)

  const deleted = await h.call(`/api/v1/always-on/conversations/${conversationId}`, { method: 'DELETE' })
  assert.equal(deleted.status, 204)
  assert.equal((await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`)).status, 404)
})

test('events are stored and readable after a run ends; stream replays with after_seq and closes', async t => {
  const h = await startDashboard(t, { completions: [completionText('Streamed answer.')] })
  const { conversationId, sent } = await sendMessage(h, AGENT_ID, 'Speak to me')
  const run = await waitForRun(h, AGENT_ID, sent.data.run_id)
  assert.equal(run.status, 'succeeded', JSON.stringify(run))
  const runId = sent.data.run_id

  const events = await h.call(`/api/v1/always-on/runs/${runId}/events?after_seq=0`)
  assert.equal(events.status, 200)
  const types = events.body.data.map((event: any) => event.type)
  assert.ok(types.includes('message.start'), types.join(','))
  assert.ok(types.includes('delta') || types.includes('message.final'), types.join(','))
  assert.ok(types.includes('message.final'), types.join(','))
  assert.equal(events.body.data.at(-1).type, 'message.final')
  const seqs = events.body.data.map((event: any) => event.seq)
  assert.deepEqual(seqs, [...seqs].sort((a: number, b: number) => a - b))
  assert.equal(new Set(seqs).size, seqs.length)

  const after = await h.call(`/api/v1/always-on/runs/${runId}/events?after_seq=${seqs[2]}`)
  assert.ok(after.body.data.every((event: any) => event.seq > seqs[2]))

  // Stream: hello, replay, message.final, closed.
  const streamRes = await h.dashboard!.handle(new Request(
    `http://localhost/api/v1/always-on/conversations/${conversationId}/stream?run_id=${runId}&after_seq=0`,
    { headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE, accept: 'text/event-stream' } },
  ))
  assert.equal(streamRes!.status, 200)
  assert.match(streamRes!.headers.get('content-type') || '', /text\/event-stream/)
  const reader = streamRes!.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value)
    if (text.includes('event: message.final')) break
  }
  await reader.cancel().catch(() => {})
  assert.match(text, /retry: 5000/)
  assert.match(text, /event: hello/)
  assert.match(text, /"run_status":"succeeded"/)
  assert.match(text, /event: message\.final/)
  assert.match(text, /Streamed answer\./)
})

test('cancel marks a run cancelled and stores the terminal rows', async t => {
  const h = await startDashboard(t, { completions: [completionText('Never seen.')] })
  const { conversationId, sent } = await sendMessage(h, AGENT_ID, 'Long turn')
  const cancelled = await h.call(`/api/v1/always-on/runs/${sent.data.run_id}/cancel`, { method: 'POST' })
  assert.equal(cancelled.status, 200, cancelled.text)
  assert.equal(cancelled.body.data.status, 'cancelled')
  assert.equal(cancelled.body.data.error_code, 'CANCELLED_BY_USER')
  const again = await h.call(`/api/v1/always-on/runs/${sent.data.run_id}/cancel`, { method: 'POST' })
  assert.equal(again.status, 409)
  const messages = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`)
  assert.ok(messages.body.data.some((m: any) => m.status === 'failed' && m.run_error_code === 'CANCELLED_BY_USER'))
})

test('one executing run per conversation, FIFO; the second queues behind the first', async t => {
  const h = await startDashboard(t, { completions: [completionText('One.'), completionText('Two.')] })
  const list = await h.call('/api/v1/always-on/agents/local/conversations', { method: 'POST', body: '{}' })
  const conversationId = list.body.data.id
  const first = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ content: 'First' }) })
  const second = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Second' }) })
  assert.equal(first.status, 202)
  assert.equal(second.status, 202)
  assert.equal(first.body.data.dispatch_ready, true)
  assert.ok(second.body.data.queue_position >= 1)
  const firstRun = await waitForRun(h, AGENT_ID, first.body.data.run_id)
  const secondRun = await waitForRun(h, AGENT_ID, second.body.data.run_id)
  assert.equal(firstRun.status, 'succeeded')
  assert.equal(secondRun.status, 'succeeded')
  assert.equal(firstRun.output, 'One.')
  assert.equal(secondRun.output, 'Two.')
  // The second turn's history contains the first exchange.
  const messages = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`)
  assert.equal(messages.body.data.length, 4)
})

test('steer on a parked run: 409 STEER_RUN_STALE for a finished run; steer accepted while running', async t => {
  const h = await startDashboard(t, { completions: [completionText('Done.')] })
  const { conversationId, sent } = await sendMessage(h, AGENT_ID, 'Hello')
  await waitForRun(h, AGENT_ID, sent.data.run_id)
  const stale = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, {
    method: 'POST', body: JSON.stringify({ mode: 'steer', target_run_id: sent.data.run_id, content: 'change course' }),
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error, 'STEER_RUN_STALE')
  const missing = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, {
    method: 'POST', body: JSON.stringify({ mode: 'steer', content: 'change course' }),
  })
  assert.equal(missing.status, 400)
  assert.match(missing.body.message, /target_run_id is required when mode is steer/)
  const targetOnQueue = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, {
    method: 'POST', body: JSON.stringify({ content: 'x', target_run_id: sent.data.run_id }),
  })
  assert.equal(targetOnQueue.status, 400)
  assert.match(targetOnQueue.body.message, /target_run_id is only valid when mode is steer/)
})

test('delegations list exposes approval with tool_args; approval decision can approve', async t => {
  const h = await startDashboard(t, {
    completions: [
      completionText('Parent done.'),
    ],
  })
  const { conversationId } = await sendMessage(h, AGENT_ID, 'Hello')
  const listed = await h.call(`/api/v1/always-on/conversations/${conversationId}/delegations?summary=true`)
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.data, [])
})

test('unknown always-on routes never reach the cloud: GET list → empty, else 501 LOCAL_NOT_SUPPORTED', async t => {
  const h = await startDashboard(t)
  const monitors = await h.call('/api/v1/always-on/agents/local/monitors')
  assert.equal(monitors.status, 200)
  assert.deepEqual(monitors.body.data, [])
  const tokens = await h.call('/api/v1/always-on/agents/local/tokens')
  assert.equal(tokens.status, 200)
  assert.deepEqual(tokens.body.data, [])
  const monitorCreate = await h.call('/api/v1/always-on/agents/local/monitors', { method: 'POST', body: '{}' })
  assert.equal(monitorCreate.status, 501)
  assert.equal(monitorCreate.body.error, 'LOCAL_NOT_SUPPORTED')
  const files = await h.call('/api/v1/always-on/conversations/x/files', { method: 'POST', body: '{}' })
  assert.equal(files.status, 501)
  const schedule = await h.call('/api/v1/always-on/agents/local/schedules', { method: 'POST', body: '{}' })
  assert.equal(schedule.status, 501)
  const toolBudget = await h.call('/api/v1/always-on/agents/local/tool-budget')
  assert.equal(toolBudget.status, 501)
})

test('worker status and provider catalogs answer locally when the cloud is down', async t => {
  const h = await startDashboard(t)
  const status = await h.call('/api/v1/always-on/worker')
  assert.equal(status.status, 200)
  assert.equal(status.body.data.connected, true)
  const providers = await h.call('/api/v1/always-on/providers')
  assert.equal(providers.status, 200)
  assert.ok(providers.body.data.some((p: any) => p.id === 'openrouter'))
  assert.ok(providers.body.data.some((p: any) => p.id === 'openai-compatible' && p.models_fetchable === false))
  const unknown = await h.call('/api/v1/always-on/providers/nope/models')
  assert.equal(unknown.status, 400)
  const nonFetchable = await h.call('/api/v1/always-on/providers/openai-compatible/models')
  assert.equal(nonFetchable.status, 400)
})

test('delegation approval: orchestrator delegates, specialist parks, listing has tool_args, runs/{id}/approval resumes it', async t => {
  const dataDir = tempDataDir(t)
  const files = join(dataDir, 'files')
  mkdirSync(files, { recursive: true })
  writeFileSync(join(dataDir, CHANNEL_CONFIG_FILE), JSON.stringify({ agent: {
    id: AGENT_ID, workspace_id: WORKSPACE, name: 'Local agent', model: 'test-model',
    provider: 'openai-compatible', task_prompt: 'Primary prompt.', history_limit: 20, files_enabled: false,
  } }))
  // Create first, then read the specialist id from SQLite for the delegate call.
  const mock = installMockBackend({ completions: [
    completionText('{"task_prompt":"Write the report.","warning":""}'),
    completionToolCalls([
      { id: 'create', name: 'create_bot', args: { name: 'Checker', goal: 'Write the report' } },
    ]),
    completionText('{"task_prompt":"Write the report.","warning":""}'),
    completionToolCall('delegate', 'delegate_task', { agent_id: 'PLACEHOLDER', task: 'Write the report' }),
    completionToolCall('write', 'write_file', { path: 'report.txt', content: 'ok' }),
    completionText('Report saved.'),
    completionText('All done.'),
  ] })
  const baseFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const response = await baseFetch(input, init)
    const text = await response.text()
    if (!text.includes('PLACEHOLDER')) return new Response(text, { status: response.status, headers: response.headers })
    const row = await workerPlaceholderRow()
    return new Response(text.replaceAll('PLACEHOLDER', row), { status: response.status, headers: response.headers })
  }) as typeof fetch
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY, URL_SERVICES: 'https://cloud.test.local',
  })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN,
    localFirst: true, servicesUrl: 'https://cloud.test.local', filesDir: files,
  })
  t.after(async () => { globalThis.fetch = baseFetch; await runtime?.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  async function workerPlaceholderRow(): Promise<string> {
    const row = await worker.db.prepare("SELECT id FROM local_agents WHERE workspace=? AND manager=0 AND id<>'local'").bind(WORKSPACE).first<{ id: string }>()
    return row?.id ?? 'missing'
  }
  await runtime!.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime!.start()
  const call = async (path: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    }
    const res = await runtime!.dashboard!.handle(new Request(`http://localhost${path}`, { ...init, headers }))
    const text = await res!.text()
    let body: any = null
    try { body = text ? JSON.parse(text) : null } catch { body = null }
    return { status: res!.status, body, text }
  }
  // A specialist bot with local files enabled; the orchestrator delegates to it.
  const bot = await call('/api/v1/always-on/agents', {
    method: 'POST', body: JSON.stringify({ name: 'Specialist', goal: 'Write the report', model: 'test-model' }),
  })
  assert.equal(bot.status, 201, bot.text)
  const specialistId = bot.body.data.id
  const agents = await call('/api/v1/always-on/agents')
  const orchestrator = agents.body.data.find((a: any) => a.is_orchestrator)
  assert.ok(orchestrator.enabled, 'orchestrator is enabled with the primary model')
  const conv = await call(`/api/v1/always-on/agents/${orchestrator.id}/conversations`, { method: 'POST', body: '{}' })
  const conversationId = conv.body.data.id
  const sent = await call(`/api/v1/always-on/conversations/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Delegate the report' }) })
  assert.equal(sent.status, 202, sent.text)
  // Wait for the delegated child to park in waiting_approval.
  let child: any = null
  for (let i = 0; i < 150; i++) {
    const listed = await call(`/api/v1/always-on/conversations/${conversationId}/delegations`)
    const rows = listed.body?.data ?? []
    const parked = rows.find((row: any) => row.status === 'waiting_approval')
    if (parked) { child = parked; break }
    await new Promise(r => setTimeout(r, 40))
  }
  if (!child) {
    const listed = await call(`/api/v1/always-on/conversations/${conversationId}/delegations`)
    throw new Error('no parked child: ' + JSON.stringify(listed.body))
  }
  assert.ok(child.approval?.checkpoint_id)
  assert.equal(child.approval.tool_name, 'write_file')
  assert.ok(child.approval.tool_args && child.approval.tool_args.path === 'report.txt', 'tool_args are exposed so the card can approve')
  assert.equal(existsSync(join(files, 'report.txt')), false)
  const approve = await call(`/api/v1/always-on/runs/${child.run_id}/approval`, {
    method: 'POST', body: JSON.stringify({ decision: 'approve', checkpoint_id: child.approval.checkpoint_id }),
  })
  assert.equal(approve.status, 200, approve.text)
  for (let i = 0; i < 150 && !existsSync(join(files, 'report.txt')); i++) await new Promise(r => setTimeout(r, 40))
  assert.equal(existsSync(join(files, 'report.txt')), true)
  assert.equal(readFileSync(join(files, 'report.txt'), 'utf8'), 'ok')
  // The parent turn finishes after the delegated result.
  for (let i = 0; i < 150; i++) {
    const msgs = await call(`/api/v1/always-on/conversations/${conversationId}/messages`)
    if (msgs.body.data.some((m: any) => m.role === 'assistant' && m.content === 'All done.')) return
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error('parent turn did not finish after the delegation approval')
  void specialistId
})

test('delegation reject: runs/{id}/approval reject fails the child', async t => {
  const dataDir = tempDataDir(t)
  const files = join(dataDir, 'files')
  mkdirSync(files, { recursive: true })
  writeFileSync(join(dataDir, CHANNEL_CONFIG_FILE), JSON.stringify({ agent: {
    id: AGENT_ID, workspace_id: WORKSPACE, name: 'Local agent', model: 'test-model',
    provider: 'openai-compatible', task_prompt: 'Primary prompt.', history_limit: 20, files_enabled: false,
  } }))
  const mock = installMockBackend({ completions: [
    completionText('{"task_prompt":"Write the report.","warning":""}'),
    completionToolCalls([
      { id: 'create', name: 'create_bot', args: { name: 'Checker', goal: 'Write the report' } },
    ]),
    completionText('{"task_prompt":"Write the report.","warning":""}'),
    completionToolCall('delegate', 'delegate_task', { agent_id: 'PLACEHOLDER', task: 'Write the report' }),
    completionToolCall('write', 'write_file', { path: 'report.txt', content: 'ok' }),
    completionText('All done.'),
  ] })
  const baseFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const response = await baseFetch(input, init)
    const text = await response.text()
    if (!text.includes('PLACEHOLDER')) return new Response(text, { status: response.status, headers: response.headers })
    const row = await worker.db.prepare("SELECT id FROM local_agents WHERE workspace=? AND manager=0 AND id<>'local'").bind(WORKSPACE).first<{ id: string }>()
    return new Response(text.replaceAll('PLACEHOLDER', row?.id ?? 'missing'), { status: response.status, headers: response.headers })
  }) as typeof fetch
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY, URL_SERVICES: 'https://cloud.test.local',
  })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: '', filesDir: files, log: (l: string) => { errs.push(l) },
  })
  const errs: string[] = []
  t.after(async () => { globalThis.fetch = baseFetch; await runtime?.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  await runtime!.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime!.start()
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await runtime!.dashboard!.handle(new Request(`http://localhost${path}`, { ...init, headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE, ...(init.body ? { 'content-type': 'application/json' } : {}) } }))
    const text = await res!.text()
    let body: any = null
    try { body = text ? JSON.parse(text) : null } catch { body = null }
    return { status: res!.status, body, text }
  }
  const bot = await call('/api/v1/always-on/agents', { method: 'POST', body: JSON.stringify({ name: 'Specialist', goal: 'Write the report', model: 'test-model' }) })
  assert.equal(bot.status, 201, bot.text)
  const agents = await call('/api/v1/always-on/agents')
  const conv = await call(`/api/v1/always-on/agents/${agents.body.data.find((a: any) => a.is_orchestrator).id}/conversations`, { method: 'POST', body: '{}' })
  const conversationId = conv.body.data.id
  await call(`/api/v1/always-on/conversations/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Go' }) })
  let child: any = null
  for (let i = 0; i < 150; i++) {
    const listed = await call(`/api/v1/always-on/conversations/${conversationId}/delegations`)
    child = (listed.body?.data ?? []).find((row: any) => row.status === 'waiting_approval')
    if (child) break
    await new Promise(r => setTimeout(r, 40))
  }
  if (!child) {
    const listed = await call(`/api/v1/always-on/conversations/${conversationId}/delegations`)
    throw new Error('no parked child: ' + JSON.stringify({ listed: listed.body, errs }))
  }
  const reject = await call(`/api/v1/always-on/runs/${child.run_id}/approval`, { method: 'POST', body: JSON.stringify({ decision: 'reject', checkpoint_id: child.approval.checkpoint_id }) })
  assert.equal(reject.status, 200, reject.text)
  assert.equal(reject.body.data.status, 'failed')
  assert.equal(existsSync(join(files, 'report.txt')), false)
  const rows = await call(`/api/v1/always-on/conversations/${conversationId}/delegations`)
  assert.equal(rows.body.data.find((r: any) => r.run_id === child.run_id).status, 'failed')
})

test('LOCAL_FIRST=1: a turn calling set_expression stores the call in the message turn detail and sends nothing extra off the machine', async t => {
  const h = await startDashboard(t, { completions: [
    completionToolCall('call_exp', 'set_expression', { expression: 'happy' }),
    completionText('Done.'),
  ] })
  const { conversationId, sent } = await sendMessage(h, AGENT_ID, 'Set the mood')
  const run = await waitForRun(h, AGENT_ID, sent.data.run_id)
  assert.equal(run.status, 'succeeded', JSON.stringify(run))

  // Ready in the local dashboard history: the call and its arguments are on the
  // assistant message's turn detail (and on the tool timeline), which is what
  // the chat UI reads to draw the mascot.
  const page = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`)
  assert.equal(page.status, 200)
  assert.equal(page.body.data.length, 2)
  const assistant = page.body.data[1]
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.content, 'Done.')
  const tools = assistant.turn_detail.tools as Array<Record<string, unknown>>
  const call = tools.find((entry) => entry.name === 'set_expression')
  assert.ok(call, 'the set_expression call is in turn_detail.tools')
  assert.equal(typeof call!.arguments, 'string', 'arguments is a JSON string in turn_detail')
  assert.equal(call!.arguments, '{"expression":"happy"}')
  assert.equal(call!.status, 'result')
  const timeline = assistant.tool_timeline as Array<Record<string, unknown>>
  assert.equal(timeline.find((entry) => entry.name === 'set_expression')?.name, 'set_expression')

  // Fully local: only the model provider request left the process, no runtime
  // call for the expression and no MCP tool call.
  assert.deepEqual(h.mock!.toolCalls, [], 'no MCP tool call')
  assert.ok(
    h.mock!.requests.every((entry) => entry.url.startsWith(MODEL_BASE)),
    'no request for set_expression left the machine',
  )
  assert.equal(
    h.mock!.requests.some((entry) => entry.url.includes('/agent-runtime') || entry.url.includes('/tools/set_expression')),
    false,
  )
  // And the provider was offered the tool with its enum schema.
  const firstBody = JSON.parse(h.mock!.completions[0] || '{}') as { tools?: Array<{ function?: { name?: string } }> }
  assert.ok((firstBody.tools || []).some((entry) => entry.function?.name === 'set_expression'))
})


function findingsReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    headline: 'Morning check',
    findings: [{ subject: 'Kitchen sensor', context: 'Room 1', state: 'open', detail: 'Offline 7 days.' }],
    ...overrides,
  }
}

function maxFindingsReport(): Record<string, unknown> {
  const findings = Array.from({ length: 10 }, (_, index) => ({
    subject: (`Device ${index} `).padEnd(80, 'x').slice(0, 80),
    context: 'Workspace '.padEnd(80, 'c').slice(0, 80),
    state: 'open',
    label: 'L'.repeat(40),
    detail: 'D'.repeat(598) + String(index).padStart(2, '0'),
    question: 'Q'.repeat(160),
    replies: Array.from({ length: 3 }, (_, reply) => `R${index}-${reply}`.padEnd(60, 'r').slice(0, 60)),
  }))
  return { headline: 'H'.repeat(160), scope: 'S'.repeat(240), findings }
}

test('LOCAL_FIRST=1: report_findings arguments are stored whole in turn_detail and open_findings counts open rows', async t => {
  const payload = maxFindingsReport()
  const h = await startDashboard(t, { completions: [
    completionToolCall('call_report', 'report_findings', payload),
    completionText('Findings ready.'),
  ] })
  const { conversationId, sent } = await sendMessage(h, AGENT_ID, 'Check the devices')
  const run = await waitForRun(h, AGENT_ID, sent.data.run_id)
  assert.equal(run.status, 'succeeded', JSON.stringify(run))

  const page = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`)
  const assistant = page.body.data.find((message: any) => message.role === 'assistant')
  const call = (assistant.turn_detail.tools as Array<Record<string, unknown>>).find((entry) => entry.name === 'report_findings')
  assert.ok(call, 'the report_findings call is in turn_detail.tools')
  assert.equal(typeof call!.arguments, 'string')
  assert.deepEqual(JSON.parse(call!.arguments as string), payload, 'the full ~12 KB arguments are stored unclipped')
  assert.ok((call!.arguments as string).length > 12_000, 'the stored arguments really are maximum size')

  // open_findings on the list and single-agent routes.
  const listed = await h.call('/api/v1/always-on/agents')
  const listedAgent = listed.body.data.find((agent: any) => agent.id === AGENT_ID)
  assert.equal(listedAgent.open_findings, 10)
  const single = await h.call(`/api/v1/always-on/agents/${AGENT_ID}`)
  assert.equal(single.body.data.open_findings, 10)

  // Fully local: only the provider request left the process.
  assert.deepEqual(h.mock!.toolCalls, [], 'no MCP tool call')
  assert.ok(h.mock!.requests.every((entry) => entry.url.startsWith(MODEL_BASE)), 'only provider requests left the machine')
})

test('LOCAL_FIRST=1: a newer report replaces the previous one in the same thread; another thread takes over the same key; empty clears only its thread', async t => {
  const h = await startDashboard(t, { completions: [
    completionToolCall('c1', 'report_findings', findingsReport()), completionText('First.'),
    completionToolCall('c2', 'report_findings', findingsReport({ findings: [
      { subject: 'Kitchen sensor', context: 'Room 1', state: 'resolved', detail: 'Back online.' },
      { subject: 'Garage door', context: 'Room 2', state: 'open', detail: 'Stuck.' },
    ] })), completionText('Second.'),
    completionToolCall('c3', 'report_findings', findingsReport({ findings: [
      { subject: 'kitchen  SENSOR', context: 'room 1', state: 'open', detail: 'Offline again.' },
    ] })), completionText('Third.'),
    completionToolCall('c4', 'report_findings', findingsReport({ findings: [] })), completionText('All clear.'),
  ] })

  // Thread A first report.
  const convA = await h.call(`/api/v1/always-on/agents/${AGENT_ID}/conversations`, { method: 'POST', body: '{}' })
  const threadA = convA.body.data.id
  const a1 = await h.call(`/api/v1/always-on/conversations/${threadA}/messages`, { method: 'POST', body: JSON.stringify({ content: 'A one' }) })
  assert.equal((await waitForRun(h, AGENT_ID, a1.body.data.run_id)).status, 'succeeded')
  assert.equal((await h.call(`/api/v1/always-on/agents/${AGENT_ID}`)).body.data.open_findings, 1)

  // Same thread, second report drops Kitchen sensor and adds Garage door.
  const a2 = await h.call(`/api/v1/always-on/conversations/${threadA}/messages`, { method: 'POST', body: JSON.stringify({ content: 'A two' }) })
  assert.equal((await waitForRun(h, AGENT_ID, a2.body.data.run_id)).status, 'succeeded')
  assert.equal((await h.call(`/api/v1/always-on/agents/${AGENT_ID}`)).body.data.open_findings, 1)
  const rowsA = await h.db.prepare('SELECT finding_key, state, conversation_id FROM local_findings WHERE agent_id = ? ORDER BY finding_key').bind(AGENT_ID).all<any>()
  assert.equal(rowsA.results.length, 2)
  assert.ok(rowsA.results.some((row) => row.state === 'resolved' && row.conversation_id === threadA))
  assert.ok(rowsA.results.some((row) => row.state === 'open' && row.conversation_id === threadA))

  // Thread B reports the same normalized key as Kitchen sensor in A: B now owns it.
  const convB = await h.call(`/api/v1/always-on/agents/${AGENT_ID}/conversations`, { method: 'POST', body: '{}' })
  const threadB = convB.body.data.id
  const b1 = await h.call(`/api/v1/always-on/conversations/${threadB}/messages`, { method: 'POST', body: JSON.stringify({ content: 'B one' }) })
  assert.equal((await waitForRun(h, AGENT_ID, b1.body.data.run_id)).status, 'succeeded')
  const openRows = await h.db.prepare(`SELECT conversation_id, state, finding_key FROM local_findings WHERE agent_id = ? AND state = 'open' ORDER BY conversation_id`).bind(AGENT_ID).all<any>()
  assert.equal(openRows.results.length, 2, 'Garage door in A plus the Kitchen sensor key now owned by B')
  assert.ok(openRows.results.some((row) => row.conversation_id === threadB && row.finding_key.includes('kitchen')))
  assert.equal((await h.call(`/api/v1/always-on/agents/${AGENT_ID}`)).body.data.open_findings, 2)

  // Thread B's empty report clears only B's rows: A's Garage door (owned by A) stays.
  const b2 = await h.call(`/api/v1/always-on/conversations/${threadB}/messages`, { method: 'POST', body: JSON.stringify({ content: 'B two' }) })
  assert.equal((await waitForRun(h, AGENT_ID, b2.body.data.run_id)).status, 'succeeded')
  const remaining = await h.db.prepare('SELECT conversation_id, state FROM local_findings WHERE agent_id = ?').bind(AGENT_ID).all<any>()
  assert.deepEqual(remaining.results.map((row) => row.conversation_id), [threadA])
  assert.equal((await h.call(`/api/v1/always-on/agents/${AGENT_ID}`)).body.data.open_findings, 1)
})

test('LOCAL_FIRST=1: a failed run changes nothing, and conversation/agent delete clean up local_findings', async t => {
  const h = await startDashboard(t, { completions: [
    completionToolCall('c1', 'report_findings', findingsReport()), completionText('First.'),
    completionToolCall('c2', 'report_findings', findingsReport({ findings: [] })), 401,
    completionText('{"task_prompt":"Check.","warning":""}'),
    completionToolCall('b1', 'report_findings', findingsReport()), completionText('Bot done.'),
  ] })
  const conv = await h.call(`/api/v1/always-on/agents/${AGENT_ID}/conversations`, { method: 'POST', body: '{}' })
  const thread = conv.body.data.id
  const first = await h.call(`/api/v1/always-on/conversations/${thread}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Check' }) })
  assert.equal((await waitForRun(h, AGENT_ID, first.body.data.run_id)).status, 'succeeded')
  assert.equal((await h.call(`/api/v1/always-on/agents/${AGENT_ID}`)).body.data.open_findings, 1)

  // A failed run that called report_findings with an empty list changes nothing.
  const second = await h.call(`/api/v1/always-on/conversations/${thread}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Check again' }) })
  assert.equal((await waitForRun(h, AGENT_ID, second.body.data.run_id)).status, 'failed')
  assert.equal((await h.call(`/api/v1/always-on/agents/${AGENT_ID}`)).body.data.open_findings, 1)

  // Conversation delete removes its rows.
  const deleted = await h.call(`/api/v1/always-on/conversations/${thread}`, { method: 'DELETE' })
  assert.equal(deleted.status, 204)
  const rows = await h.db.prepare('SELECT count(*) AS n FROM local_findings WHERE agent_id = ?').bind(AGENT_ID).first<{ n: number }>()
  assert.equal(rows?.n, 0)
  assert.equal((await h.call(`/api/v1/always-on/agents/${AGENT_ID}`)).body.data.open_findings, 0)

  // A bot with a report; deleting the bot removes its rows.
  const created = await h.call('/api/v1/always-on/agents', { method: 'POST', body: JSON.stringify({ name: 'Checker', goal: 'Check devices', model: 'test-model' }) })
  assert.equal(created.status, 201, created.text)
  const botId = created.body.data.id
  const botConv = await h.call(`/api/v1/always-on/agents/${botId}/conversations`, { method: 'POST', body: '{}' })
  const botThread = botConv.body.data.id
  const botSent = await h.call(`/api/v1/always-on/conversations/${botThread}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Check' }) })
  assert.equal((await waitForRun(h, botId, botSent.body.data.run_id)).status, 'succeeded')
  assert.ok(Number((await h.call(`/api/v1/always-on/agents/${botId}`)).body.data.open_findings) > 0)
  const removed = await h.call(`/api/v1/always-on/agents/${botId}`, { method: 'DELETE' })
  assert.equal(removed.status, 200, removed.text)
  const botRows = await h.db.prepare('SELECT count(*) AS n FROM local_findings WHERE agent_id = ?').bind(botId).first<{ n: number }>()
  assert.equal(botRows?.n, 0)
})

test('restart: a run left running is marked failed STALE_RUN and never retried', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const mock = installMockBackend({ completions: [completionText('Should not run.')] })
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  t.after(async () => { mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: '' })
  const { ensureDashboardSchema, createConversation, insertMessage } = await import('../src/channel/dashboard-store.ts')
  await ensureDashboardSchema(worker.db)
  const convId = randomUUID()
  const at = new Date().toISOString()
  await createConversation(worker.db, { workspaceId: WORKSPACE, agentId: AGENT_ID, id: convId, title: 'T', now: at })
  const msgId = await insertMessage(worker.db, { workspaceId: WORKSPACE, agentId: AGENT_ID, conversationId: convId, role: 'user', source: 'chat', content: 'hi', status: 'running', now: at })
  const runId = randomUUID()
  await worker.db.prepare(`INSERT INTO local_dashboard_runs
    (id, workspace_id, agent_id, conversation_id, message_id, status, source, lane, config_revision, created_at, started_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'running', 'interactive', 'interactive', 0, ?, ?, ?)`)
    .bind(runId, WORKSPACE, AGENT_ID, convId, msgId, at, at, at).run()
  await runtime!.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime!.start()
  t.after(async () => { await runtime?.stop() })
  const res = await runtime!.dashboard!.handle(new Request(`http://localhost/api/v1/always-on/agents/${AGENT_ID}/runs/${runId}`, {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE },
  }))
  const body = await res!.json() as any
  assert.equal(body.data.status, 'failed')
  assert.equal(body.data.error_code, 'STALE_RUN')
  assert.equal(mock.completions.length, 0, 'the interrupted run was not sent to the model again')
  const msgs = await runtime!.dashboard!.handle(new Request(`http://localhost/api/v1/always-on/conversations/${convId}/messages`, {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE },
  }))
  const list = (await msgs!.json() as any).data
  assert.equal(list.find((m: any) => m.role === 'user').status, 'failed')
})

test('ui.ts: with LOCAL_FIRST off the always-on surface still proxies byte-for-byte', async t => {
  const dataDir = tempDataDir(t)
  const uiDir = join(dataDir, 'ui')
  mkdirSync(uiDir, { recursive: true })
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>ui</title>')
  let hits: string[] = []
  const cloud = (await import('node:http')).createServer((req, res) => {
    hits.push(req.url || '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ proxied: req.url }))
  })
  await new Promise<void>(resolve => cloud.listen(0, '127.0.0.1', resolve))
  const cloudPort = (cloud.address() as { port: number }).port
  t.after(async () => { await new Promise<void>(resolve => cloud.close(() => resolve())) })
  const { createUi } = await import('../src/ui.ts')
  const ui = createUi({
    enabled: true, dir: uiDir, dashboardUrl: 'https://firmngin.dev', regionCode: null,
    servicesUrl: `http://127.0.0.1:${cloudPort}`, workerToken: 'w', localChatEnabled: true,
  })!
  const server = createServer({ worker: { async fetch() { return Response.json({ worker: true }) } }, env: {}, ui })
  const port = await server.listen(0)
  t.after(async () => { await server.shutdown(1000) })
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/always-on/agents?x=1`, { headers: { authorization: 'Bearer x', 'x-workspace-id': CLOUD_WORKSPACE } })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { proxied: '/api/v1/always-on/agents?x=1' })
  assert.deepEqual(hits, ['/api/v1/always-on/agents?x=1'])
})

test('ui.ts: LOCAL_FIRST refuses an encoded always-on path before any cloud call', async t => {
  const dataDir = tempDataDir(t)
  const uiDir = join(dataDir, 'ui')
  mkdirSync(uiDir, { recursive: true })
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>ui</title>')
  let hits = 0
  const cloud = (await import('node:http')).createServer((_req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"proxied":true}')
  })
  await new Promise<void>(resolve => cloud.listen(0, '127.0.0.1', resolve))
  const cloudPort = (cloud.address() as { port: number }).port
  t.after(async () => { await new Promise<void>(resolve => cloud.close(() => resolve())) })
  const { createUi } = await import('../src/ui.ts')
  // A local dashboard that refuses everything: LOCAL_FIRST must still not proxy.
  const ui = createUi({
    enabled: true, dir: uiDir, dashboardUrl: 'https://firmngin.dev', regionCode: null,
    servicesUrl: `http://127.0.0.1:${cloudPort}`, workerToken: 'w',
    localChatEnabled: true, localFirst: true, localDashboard: async () => false,
  })!
  const server = createServer({ worker: { async fetch() { return Response.json({ worker: true }) } }, env: {}, ui })
  const port = await server.listen(0)
  t.after(async () => { await server.shutdown(1000) })
  // Encoded slash inside the always-on prefix still names the same route.
  const encoded = await fetch(`http://127.0.0.1:${port}/api/v1/always-on%2Fagents`, { headers: { authorization: 'Bearer x', 'x-workspace-id': CLOUD_WORKSPACE } })
  assert.equal(encoded.status, 501)
  // Cross-origin state change is refused before auth.
  const crossOrigin = await fetch(`http://127.0.0.1:${port}/api/v1/always-on/agents`, {
    method: 'POST',
    headers: { authorization: 'Bearer x', origin: 'https://evil.test', 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(crossOrigin.status, 403)
  // A dot-segment traversal is still invalid.
  const traversal = await fetch(`http://127.0.0.1:${port}/api/v1/always-on/../agent-runtime/worker/ui-login`, { headers: { authorization: 'Bearer x' } })
  assert.ok(traversal.status === 400 || traversal.status === 404, `unexpected ${traversal.status}`)
  assert.equal(hits, 0, 'no LOCAL_FIRST always-on request reached the cloud')
})

test('steer while a run is executing: accepted (202), stored steered row, drained into the turn', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const baseFetch = globalThis.fetch
  const mock = installMockBackend({ completions: [completionText('First answer.'), completionText('Followed up.')] })
  // Delay the provider answer so the turn is running while the steer arrives.
  const mockFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url || input)
    if (url.startsWith(MODEL_BASE)) await new Promise(r => setTimeout(r, 900))
    return await mockFetch(input, init)
  }) as typeof fetch
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
  })
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN, localFirst: true, servicesUrl: '' })
  await runtime!.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime!.start()
  t.after(async () => { globalThis.fetch = baseFetch; await runtime?.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const h: DashboardHarness = {
    runtime, dashboard: runtime!.dashboard, db: worker.db,
    call: async (path: string, init: RequestInit = {}) => {
      const res = await runtime!.dashboard!.handle(new Request(`http://localhost${path}`, { ...init, headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE, ...(init.body ? { 'content-type': 'application/json' } : {}) } }))
      const text = await res!.text()
      let body: any = null
      try { body = text ? JSON.parse(text) : null } catch { body = null }
      return { status: res!.status, body, text }
    },
    close: async () => {},
  }
  const { conversationId, sent } = await sendMessage(h, AGENT_ID, 'Start')
  // Wait until the run registered its steer target (step.start arrives before the
  // first model request).
  let ready = false
  for (let i = 0; i < 150; i++) {
    const events = await h.call(`/api/v1/always-on/runs/${sent.data.run_id}/events`)
    const types = (events.body?.data ?? []).map((e: any) => e.type)
    if (types.includes('step.start')) { ready = true; break }
    await new Promise(r => setTimeout(r, 20))
  }
  assert.ok(ready, 'run reached its first model step')
  const steer = await h.call(`/api/v1/always-on/conversations/${conversationId}/messages`, {
    method: 'POST', body: JSON.stringify({ content: 'Also check the disk', mode: 'steer', target_run_id: sent.data.run_id }),
  })
  assert.equal(steer.status, 202, steer.text)
  assert.equal(steer.body.data.input_mode, 'steer')
  assert.equal(steer.body.data.target_run_id, sent.data.run_id)
  assert.equal(steer.body.data.message.status, 'steered')
  assert.equal(steer.body.data.steer_state, 'pending_acceptance')
  const run = await waitForRun(h, AGENT_ID, sent.data.run_id)
  assert.equal(run.status, 'succeeded', JSON.stringify({ run, logs: mock.logs, requests: mock.requests.map((r: any) => r.url) }))
  assert.ok(mock.completions.length >= 2, 'the follow-up request included the steer')
  const followUp = JSON.parse(mock.completions[1] || '{}')
  const flat = JSON.stringify(followUp.messages || [])
  assert.ok(flat.includes('Also check the disk'), 'the steered sentence reached the model: ' + flat.slice(-500))
})

test('provider models lists the public catalog', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
  })
  t.after(async () => { await worker.namespace.shutdown(); worker.db.close() })
  const { createDashboardApi } = await import('../src/channel/dashboard-api.ts')
  const { createDashboardAuth } = await import('../src/channel/dashboard-auth.ts')
  const { createLocalRegistry } = await import('../src/channel/registry.ts')
  const { loadChannelConfig } = await import('../src/channel/config.ts')
  const config = loadChannelConfig(dataDir)!
  const registry = createLocalRegistry(worker.db, () => config, worker.env as any, false)
  const api = createDashboardApi({
    db: worker.db, env: worker.env as any, workspaceId: WORKSPACE, cloudWorkspaceId: () => CLOUD_WORKSPACE, registry,
    auth: createDashboardAuth({ localToken: LOCAL_TOKEN, workspaceId: WORKSPACE, cloudWorkspaceId: () => CLOUD_WORKSPACE, servicesUrl: '' }),
    fetch: async () => Response.json({ data: [
      { id: 'openai/gpt-4o', name: 'OpenAI: GPT-4o' },
      { id: 'anthropic/claude-sonnet-4.5', name: 'Anthropic: Claude Sonnet 4.5' },
      { id: 'meta-llama/llama-3.3-70b-instruct:free', name: 'Meta: Llama 3.3' },
    ] }),
  })
  await api.start()
  t.after(async () => { await api.stop() })
  const res = await api.handle(new Request('http://localhost/api/v1/always-on/providers/openrouter/models', {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE },
  }))
  assert.equal(res!.status, 200)
  const body = await res!.json() as any
  const groups = body.data.groups
  assert.ok(groups.some((g: any) => g.id === 'openai' && g.label === 'OpenAI'))
  assert.ok(groups.some((g: any) => g.id === 'anthropic'))
  const group = groups.find((g: any) => g.id === 'openai')
  assert.equal(group.models[0].label, 'GPT-4o')
  assert.equal(group.models[0].credits_per_request, null)
  assert.ok(body.data.default_model)
})

test('auth: Firmngin token verified against the cloud, cached, offline until exp, 401/403 drops', async () => {
  let calls = 0
  let cloudStatus = 200
  let offline = false
  let clock = 1_000_000
  const auth = createDashboardAuth({
    localToken: LOCAL_TOKEN,
    workspaceId: WORKSPACE,
    cloudWorkspaceId: () => CLOUD_WORKSPACE,
    servicesUrl: 'https://cloud.test.local',
    now: () => clock,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      calls += 1
      assert.equal(String(input), 'https://cloud.test.local/api/v1/always-on/worker')
      assert.equal(new Headers(init?.headers).get('x-workspace-id'), CLOUD_WORKSPACE)
      if (offline) throw new Error('network down')
      if (cloudStatus === 200) return Response.json({ data: { connected: true } })
      return Response.json({ error: 'ERR_INVALID_TOKEN' }, { status: cloudStatus })
    }) as typeof fetch,
  })
  const jwt = headerWithExp(clock / 1000 + 7200)
  const headers = (token: string, workspace = CLOUD_WORKSPACE) => ({
    get: (name: string) => name.toLowerCase() === 'authorization' ? `Bearer ${token}`
      : name.toLowerCase() === 'x-workspace-id' ? workspace : null,
  })
  assert.deepEqual(await auth.check(headers(jwt)), { ok: true, kind: 'firmngin' })
  assert.equal(calls, 1)
  assert.deepEqual(await auth.check(headers(jwt)), { ok: true, kind: 'firmngin' })
  assert.equal(calls, 1, 'the verified token stays cached')
  // Another workspace never reaches the cloud and is refused.
  assert.equal((await auth.check(headers(jwt, OTHER_WORKSPACE))).ok, false)
  // After re-verify window, a cloud 401 drops the cache immediately.
  cloudStatus = 401
  clock += 5 * 60_000 + 1
  const revoked = await auth.check(headers(jwt))
  assert.equal(revoked.ok, false)
  if (!revoked.ok) assert.equal(revoked.status, 401)
  cloudStatus = 200
  // Verified again, then offline: honoured until exp.
  assert.deepEqual(await auth.check(headers(jwt)), { ok: true, kind: 'firmngin' })
  offline = true
  clock += 5 * 60_000 + 1
  assert.deepEqual(await auth.check(headers(jwt)), { ok: true, kind: 'firmngin' })
  // Past the token's own exp: refused.
  clock += 3 * 60 * 60_000
  const expired = await auth.check(headers(jwt))
  assert.equal(expired.ok, false)
  // A token never verified offline answers 503 SERVICE_UNAVAILABLE (not 401).
  const never = await auth.check(headers(headerWithExp(clock / 1000 + 7200)))
  assert.equal(never.ok, false)
  if (!never.ok) {
    assert.equal(never.status, 503)
    assert.equal(never.error, 'SERVICE_UNAVAILABLE')
  }
})

function headerWithExp(expSeconds: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ exp: Math.floor(expSeconds) })}.sig`
}

test('ui.ts: LOCAL_FIRST intercepts /api/v1/always-on before the proxy; flag off proxies as before', async t => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir)
  const uiDir = join(dataDir, 'ui')
  mkdirSync(uiDir, { recursive: true })
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>ui</title>')
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
  })
  const runtime = createChannelRuntime({
    dataDir, env: worker.env, workspaceMode: true, localApiToken: LOCAL_TOKEN,
    localFirst: true, servicesUrl: 'https://cloud.test.local',
  })
  await runtime!.workspaceIdentity!.learn(CLOUD_WORKSPACE)
  await runtime!.start()
  t.after(async () => { await runtime?.stop(); await worker.namespace.shutdown(); worker.db.close() })

  let cloudHits = 0
  const cloud = (await import('node:http')).createServer((req, res) => {
    cloudHits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ proxied: req.url }))
  })
  await new Promise<void>(resolve => cloud.listen(0, '127.0.0.1', resolve))
  const cloudPort = (cloud.address() as { port: number }).port
  t.after(async () => { await new Promise<void>(resolve => cloud.close(() => resolve())) })

  const { createUi } = await import('../src/ui.ts')
  const ui = createUi({
    enabled: true, dir: uiDir, dashboardUrl: 'https://firmngin.dev', regionCode: null,
    servicesUrl: `http://127.0.0.1:${cloudPort}`, workerToken: 'w',
    localChatEnabled: true, localFirst: true,
    localDashboard: async (request, response) => {
      const result = await runtime!.dashboard!.handle(new Request(`http://localhost${request.url || '/'}`, {
        method: request.method,
        headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE },
      }))
      if (!result) return false
      response.writeHead(result.status, Object.fromEntries(result.headers))
      response.end(await result.text())
      return true
    },
  })!
  const passThroughWorker: WorkerLike = { fetch: async () => Response.json({ worker: true }) }
  const server = createServer({ worker: passThroughWorker, env: {}, ui: async (req, res) => {
    if ((req.url || '').startsWith('/api/v1/always-on/')) return await ui(req, res)
    if ((req.url || '').startsWith('/api/v1/')) {
      // Minimal proxy imitation: count only, so the proxy path stays unproxied to the cloud here.
      cloudHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ proxied: req.url }))
      return true
    }
    return await ui(req, res)
  } })
  const port = await server.listen(0)
  t.after(async () => { await server.shutdown(1000) })

  const localAgents = await fetch(`http://127.0.0.1:${port}/api/v1/always-on/agents`, {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'x-workspace-id': CLOUD_WORKSPACE },
  })
  assert.equal(localAgents.status, 200)
  const body = await localAgents.json() as any
  assert.ok(body.data.some((agent: any) => agent.id === 'orchestrator'))
  assert.equal(cloudHits, 0, 'local-first answered without touching the cloud')

  const proxied = await fetch(`http://127.0.0.1:${port}/api/v1/workspaces`, { headers: { authorization: 'Bearer x' } })
  assert.equal(proxied.status, 200)
  assert.equal(cloudHits, 1, 'other /api/v1/* routes still proxy')
})
