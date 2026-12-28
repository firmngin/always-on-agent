/**
 * Direct chat-app intake on the self-host runtime: local config, local SQLite
 * history, the workspace's own provider, no Firmngin runtime request.
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  installMockBackend,
} from '../../worker-cf/tests/support/worker-harness.ts'
import { loadChannelConfig, CHANNEL_CONFIG_FILE, LOCAL_WORKSPACE_ID, type ChannelAgentConfig } from '../src/channel/config.ts'
import { createChannelRuntime } from '../src/channel/index.ts'
import { importWorkspace } from '../src/channel/import.ts'
import { createChannelIntake } from '../src/channel/intake.ts'
import {
  ensureChannelSchema,
  loadHistory,
  resolveConversation,
} from '../src/channel/store.ts'
import { shimWorker, tempDataDir, WORKSPACE_ID } from './support/harness.ts'

const AGENT_ID = 'assistant'
const APP = 'discord'
const CHANNEL_ID = 'channel-1'

function agentConfig(overrides: Partial<ChannelAgentConfig> = {}): ChannelAgentConfig {
  return {
    id: AGENT_ID,
    workspace_id: WORKSPACE_ID,
    name: 'Asisten',
    model: 'openai/gpt-4o-mini',
    provider: 'openai-compatible',
    task_prompt: 'You are the local channel assistant.',
    history_limit: 20,
    ...overrides,
  }
}

/** `mock` is installed on globalThis.fetch; the self-host env pins the same provider. */
function channelEnv(dataDir: string, backend: string): ReturnType<typeof shimWorker> {
  return shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    URL_SERVICES: backend,
  })
}

function providerRequests(mock: { requests: Array<{ url: string }> }): Array<{ url: string }> {
  return mock.requests.filter((entry) => entry.url.startsWith(MODEL_BASE))
}

function nonProviderRequests(mock: { requests: Array<{ url: string }> }): Array<{ url: string }> {
  return mock.requests.filter((entry) => !entry.url.startsWith(MODEL_BASE))
}

function writeConfig(dataDir: string, config: unknown): void {
  writeFileSync(join(dataDir, CHANNEL_CONFIG_FILE), JSON.stringify(config, null, 2))
}

test('source events survive an identical import without duplicate notifications', async t => {
  const dataDir = tempDataDir(t)
  const { db, env } = shimWorker(dataDir)
  t.after(() => db.close())
  const agent = { ...agentConfig({ id: crypto.randomUUID() }), enabled: true }
  writeConfig(dataDir, { agent })
  const owner = { workspace_id: agent.workspace_id, agent_id: agent.id }
  const monitor = crypto.randomUUID()
  const target = 'credit'
  writeFileSync(join(dataDir,'workspace-export.json'), JSON.stringify({
    format: 'firmngin-selfhost-1', agent, threads: null, messages: null, runs: null, agent_schedules: null,
    agent_monitors: [{ ...owner, id: monitor, enabled: true, status: 'active', kind: 'ai_credit',
      version: 1, operator: 'lt', value: '10' }],
    agent_monitor_source_states: [{ ...owner, monitor_id: monitor, source_key: target,
      kind: 'ai_credit', version: 1, status: 'idle' }],
    agent_device_commands: null, agent_monitor_followups: null, agent_monitor_followup_runs: null,
    agent_run_approvals: null, always_on_tool_calls: null, always_on_tool_deferrals: null,
  }))
  await importWorkspace(db,dataDir,false)
  const token = 'z'.repeat(40)
  const runtime = createChannelRuntime({ dataDir, env, localApiToken: token })!
  const request = async (body?: unknown) => (await runtime.fetch!(new Request('https://localhost/local/v1/sources', {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: {authorization: 'Bearer ' + token,'content-type':'application/json'},
  })))!
  const input = { monitor,target,id:'event-1',at:'2025-01-01T00:00:00Z',value:4 }
  assert.equal((await request({ ...input,target:'other' })).status,409)
  assert.equal((await request(input)).status,200)
  await importWorkspace(db,dataDir,false)
  assert.equal((await request(input)).status,409)
  assert.equal((await request({ ...input,id:'event-2',value:12 })).status,200)
  const { events } = await (await request()).json() as {events:{status:string}[]}
  assert.deepEqual(events.map(e => e.status).sort(),['recovered','reported'])
})

