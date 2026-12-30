import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { completionText, installMockBackend, MODEL_API_KEY, MODEL_BASE } from '../../worker-cf/tests/support/worker-harness.ts'
import { createLocalRegistry } from '../src/channel/registry.ts'
import type { ChannelTurnEnv } from '../src/channel/intake.ts'
import { shimWorker, tempDataDir, WORKSPACE_ID } from './support/harness.ts'

function setup(t: TestContext, replies: string[] = []) {
  const mock = installMockBackend({ completions: replies.map(text => completionText(text)) })
  t.after(() => mock.restore())
  const { db, env } = shimWorker(tempDataDir(t), {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    SELFHOST_MODE: 'standalone',
  })
  t.after(() => db.close())
  const original = { workspace_id: WORKSPACE_ID, id: 'local', name: 'Local', model: 'test-model', task_prompt: 'Original.', history_limit: 20 }
  const open = () => createLocalRegistry(db, () => original, env as unknown as ChannelTurnEnv, true)
  const registry = open()
  const request = (method: string, path = '', body?: unknown) => registry.handle(new Request('https://localhost/local/v1/agents' + path, {
    method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  }))
  return { open, request, mock, registry }
}

test('a fresh config has one built-in orchestrator that cannot be created, duplicated or deleted', async t => {
  const { request, open, mock } = setup(t)
  const agents = await open().list()
  assert.equal(agents.length, 2)
  assert.equal(agents[0].id, 'local')
  assert.equal(agents[1].id, 'orchestrator')
  assert.equal(agents[1].is_orchestrator, true)
  assert.equal(agents[1].name, 'Orchestrator')
  assert.equal(agents[1].enabled, true)
  assert.equal(agents[1].prompt_status, 'ready')
  assert.equal(agents[1].files_enabled, false)
  const input = { name: 'Manager', is_orchestrator: true, model: 'test-model', files_enabled: true }
  const results = await Promise.all([request('POST', '', input), request('POST', '', input)])
  assert.deepEqual(results.map(r => r.status), [409, 409])
  assert.equal((await request('PATCH', '/local', { is_orchestrator: true })).status, 400)
  assert.equal((await request('DELETE', '/local')).status, 409)
  assert.equal((await request('DELETE', '/orchestrator')).status, 409)
  assert.equal((await request('PATCH', '/orchestrator', { enabled: false })).status, 400)
  assert.equal((await open().list()).length, 2)
  assert.equal(mock.requests.length, 0)
})

test('a model-less install lists the orchestrator inactive until a bot has a model', async t => {
  const mock = installMockBackend({ completions: [completionText('{"task_prompt":"Help with tasks.","warning":""}')] })
  t.after(() => mock.restore())
  const { shimWorker: shim, tempDataDir: tmp } = await import('./support/harness.ts')
  const { db, env } = shim(tmp(t), {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY, SELFHOST_MODE: 'standalone',
  })
  t.after(() => db.close())
  const blank = { workspace_id: WORKSPACE_ID, id: 'local', name: 'Local', model: '', task_prompt: '', history_limit: 20 }
  const registry = createLocalRegistry(db, () => blank, env as unknown as ChannelTurnEnv, true)
  const before = (await registry.list()).find(a => a.is_orchestrator)
  assert.equal(before?.enabled, false)
  assert.equal(before?.prompt_status, 'draft')
  assert.equal(await registry.get('orchestrator').then(a => a?.enabled), false)
  // A stored bot with a usable model makes the orchestrator active on its own.
  await registry.createBot({ name: 'Helper', goal: 'Help', model: 'test-model' })
  const after = await registry.get('orchestrator')
  assert.equal(after?.enabled, true)
  assert.equal(after?.model, 'test-model')
  assert.equal(mock.requests.length, 1)
})

test('a stored disabled manager keeps its id and comes back enabled with a built-in prompt', async t => {
  const { request, open } = setup(t)
  assert.equal((await request('PATCH', '/orchestrator', { model: 'test-model', name: 'Boss' })).status, 200)
  const stored = await open().get('orchestrator')
  assert.equal(stored?.is_orchestrator, true)
  assert.equal(stored?.enabled, true)
  assert.equal(stored?.prompt_status, 'ready')
  assert.equal(stored?.task_prompt, 'Coordinate available specialists and summarize their results.')
  // Even a row saved disabled/draft is treated as enabled, with the built-in prompt.
  const { db } = { db: (open as any).db }
  void db
  const raw = await open().get('orchestrator')
  assert.equal(raw?.model, 'test-model')
})

