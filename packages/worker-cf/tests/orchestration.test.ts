import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionText, completionToolCall, completionToolCalls, installMockBackend, journalBackedObject, runWake,
} from './support/worker-harness.ts'

const specialists = Array.from({ length: 4 }, (_, i) => ({
  id: '11111111-2222-4333-8444-55555555555' + i, name: 'Room ' + i, description: 'Inspect room ' + i,
  capabilities: i === 0 ? ['web_search', 'web_fetch'] : ['devices:read'],
}))
const offered = (body: string) => JSON.parse(body).tools.map((tool: any) => tool.function.name)

test('manager has only delegate_task, polls four specialists concurrently and replays their journaled results', async () => {
  const object = journalBackedObject()
  const calls = completionToolCalls(specialists.map(({ id }, i) => ({
    id: 'task_' + i, name: 'delegate_task', args: { agent_id: id, task: 'Inspect' },
  })))
  const pending = new Map<string, unknown>()
  let active = 0
  let peak = 0
  const mock = installMockBackend({
    orchestration: { orchestrator: true, specialists },
    webToolsEnabled: true, skills: [{ name: 'data_reader', content: 'read' }],
    completions: [calls, completionText('Done'), calls, completionText('Done')],
    env: { WORKSPACE_AGENT: object.namespace },
    async delegate(body) {
      const id = String(body.agent_id)
      const first = !pending.has(id)
      if (first) pending.set(id, body.request_id)
      assert.ok(body.request_id)
      assert.equal(body.request_id, pending.get(id))
      peak = Math.max(++active, peak)
      await new Promise(resolve => setTimeout(resolve, 10))
      active--
      return { run_id: id, agent_name: 'Inspector', status: first ? 'running' : 'succeeded',
        output: first ? '' : 'Observed ' + id, deadline: new Date(Date.now() + 120_000).toISOString() }
    },
  })
  try {
    await runWake(mock.env)
    assert.equal(mock.requests.find(r => r.url.endsWith('/claim'))?.orchestrationVersion, '1')
    assert.deepEqual(offered(mock.completions[0]), ['delegate_task', 'set_expression'])
    const prompt = JSON.parse(mock.completions[0]).messages[0].content
    assert.match(prompt, /Room 0[^}]*web_search/)
    assert.match(prompt, /Room 1[^}]*devices:read/)
    assert.doesNotMatch(prompt, /Room 1[^}]*web_search/)
    assert.doesNotMatch(mock.completions[0], /enable .*web search/i)
    assert.ok(!mock.requests.some(r => r.url.endsWith('/mcp-token')))
    assert.equal(peak, 4)
    assert.equal(new Set(pending.values()).size, 4)
    for (const { id } of specialists) assert.ok(mock.completions[1].includes('Observed ' + id))
    await runWake(mock.env)
    assert.equal(mock.requests.filter(r => r.url.endsWith('/tools/delegate_task')).length, 8)
    assert.equal(mock.patches.at(-1)?.body.status, 'succeeded')
  } finally { mock.restore() }
})

for (const status of ['waiting_approval', 'running']) {
  test('manager stops polling on ' + (status === 'running' ? 'deadline' : status), async () => {
    const mock = installMockBackend({
      orchestration: { orchestrator: true, specialists },
      completions: [
        completionToolCall('task', 'delegate_task', { agent_id: specialists[0].id, task: 'Inspect' }),
        completionText('Still pending.'),
      ],
      async delegate() {
        return { run_id: specialists[0].id, status, deadline: '2020-01-01T00:00:00Z' }
      },
    })
    try {
      await runWake(mock.env)
      assert.equal(mock.requests.filter(r => r.url.endsWith('/tools/delegate_task')).length, 1)
      assert.ok(mock.completions[1].includes(status === 'running' ? 'timeout' : status))
    } finally { mock.restore() }
  })
}

test('an unknown specialist cannot create a run', async () => {
  const mock = installMockBackend({
    orchestration: { orchestrator: true, specialists: [] },
    completions: [completionToolCall('bad', 'delegate_task', { agent_id: specialists[0].id, task: 'Inspect' }), completionText('Unavailable')],
  })
  try {
    await runWake(mock.env)
    assert.ok(!mock.requests.some(r => r.url.endsWith('/tools/delegate_task')))
  } finally { mock.restore() }
})

test('a background specialist can park for approval but cannot spawn or delegate', async () => {
  const mock = installMockBackend({
    orchestration: { orchestrated: true }, lane: 'background',
    mcpWriteTool: 'run_agent', mcpDestructiveTool: 'delete_device',
    completions: [completionToolCall('del', 'delete_device', { name: 'garage' })],
  })
  try {
    await runWake(mock.env)
    const names = offered(mock.completions[0])
    assert.match(mock.completions[0], /request help in your result/i)
    for (const name of ['spawn_subagent', 'delegate_task', 'run_agent']) assert.ok(!names.includes(name))
    assert.ok(mock.events.some(event => event.type === 'approval.requested'))
    assert.deepEqual(mock.toolCalls, [])
    assert.equal(mock.patches.length, 0)
  } finally { mock.restore() }
})