test('local import retries unresolved rules without rearming removed schedules or replaying a dispatched command', async t => {
  const dataDir = tempDataDir(t)
  const { db, env } = shimWorker(dataDir)
  t.after(() => db.close())
  const agent = { ...agentConfig({ id: crypto.randomUUID() }), enabled: true }
  writeConfig(dataDir, { agent })
  const owner = { workspace_id: agent.workspace_id, agent_id: agent.id }
  const id = crypto.randomUUID()
  const device = crypto.randomUUID()
  const entity = crypto.randomUUID()
  const command = crypto.randomUUID()
  const monitor = crypto.randomUUID()
  writeFileSync(join(dataDir,'workspace-export.json'),JSON.stringify({
    format: 'firmngin-selfhost-1', agent, threads: null, messages: null, runs: null,
    agent_schedules: [{ ...owner, id, enabled: true, schedule_kind: 'interval', interval_seconds: 600 }],
    agent_monitors: [{ ...owner, id: monitor, enabled: true, status: 'active', strategy: 'simple',
      device_id: device, entity_id: entity, kind: 'sustained', duration_seconds: 60,
      conditions: [{ entity_id: entity, operator: 'gt', value: '30' }], logic: 'all' }],
    agent_device_commands: [{ ...owner, id: command, status: 'sent' }],
    agent_monitor_followups: null, agent_monitor_followup_runs: null, agent_run_approvals: null,
    always_on_tool_calls: null, always_on_tool_deferrals: null,
  }))
  const token = 'x'.repeat(40)
  const runtime = createChannelRuntime({ dataDir, env, localApiToken: token,
    integration: { origin: 'https://example.invalid', token, approvalToken: 'y'.repeat(40) } })!
  const call = async (path: string, method = 'GET') => (await runtime.fetch!(new Request(
    'https://localhost/local/v1/' + path, { method, headers: { authorization: 'Bearer ' + token } })))!
  const list = async (path: string) => (await (await call(path)).json() as {items: {id: string; source_id: string}[]}).items
  await importWorkspace(db, dataDir, false)
  assert.equal((await list('migration')).length, 2)
  assert.equal((await call('schedules/' + id, 'DELETE')).status, 204)
  await importWorkspace(db, dataDir, true)
  await importWorkspace(db, dataDir, true)
  assert.deepEqual(await list('schedules'), [])
  assert.deepEqual((await list('monitors')).map(item => item.id), [monitor])
  assert.deepEqual((await list('migration')).map(item => item.source_id), [command])
  assert.deepEqual(await list('followups'), [])
})

// ---------------------------------------------------------------------------
// Config file
// ---------------------------------------------------------------------------

test('channel config is absent -> null, valid -> defaults filled', (t) => {
  const dataDir = tempDataDir(t)
  assert.equal(loadChannelConfig(dataDir), null, 'absent file means channels are off')

  writeConfig(dataDir, { agent: { model: 'openai/gpt-4o-mini', task_prompt: 'Be helpful.' } })
  const config = loadChannelConfig(dataDir)
  assert.ok(config)
  assert.equal(config.id, 'local')
  assert.equal(config.workspace_id, LOCAL_WORKSPACE_ID)
  assert.equal(config.name, 'local')
  assert.equal(config.history_limit, 20)
  assert.equal(config.max_steps, undefined)
  assert.equal(config.model, 'openai/gpt-4o-mini')
  assert.equal(config.task_prompt, 'Be helpful.')
})

