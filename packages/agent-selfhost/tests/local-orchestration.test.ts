import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { shimWorker, tempDataDir, WORKSPACE_ID } from './support/harness.ts'
import { MODEL_API_KEY, MODEL_BASE, installMockBackend, completionText, completionToolCall, completionToolCalls } from '../../worker-cf/tests/support/worker-harness.ts'
import { runChannelTurn } from '../../worker-cf/src/index.ts'
import { createLocalFileTools } from '../src/channel/files-tools.ts'

test('a delegated local write parks in SQLite and resumes only with the saved checkpoint', async t => {
  const dir = tempDataDir(t)
  const files = join(dir, 'files')
  mkdirSync(files, { recursive: true })
  const mock = installMockBackend({ completions: [
    completionToolCall('write', 'write_file', { path: 'report.txt', content: 'ok' }), completionText('Saved'),
  ] })
  const worker = shimWorker(dir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  t.after(async () => { mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  const input = {
    conversationId: randomUUID(), runId: randomUUID(), history: [], message: { content: 'Save report' },
    config: { workspaceId: WORKSPACE_ID, agentId: randomUUID(), model: 'test', taskPrompt: 'Write reports' },
    orchestrated: true, localFiles: true, extraTools: createLocalFileTools(files),
  }
  const first = await runChannelTurn(input, worker.env as any)
  assert.equal(first.status, 'waiting_approval')
  assert.ok(first.approval?.checkpoint_id)
  assert.equal(existsSync(join(files, 'report.txt')), false)
  const stale = await runChannelTurn({ ...input, approvedCheckpoint: 'wrong' }, worker.env as any)
  assert.equal(stale.status, 'failed')
  assert.equal(existsSync(join(files, 'report.txt')), false)
  const resumed = await runChannelTurn({ ...input, approvedCheckpoint: first.approval.checkpoint_id }, worker.env as any)
  assert.equal(resumed.status, 'succeeded')
  assert.equal(readFileSync(join(files, 'report.txt'), 'utf8'), 'ok')
  assert.ok(!mock.requests.some(r => r.url.includes('/agent-runtime/')))
})

test('connected host delegates privately in SQLite without contacting the workspace API', async t => {
  const { createChannelRuntime } = await import('../src/channel/index.ts')
  const { saveChannelConfig } = await import('../src/channel/config.ts')
  const dataDir = tempDataDir(t)
  const mock = installMockBackend({ completions: [
    completionToolCall('delegate', 'delegate_task', { agent_id: 'analyst', task: 'Check report' }),
    completionText('Report checked'), completionText('One summary'),
  ] })
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  saveChannelConfig(dataDir, { id: 'analyst', workspace_id: WORKSPACE_ID, name: 'Analyst',
    model: 'test-model', task_prompt: 'Check reports', history_limit: 20 })
  const localApiToken = 'a'.repeat(40)
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken, localApprovalToken: 'b'.repeat(40) })!
  t.after(async () => { await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  await runtime.start()
  const api = async (path: string, id = '', body?: unknown): Promise<any> => {
    const res = await runtime.fetch!(new Request('http://localhost/local/v1/' + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { authorization: 'Bearer ' + localApiToken, 'x-local-agent-id': id, 'content-type': 'application/json' },
    }))
    assert.ok(res?.ok, path + ' ' + res?.status)
    return res!.json()
  }
  assert.equal((await runtime.fetch!(new Request('http://localhost/local/v1/agents')))?.status, 401)
  const { items } = await api('agents')
  const agent = items.find((a: { is_orchestrator?: boolean }) => a.is_orchestrator)
  assert.ok(agent, 'the built-in orchestrator is listed without any POST')
  const job = await api('threads/work/messages', agent.id, { id: 'one', content: 'PRIVATE_PARENT_CONTEXT' })
  for (let i = 0; i < 100; i++) {
    const run = await api('runs/' + job.id, agent.id)
    if (!['queued', 'running'].includes(run.status)) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal((await api('runs/' + job.id, agent.id)).content, 'One summary')
  assert.equal((await api('delegations?thread_id=work', agent.id)).items[0].output, 'Report checked')
  assert.deepEqual((await api('delegations?thread_id=work', 'analyst')).items, [])
  assert.match(mock.completions[1], /Check report/)
  assert.doesNotMatch(mock.completions[1], /PRIVATE_PARENT_CONTEXT|delegate_task|spawn_subagent/)
  assert.equal(mock.completions.length, 3)
  assert.ok(mock.requests.every(r => r.url.startsWith(MODEL_BASE)))
})

test('standalone boots without a config file and rejects decisions without a separate secret', async t => {
  const { createChannelRuntime } = await import('../src/channel/index.ts')
  const dataDir = tempDataDir(t)
  const worker = shimWorker(dataDir, { SELFHOST_MODE: 'standalone', WORKER_TOKEN: '' })
  const token = 's'.repeat(40)
  const runtime = createChannelRuntime({ dataDir, env: worker.env, localApiToken: token, localApprovalToken: 't'.repeat(40) })!
  t.after(async () => { await runtime.stop(); await worker.namespace.shutdown(); worker.db.close() })
  await runtime.start()
  const headers = { authorization: 'Bearer ' + token }
  const list = await runtime.fetch!(new Request('http://localhost/local/v1/agents', { headers }))
  const { items } = await list!.json() as { items: Array<{ id: string, prompt_status: string, enabled: boolean, is_orchestrator: boolean }> }
  assert.equal(items[0].prompt_status, 'draft')
  assert.equal(items[0].enabled, false)
  const orchestrator = items.find(a => a.is_orchestrator)
  assert.equal(orchestrator?.prompt_status, 'draft')
  assert.equal(orchestrator?.enabled, false)
  const denied = await runtime.fetch!(new Request('http://localhost/local/v1/delegations/' + randomUUID() + '/decision', {
    method: 'POST', headers: { ...headers, 'x-local-approval-token': token },
    body: JSON.stringify({ decision: 'approve', checkpoint_id: 'stale' }),
  }))
  assert.equal(denied?.status, 403)
})

test('a repeated request reuses the saved result and the ninth distinct delegation is refused', async t => {
  const { createLocalRegistry } = await import('../src/channel/registry.ts')
  const { createLocalOrchestration } = await import('../src/channel/orchestration.ts')
  const worker = shimWorker(tempDataDir(t), { SELFHOST_MODE: 'standalone', MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const mock = installMockBackend({ completions: Array.from({length: 8}, () => completionText('Checked')) })
  const config = { id: 'analyst', workspace_id: WORKSPACE_ID, name: 'Analyst', model: 'test-model', task_prompt: 'Check reports', history_limit: 20 }
  const registry = createLocalRegistry(worker.db, () => config, worker.env as any, false)
  const local = createLocalOrchestration(worker.db, worker.env as any, registry, WORKSPACE_ID)
  t.after(async () => { await local.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  await local.start()
  const manager = await local.manager(randomUUID(), 'thread')
  const send = (n: number) => manager.delegate({ request_id: 'r' + n, agent_id: 'analyst', task: 'Report ' + n })
  const first = await send(0)
  assert.equal(first.status, 200)
  assert.deepEqual(await send(0), first)
  for (let i = 1; i < 8; i++) assert.equal((await send(i)).status, 200)
  assert.equal((await send(8)).status, 429)
  assert.equal(mock.completions.length, 8)
})

test('one local turn creates a bot, delegates to it, and a repeated create yields one bot', async t => {
  const { createChannelRuntime } = await import('../src/channel/index.ts')
  const { saveChannelConfig } = await import('../src/channel/config.ts')
  const dataDir = tempDataDir(t)
  // create_bot (generated instructions), delegate_task (bot turn), final answer.
  const mock = installMockBackend({ completions: [
    completionToolCalls([{ id: 'create', name: 'create_bot', args: { name: 'Checker', goal: 'Check the report' } }]),
    completionText('{"task_prompt":"Check the report.","warning":""}'),
    completionToolCall('delegate', 'delegate_task', { agent_id: 'PLACEHOLDER', task: 'Check it' }),
    completionText('Checked by bot'),
    completionText('All done'),
  ] })
  const worker = shimWorker(dataDir, { MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  saveChannelConfig(dataDir, { id: 'local', workspace_id: WORKSPACE_ID, name: 'Local',
    model: 'test-model', task_prompt: 'Primary prompt.', history_limit: 20 })
  const token = 'a'.repeat(40)
  const runtime = createChannelRuntime({ dataDir, env: worker.env, workspaceMode: true, localApiToken: token, localApprovalToken: 'b'.repeat(40) })!
  // The model reads the created bot's id from create_bot's result; the static mock
  // gets it substituted here once the bot row exists.
  const baseFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const response = await baseFetch(input, init)
    const text = await response.text()
    if (!text.includes('PLACEHOLDER')) return new Response(text, { status: response.status, headers: response.headers })
    const row = await worker.db.prepare("SELECT id FROM local_agents WHERE workspace=? AND manager=0 AND id<>'local'").bind(WORKSPACE_ID).first<{ id: string }>()
    return new Response(text.replaceAll('PLACEHOLDER', row?.id ?? 'missing'), { status: response.status, headers: response.headers })
  }) as typeof fetch
  t.after(() => { globalThis.fetch = baseFetch })
  t.after(async () => { await runtime.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  await runtime.start()
  const api = async (path: string, id = '', body?: unknown): Promise<any> => {
    const res = await runtime.fetch!(new Request('http://localhost/local/v1/' + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { authorization: 'Bearer ' + token, 'x-local-agent-id': id, 'content-type': 'application/json' },
    }))
    assert.ok(res?.ok, path + ' ' + res?.status)
    return res!.json()
  }
  const { items } = await api('agents')
  const orchestrator = items.find((a: any) => a.is_orchestrator)
  assert.equal(orchestrator.id, 'orchestrator')
  assert.equal(orchestrator.enabled, true)
  const job = await api('threads/work/messages', 'orchestrator', { id: 'one', content: 'Create a bot and check the report' })
  for (let i = 0; i < 100; i++) {
    const run = await api('runs/' + job.id, 'orchestrator')
    if (!['queued', 'running'].includes(run.status)) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal((await api('runs/' + job.id, 'orchestrator')).content, 'All done')
  const bots = (await api('agents')).items.filter((a: any) => !a.is_orchestrator && a.id !== 'local')
  assert.equal(bots.length, 1)
  const delegations = await api('delegations?thread_id=work', 'orchestrator')
  assert.equal(delegations.items.length, 1)
  assert.equal(delegations.items[0].agent_name, bots[0].name)
  assert.equal(delegations.items[0].output, 'Checked by bot')
})

test('overlapping orchestrator turns derive bot ids from their own run', async t => {
  const { createLocalRegistry } = await import('../src/channel/registry.ts')
  const { createLocalOrchestration, botIdFor } = await import('../src/channel/orchestration.ts')
  const worker = shimWorker(tempDataDir(t), { SELFHOST_MODE: 'standalone', MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const mock = installMockBackend({ completions: [completionText('Draft'), completionText('Draft')] })
  const config = { id: 'local', workspace_id: WORKSPACE_ID, name: 'Local', model: 'test-model', task_prompt: 'Help', history_limit: 20 }
  const registry = createLocalRegistry(worker.db, () => config, worker.env as any, false)
  const local = createLocalOrchestration(worker.db, worker.env as any, registry, WORKSPACE_ID)
  t.after(async () => { await local.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  await local.start()
  const first = await (await local.manager('run-a', 'a')).agents!()
  await local.manager('run-b', 'b')
  const made = await first.manage('create_bot', { request_id: 'r', name: 'One', goal: 'Do one thing' })
  assert.equal(JSON.parse(made.body).data.agent.id, botIdFor('run-a', 'r'))
})

test('a standalone local bot created with mcp_enabled true still works without WORKER_TOKEN', async t => {
  const { createLocalRegistry } = await import('../src/channel/registry.ts')
  const { createLocalOrchestration } = await import('../src/channel/orchestration.ts')
  const worker = shimWorker(tempDataDir(t), { SELFHOST_MODE: 'standalone', WORKER_TOKEN: '', MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY })
  const mock = installMockBackend({ completions: [completionText('{"task_prompt":"Check reports.","warning":""}')] })
  const config = { id: 'local', workspace_id: WORKSPACE_ID, name: 'Local', model: 'test-model', task_prompt: 'Help', history_limit: 20 }
  const registry = createLocalRegistry(worker.db, () => config, worker.env as any, false)
  const local = createLocalOrchestration(worker.db, worker.env as any, registry, WORKSPACE_ID)
  t.after(async () => { await local.stop(); mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  await local.start()
  const manager = await local.manager(randomUUID(), 'thread')
  const made = await (await manager.agents!()).manage('create_bot', {
    request_id: 'r', name: 'Checker', goal: 'Check the report', mcp_enabled: true,
  })
  assert.equal(made.status, 201, made.body)
  const agent = await registry.get(JSON.parse(made.body).data.agent.id)
  assert.ok(agent)
  assert.equal(agent.mcp_enabled, false, 'no WORKER_TOKEN means no workspace MCP')
  assert.equal(agent.prompt_status, 'ready')
  assert.ok(!registry.capabilities(agent).includes('workspace MCP (read only)'))
})