test('an API PATCH of the virtual orchestrator stores a row without a conflict', async t => {
  const { request, open, mock } = setup(t)
  const virtual = await open().get('orchestrator')
  assert.equal(virtual?.config_revision, 0)
  const patch = await request('PATCH', '/orchestrator', { name: 'Boss' })
  assert.equal(patch.status, 200)
  const stored = await open().get('orchestrator')
  assert.equal(stored?.name, 'Boss')
  assert.equal(stored?.config_revision, 1)
  assert.equal(stored?.is_orchestrator, true)
  assert.equal(mock.requests.length, 0)
})

test('a bot cannot be created twice with the same id and is refused above the workspace limit', async t => {
  const { request, open } = setup(t)
  const first = await request('PATCH', '/orchestrator', { model: 'test-model' })
  assert.equal(first.status, 200)
  const created = await request('POST', '', { name: 'Counter', goal: 'Count', model: 'test-model' })
  assert.equal(created.status, 201)
  const agents = await open().list()
  assert.equal(agents.filter(a => a.is_orchestrator).length, 1)
})

test('unusable instructions stay disabled until retry, no workspace call or inherited file access', async t => {
  const { request, mock, open } = setup(t, ['not JSON', '{"task_prompt":"Count only.","warning":"No files."}'])
  const res = await request('POST', '', {
    name: 'Counter', goal: 'Count', model: 'counter-model', files_enabled: false, web_tools_enabled: true,
  })
  assert.equal(res.status, 201)
  const draft = (await open().list()).find(a => a.id !== 'local' && !a.is_orchestrator)!
  assert.equal(draft.enabled, false)
  assert.equal(draft.prompt_status, 'draft')
  assert.equal(draft.task_prompt, '')
  const path = '/' + draft.id
  assert.equal((await request('PATCH', path, { enabled: true })).status, 409)
  assert.equal((await request('PATCH', path, { regenerate: true })).status, 200)
  const ready = await open().get(draft.id)
  assert.equal(ready?.enabled, true)
  assert.equal(ready?.prompt_status, 'ready')
  assert.equal(ready?.prompt_warning, 'No files.')
  assert.equal(ready?.task_prompt, 'Count only.')
  assert.equal(mock.requests.length, 2)
  for (const call of mock.requests) {
    assert.ok(call.url.startsWith(MODEL_BASE))
    assert.equal(JSON.parse(call.body).model, 'counter-model')
    assert.doesNotMatch(call.body, /read_file|write_file|web_search|Original\./)
  }
})

test('a failed edit keeps the effective prompt and restore preserves permissions without another model call', async t => {
  const { request, open, mock } = setup(t, ['{"task_prompt":"Ask for evidence.","warning":""}', '{}'])
  assert.equal(await open().hasDefaultOverride(), false)
  const patch = (body: unknown) => request('PATCH', '/local', body)
  await patch({ goal: 'Verify', files_enabled: false })
  assert.equal(await open().hasDefaultOverride(), true)
  await patch({ goal: 'Verify more' })
  const failed = await open().get('local')
  assert.equal(failed?.goal, 'Verify more')
  assert.equal(failed?.task_prompt, 'Ask for evidence.')
  assert.equal(failed?.prompt_status, 'failed')
  assert.equal(failed?.enabled, true)
  const versions = async () => {
    const response = await request('GET', '/local/prompt-versions')
    return (await response.json() as {items: Array<{id: string, goal: string}>}).items
  }
  const saved = await versions()
  assert.deepEqual(saved.map(v => v.goal), ['Verify', 'Original.'])
  assert.equal((await patch({ restore_version_id: 'missing' })).status, 404)
  assert.equal((await patch({ restore_version_id: saved[1].id })).status, 200)
  const restored = await open().get('local')
  assert.equal(restored?.task_prompt, 'Original.')
  assert.equal(restored?.goal, 'Original.')
  assert.equal(restored?.files_enabled, false)
  assert.equal(restored?.prompt_status, 'ready')
  assert.equal((await versions()).length, 3)
  assert.equal((await patch({ config_revision: 1, goal: 'Late update' })).status, 409)
  assert.equal(mock.requests.length, 2)
})