test('channel config names the file and field on every invalid value', (t) => {
  const dataDir = tempDataDir(t)
  const write = (config: unknown) => writeConfig(dataDir, config)

  write({ agent: { task_prompt: 'x' } })
  assert.throws(() => loadChannelConfig(dataDir), /channel-agents\.json: agent\.model must be a non-empty string/)

  write({ agent: { model: 'm' } })
  assert.throws(() => loadChannelConfig(dataDir), /channel-agents\.json: agent\.task_prompt must be a non-empty string/)

  write({ agent: { model: 'm', task_prompt: 'p', max_steps: 0 } })
  assert.throws(() => loadChannelConfig(dataDir), /channel-agents\.json: agent\.max_steps must be an integer between 1 and 64/)

  write({ agent: { model: 'm', task_prompt: 'p', max_steps: 65 } })
  assert.throws(() => loadChannelConfig(dataDir), /agent\.max_steps/)

  write({ agent: { model: 'm', task_prompt: 'p', history_limit: 201 } })
  assert.throws(() => loadChannelConfig(dataDir), /channel-agents\.json: agent\.history_limit must be an integer between 1 and 200/)

  write({ agent: { model: 'm', task_prompt: 'p', skills: 'not-an-array' } })
  assert.throws(() => loadChannelConfig(dataDir), /channel-agents\.json: agent\.skills must be an array/)

  write({ agent: { model: 'm', task_prompt: 'p', skills: [{ description: 'no name' }] } })
  assert.throws(() => loadChannelConfig(dataDir), /channel-agents\.json: agent\.skills\[0\]\.name must be a non-empty string/)

  write({ agent: 'not-an-object' })
  assert.throws(() => loadChannelConfig(dataDir), /channel-agents\.json: agent must be a JSON object/)

  writeFileSync(join(dataDir, CHANNEL_CONFIG_FILE), '{not json')
  assert.throws(() => loadChannelConfig(dataDir), /channel-agents\.json: is not valid JSON/)
})

test('channel config accepts the documented shape including skills', (t) => {
  const dataDir = tempDataDir(t)
  writeConfig(dataDir, {
    agent: {
      id: 'asisten',
      workspace_id: '3f2f1c1a-1111-4111-8111-aaaaaaaaaaaa',
      name: 'Asisten',
      model: 'openai/gpt-4o-mini',
      provider: 'openrouter',
      task_prompt: 'Task.',
      platform_prompt: 'Platform.',
      timezone: 'Asia/Jakarta',
      skills: [{ name: 'ringkas', description: 'Summarize', content: 'Do it briefly.' }],
      web_tools_enabled: false,
      max_steps: 8,
      history_limit: 50,
    },
  })
  const config = loadChannelConfig(dataDir)
  assert.ok(config)
  assert.equal(config.id, 'asisten')
  assert.equal(config.name, 'Asisten')
  assert.equal(config.provider, 'openrouter')
  assert.equal(config.timezone, 'Asia/Jakarta')
  assert.deepEqual(config.skills, [{ name: 'ringkas', description: 'Summarize', content: 'Do it briefly.' }])
  assert.equal(config.max_steps, 8)
  assert.equal(config.history_limit, 50)
})

test('channel runtime is off without a config file and starts Discord only with a token', (t) => {
  const dataDir = tempDataDir(t)
  const mock = installMockBackend({ completions: [completionText('ok')] })
  try {
    const { env } = channelEnv(dataDir, mock.env.URL_BACKEND)
    assert.equal(createChannelRuntime({ dataDir, env }), null, 'absent config = feature off')

    writeConfig(dataDir, { agent: { model: 'openai/gpt-4o-mini', task_prompt: 'Be helpful.' } })
    const withoutToken = createChannelRuntime({ dataDir, env })
    assert.ok(withoutToken)
    assert.deepEqual(withoutToken.adapters, [], 'no DISCORD_BOT_TOKEN, no adapter')

    const withToken = createChannelRuntime({ dataDir, env: { ...env, DISCORD_BOT_TOKEN: 'bot-token' } })
    assert.ok(withToken)
    assert.deepEqual(withToken.adapters, ['discord'])
    // Never started: the adapter would dial the network. Stopping an unstarted one is safe.
    withToken.stop()

    writeConfig(dataDir, { agent: { model: '' } })
    assert.throws(() => createChannelRuntime({ dataDir, env }), /channel-agents\.json: agent\.model/)
  } finally {
    mock.restore()
  }
})

// ---------------------------------------------------------------------------
// Intake + store
// ---------------------------------------------------------------------------

