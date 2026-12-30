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

test('one local manager per workspace, immutable role and default identity', async t => {
  const { request, open, mock } = setup(t)
  const input = { name: 'Manager', is_orchestrator: true, model: 'test-model', files_enabled: true }
  const results = await Promise.all([request('POST', '', input), request('POST', '', input)])
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409])
  const agents = await open().list()
  assert.equal(agents.length, 2)
  assert.equal(agents[0].id, 'local')
  assert.equal(agents[1].is_orchestrator, true)
  assert.equal(agents[1].files_enabled, false)
  assert.equal((await request('PATCH', '/local', { is_orchestrator: true })).status, 400)
  assert.equal((await request('DELETE', '/local')).status, 409)
  assert.equal((await request('DELETE', '/' + agents[1].id)).status, 200)
  assert.equal((await open().list()).length, 1)
  assert.equal(mock.requests.length, 0)
})

test('unusable instructions stay disabled until retry, no workspace call or inherited file access', async t => {
  const { request, mock, open } = setup(t, ['not JSON', '{"task_prompt":"Count only.","warning":"No files."}'])
  const res = await request('POST', '', {
    name: 'Counter', goal: 'Count', model: 'counter-model', files_enabled: false, web_tools_enabled: true,
  })
  assert.equal(res.status, 201)
  const draft = (await open().list())[1]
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
  const reports = (await registry.list())[1]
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