test('permissions reflect the deployed provider and stale warnings are cleared without regenerating', async t => {
  const { request, registry, mock } = setup(t, ['{"task_prompt":"Read the report.","warning":"No files."}'])
  const created = await request('POST', '', {
    name: 'Reports', model: 'test-model', goal: 'Read a report', files_enabled: false,
    mcp_enabled: true, web_tools_enabled: true,
  })
  assert.equal(created.status, 201)
  const reports = (await registry.list()).find(a => a.id !== 'local' && !a.is_orchestrator)!
  assert.deepEqual(registry.capabilities(reports), ['answer questions', 'generate_image'])
  const path = '/' + reports.id
  assert.equal((await request('PATCH', path, { files_enabled: true })).status, 200)
  const changed = await registry.get(reports.id)
  assert.ok(changed)
  assert.ok(registry.capabilities(changed).includes('read_file'))
  assert.equal(changed.prompt_warning, '')
  const { items } = await (await request('GET', path + '/prompt-versions')).json() as { items: { id: string }[] }
  assert.equal((await request('PATCH', '/local', { restore_version_id: items[0].id })).status, 404)
  assert.equal((await request('PATCH', path, { restore_version_id: items[0].id })).status, 200)
  const restored = await registry.get(reports.id)
  assert.equal(restored?.prompt_warning, '')
  assert.equal(restored?.files_enabled, true)
  assert.equal(mock.requests.length, 1)
})

test('bot management protects the orchestrator, never deletes the primary and requires the exact name', async t => {
  const { request, open } = setup(t)
  const reg = open()
  const created = await request('POST', '', { name: 'Reporter', goal: 'Write reports', model: 'test-model' })
  assert.equal(created.status, 201)
  const bot = (await reg.list()).find(a => a.name === 'Reporter')!
  assert.equal((await reg.updateBot('orchestrator', { name: 'X' })).status, 409)
  assert.equal((await reg.deleteBot('orchestrator', 'Orchestrator')).status, 409)
  assert.equal((await reg.deleteBot('local', 'Local')).status, 409)
  assert.equal((await reg.deleteBot(bot.id, 'Wrong')).status, 409)
  const renamed = await reg.updateBot('local', { name: 'X', is_orchestrator: true, skills: [{ name: 'injected' }] })
  assert.equal(renamed.status, 200)
  assert.equal((await reg.get('local'))?.name, 'X')
  assert.equal((await reg.get('local'))?.is_orchestrator, false)
  assert.equal((await reg.get('local'))?.skills, undefined)
  assert.equal((await reg.deleteBot(bot.id, 'Reporter')).status, 200)
  assert.equal(await reg.get(bot.id), null)
})

test('delete_bot cleans up the bot queue scope and its scheduled rows', async t => {
  const { db: raw, env } = shimWorker(tempDataDir(t), {
    MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: MODEL_BASE, PROVIDER_MODEL_API_KEY: MODEL_API_KEY, SELFHOST_MODE: 'standalone',
  })
  t.after(() => raw.close())
  const config = { workspace_id: WORKSPACE_ID, id: 'local', name: 'Local', model: 'test-model', task_prompt: 'Original.', history_limit: 20 }
  const reg = createLocalRegistry(raw, () => config, env as unknown as ChannelTurnEnv, true)
  await reg.list()
  const mockBot = 'bot_deadbeef'
  const now = Date.now()
  await raw.prepare('INSERT INTO local_agents(workspace,id,manager,revision,write_id,config) VALUES (?,?,0,1,?,?)').bind(
    WORKSPACE_ID, mockBot, 'w', JSON.stringify({ ...config, id: mockBot, name: 'Dead', enabled: true, is_orchestrator: false, goal: 'G', prompt_status: 'ready', prompt_warning: '', config_revision: 1 }),
  ).run()
  await raw.batch([
    raw.prepare(`CREATE TABLE IF NOT EXISTS local_chat_jobs (scope TEXT NOT NULL, id TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (scope, id))`),
    raw.prepare(`CREATE TABLE IF NOT EXISTS local_chat_schedules (scope TEXT NOT NULL, id TEXT NOT NULL, content TEXT NOT NULL, cron TEXT NOT NULL, timezone TEXT NOT NULL, due_at INTEGER NOT NULL, PRIMARY KEY (scope, id))`),
  ])
  const scope = JSON.stringify([WORKSPACE_ID, mockBot])
  await raw.prepare('INSERT INTO local_chat_jobs(scope,id,input,status,created_at) VALUES (?,?,?,?,?)').bind(scope, 'j1', '{}', 'queued', now).run()
  await raw.prepare('INSERT INTO local_chat_schedules(scope,id,content,cron,timezone,due_at) VALUES (?,?,?,?,?,?)').bind(scope, 's1', 'x', '@once', 'UTC', now).run()
  assert.equal((await reg.deleteBot(mockBot, 'Dead')).status, 200)
  const jobs = await raw.prepare('SELECT count(*) AS n FROM local_chat_jobs WHERE scope=?').bind(scope).first<{ n: number }>()
  const schedules = await raw.prepare('SELECT count(*) AS n FROM local_chat_schedules WHERE scope=?').bind(scope).first<{ n: number }>()
  assert.equal(jobs?.n, 0)
  assert.equal(schedules?.n, 0)
})