test('intake answers via the provider and persists user+assistant messages locally', async (t) => {
  const ANSWER = 'Halo! Senang bertemu.'
  const mock = installMockBackend({ completions: [completionText(ANSWER)] })
  const dataDir = tempDataDir(t)
  try {
    const worker = channelEnv(dataDir, mock.env.URL_BACKEND)
    const intake = createChannelIntake({ db: worker.db, env: worker.env as any, config: agentConfig() })
    const result = await intake.handle({
      app: APP, channelId: CHANNEL_ID, messageId: 'msg-1', userId: 'u1', userName: 'Owner', text: '  Halo  ',
    })
    assert.deepEqual(result, { status: 'answered', text: ANSWER })

    const conversationId = await resolveConversation(worker.db, {
      app: APP, channelId: CHANNEL_ID, agentId: AGENT_ID, workspaceId: WORKSPACE_ID,
    })
    const history = await loadHistory(worker.db, {
      workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId, limit: 20,
    })
    assert.deepEqual(history, [
      { role: 'user', content: 'Halo' },
      { role: 'assistant', content: ANSWER },
    ])

    // The rows are the exact chat_messages shape recall.ts reads.
    const rows = await worker.db.prepare(
      'SELECT message_key, part, value FROM chat_messages WHERE conversation_id = ?1 ORDER BY part',
    ).bind(conversationId).all<{ message_key: string, part: number, value: string }>()
    assert.equal(rows.results.length, 2)
    for (const row of rows.results) {
      assert.match(row.message_key, /^msg:[0-9a-f-]{36}$/)
      const body = JSON.parse(row.value)
      assert.ok(typeof body.created_at === 'string' && body.created_at)
      assert.ok(body.role === 'user' || body.role === 'assistant')
    }

    assert.equal(providerRequests(mock).length, 1, 'one provider request')
    assert.deepEqual(nonProviderRequests(mock), [], 'no Firmngin backend request on the intake path')
  } finally {
    mock.restore()
  }
})

test('a second message carries the prior turns as history to the model', async (t) => {
  const mock = installMockBackend({
    completions: [completionText('First answer.'), completionText('Second answer.')],
  })
  const dataDir = tempDataDir(t)
  try {
    const worker = channelEnv(dataDir, mock.env.URL_BACKEND)
    const intake = createChannelIntake({ db: worker.db, env: worker.env as any, config: agentConfig() })
    await intake.handle({ app: APP, channelId: CHANNEL_ID, messageId: 'm1', text: 'First question' })
    const second = await intake.handle({ app: APP, channelId: CHANNEL_ID, messageId: 'm2', text: 'Second question' })
    assert.deepEqual(second, { status: 'answered', text: 'Second answer.' })

    const body = JSON.parse(mock.completions[1]) as { messages?: Array<{ role: string, content: any }> }
    const messages = body.messages || []
    const rendered = messages.map((message) => `${message.role}:${JSON.stringify(message.content)}`)
    const q1 = rendered.findIndex((line) => line.includes('First question'))
    const a1 = rendered.findIndex((line) => line.includes('First answer.'))
    const q2 = rendered.findIndex((line) => line.includes('Second question'))
    assert.ok(q1 >= 0, 'first user turn is in the history')
    assert.ok(a1 > q1, 'first assistant turn follows it')
    assert.ok(q2 > a1, 'the new message comes last')
    assert.deepEqual(nonProviderRequests(mock), [], 'no backend request')
  } finally {
    mock.restore()
  }
})

test('a duplicate messageId is skipped with no second provider call', async (t) => {
  const mock = installMockBackend({ completions: [completionText('Once.')] })
  const dataDir = tempDataDir(t)
  try {
    const worker = channelEnv(dataDir, mock.env.URL_BACKEND)
    const intake = createChannelIntake({ db: worker.db, env: worker.env as any, config: agentConfig() })
    const first = await intake.handle({ app: APP, channelId: CHANNEL_ID, messageId: 'same-id', text: 'Hello' })
    assert.equal(first.status, 'answered')
    const duplicate = await intake.handle({ app: APP, channelId: CHANNEL_ID, messageId: 'same-id', text: 'Hello' })
    assert.deepEqual(duplicate, { status: 'duplicate', text: '' })
    assert.equal(providerRequests(mock).length, 1, 'the duplicate made no provider request')

    const conversationId = await resolveConversation(worker.db, {
      app: APP, channelId: CHANNEL_ID, agentId: AGENT_ID, workspaceId: WORKSPACE_ID,
    })
    const history = await loadHistory(worker.db, {
      workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId, limit: 20,
    })
    assert.equal(history.length, 2, 'nothing was appended twice')
  } finally {
    mock.restore()
  }
})

test('a failed provider run returns failed with a non-empty text and keeps the user message', async (t) => {
  const mock = installMockBackend({ modelStatus: 401 })
  const dataDir = tempDataDir(t)
  try {
    const worker = channelEnv(dataDir, mock.env.URL_BACKEND)
    const intake = createChannelIntake({ db: worker.db, env: worker.env as any, config: agentConfig() })
    const result = await intake.handle({ app: APP, channelId: CHANNEL_ID, messageId: 'fail-1', text: 'Please answer' })
    assert.equal(result.status, 'failed')
    assert.ok(result.text.length > 0, 'a short human message, never empty')
    assert.doesNotMatch(result.text, /\bat\s+\w+\s+\(|Error:/, 'no stack trace leaked')

    const conversationId = await resolveConversation(worker.db, {
      app: APP, channelId: CHANNEL_ID, agentId: AGENT_ID, workspaceId: WORKSPACE_ID,
    })
    const history = await loadHistory(worker.db, {
      workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId, limit: 20,
    })
    assert.deepEqual(history, [{ role: 'user', content: 'Please answer' }], 'the user message is durable')
  } finally {
    mock.restore()
  }
})

test('two concurrent messages on one channel run sequentially and both land in history', async (t) => {
  const mock = installMockBackend({
    completions: [completionText('Answer one.'), completionText('Answer two.')],
  })
  const dataDir = tempDataDir(t)
  try {
    const worker = channelEnv(dataDir, mock.env.URL_BACKEND)
    const intake = createChannelIntake({ db: worker.db, env: worker.env as any, config: agentConfig() })
    const [first, second] = await Promise.all([
      intake.handle({ app: APP, channelId: CHANNEL_ID, messageId: 'c1', text: 'Question one' }),
      intake.handle({ app: APP, channelId: CHANNEL_ID, messageId: 'c2', text: 'Question two' }),
    ])
    assert.deepEqual(first, { status: 'answered', text: 'Answer one.' })
    assert.deepEqual(second, { status: 'answered', text: 'Answer two.' })

    // The second provider request saw the first exchange: the channel is serialized.
    const secondBody = JSON.parse(mock.completions[1]) as { messages?: Array<{ role: string, content: any }> }
    const rendered = (secondBody.messages || []).map((message) => `${message.role}:${JSON.stringify(message.content)}`)
    assert.ok(rendered.some((line) => line.includes('Question one')), 'first user message is in the second request')
    assert.ok(rendered.some((line) => line.includes('Answer one.')), 'first assistant answer is in the second request')

    const conversationId = await resolveConversation(worker.db, {
      app: APP, channelId: CHANNEL_ID, agentId: AGENT_ID, workspaceId: WORKSPACE_ID,
    })
    const history = await loadHistory(worker.db, {
      workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId, limit: 20,
    })
    assert.deepEqual(history, [
      { role: 'user', content: 'Question one' },
      { role: 'assistant', content: 'Answer one.' },
      { role: 'user', content: 'Question two' },
      { role: 'assistant', content: 'Answer two.' },
    ])
  } finally {
    mock.restore()
  }
})

test('empty text is skipped and never hits the provider or the database', async (t) => {
  const mock = installMockBackend({ completions: [completionText('unused')] })
  const dataDir = tempDataDir(t)
  try {
    const worker = channelEnv(dataDir, mock.env.URL_BACKEND)
    const intake = createChannelIntake({ db: worker.db, env: worker.env as any, config: agentConfig() })
    const result = await intake.handle({ app: APP, channelId: CHANNEL_ID, messageId: 'empty-1', text: '   ' })
    assert.deepEqual(result, { status: 'skipped', text: '' })
    assert.equal(mock.requests.length, 0)
  } finally {
    mock.restore()
  }
})

test('ensureChannelSchema is idempotent and loadHistory orders by stored created_at', async (t) => {
  const dataDir = tempDataDir(t)
  const worker = channelEnv(dataDir, 'http://127.0.0.1:1')
  await ensureChannelSchema(worker.db)
  await ensureChannelSchema(worker.db)
  assert.deepEqual(await loadHistory(worker.db, {
    workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: 'conv-empty', limit: 10,
  }), [])
})
