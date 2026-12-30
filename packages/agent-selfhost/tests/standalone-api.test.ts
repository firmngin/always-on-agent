import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createChannelRuntime } from '../src/channel/index.ts'
import { createChannelIntake } from '../src/channel/intake.ts'
import { loadChannelConfig, saveChannelConfig } from '../src/channel/config.ts'
import { appendMessage, ensureChannelSchema, resolveConversation } from '../src/channel/store.ts'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  installMockBackend,
} from '../../worker-cf/tests/support/worker-harness.ts'
import { shimWorker, tempDataDir, WORKSPACE_ID } from './support/harness.ts'

test('standalone status, thread list and agent config update persist and protect secrets', async t => {
  const dataDir = tempDataDir(t)
  const { db, env, namespace } = shimWorker(dataDir)
  t.after(async () => { await namespace.shutdown(); db.close() })
  const agentId = randomUUID()
  writeFileSync(join(dataDir, 'channel-agents.json'), JSON.stringify({
    agent: {
      id: agentId,
      workspace_id: WORKSPACE_ID,
      name: 'Initial',
      model: 'openai/gpt-4o-mini',
      task_prompt: 'Be helpful.',
      history_limit: 20,
    },
  }))
  const token = 'a'.repeat(40)
  const approvalToken = 'b'.repeat(40)
  const runtime = createChannelRuntime({ dataDir, env, localApiToken: token, localApprovalToken: approvalToken })!
  const auth = { authorization: `Bearer ${token}` }

  // Unauthenticated request is refused.
  const denied = await runtime.fetch!(new Request('https://localhost/local/v1/status'))
  assert.equal(denied?.status, 401)

  const statusRes = await runtime.fetch!(new Request('https://localhost/local/v1/status', { headers: auth }))
  assert.equal(statusRes?.status, 200)
  const status = await statusRes!.json() as Record<string, unknown>
  assert.equal(status.mode, 'standalone')
  assert.equal(status.agent_id, agentId)
  assert.equal(status.workspace_id, WORKSPACE_ID)
  assert.equal(status.integration_enabled, false)
  assert.equal(status.business_enabled, false)
  assert.equal(status.approval_enabled, true)

  // Updating agent config persists atomically to disk and keeps id/workspace_id immutable.
  const badId = await runtime.fetch!(new Request('https://localhost/local/v1/agent', {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ id: randomUUID() }),
  }))
  assert.equal(badId?.status, 400)

  const badTz = await runtime.fetch!(new Request('https://localhost/local/v1/agent', {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ timezone: 'Not/A_Zone' }),
  }))
  assert.equal(badTz?.status, 400)

  const updateRes = await runtime.fetch!(new Request('https://localhost/local/v1/agent', {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Ops Assistant',
      task_prompt: 'Answer concisely in Indonesian.',
      timezone: 'Asia/Jakarta',
      max_steps: 12,
      history_limit: 30,
      web_tools_enabled: true,
    }),
  }))
  assert.equal(updateRes?.status, 200)
  const updated = (await updateRes!.json() as { agent: Record<string, unknown> }).agent
  assert.equal(updated.name, 'Ops Assistant')
  assert.equal(updated.timezone, 'Asia/Jakarta')
  assert.equal(updated.max_steps, 12)
  assert.equal(updated.history_limit, 30)
  assert.equal(updated.web_tools_enabled, true)
  assert.equal(updated.id, agentId)
  assert.equal(updated.workspace_id, WORKSPACE_ID)

  const onDisk = JSON.parse(readFileSync(join(dataDir, 'channel-agents.json'), 'utf8'))
  assert.equal(onDisk.agent.name, 'Ops Assistant')
  assert.equal(loadChannelConfig(dataDir)?.task_prompt, 'Answer concisely in Indonesian.')

  // Thread list surfaces local-http threads with accurate message counts.
  await ensureChannelSchema(db)
  const channelId = JSON.stringify([WORKSPACE_ID, agentId, 'ops-room'])
  const conversationId = await resolveConversation(db, {
    app: 'local-http',
    channelId,
    agentId,
    workspaceId: WORKSPACE_ID,
  })
  await appendMessage(db, { workspaceId: WORKSPACE_ID, agentId, conversationId }, { role: 'user', content: 'ping' })
  await appendMessage(db, { workspaceId: WORKSPACE_ID, agentId, conversationId }, { role: 'assistant', content: 'pong' })

  const threadsRes = await runtime.fetch!(new Request('https://localhost/local/v1/threads', { headers: auth }))
  assert.equal(threadsRes?.status, 200)
  const threads = (await threadsRes!.json() as { items: Array<Record<string, unknown>> }).items
  assert.equal(threads.length, 1)
  assert.equal(threads[0].thread, 'ops-room')
  assert.equal(threads[0].conversation_id, conversationId)
  assert.equal(threads[0].message_count, 2)

  // Standalone console page & script keep strict CSP.
  const page = await runtime.fetch!(new Request('https://localhost/chats'))
  assert.equal(page?.status, 200)
  assert.match(page?.headers.get('content-security-policy') || '', /default-src 'none'/)
  const html = await page!.text()
  assert.match(html, /data-tab="agent"/)
  for (const id of ['agent-picker', 'configure-manager', 'goal', 'versions', 'delegations']) {
    assert.ok(html.includes('id="' + id + '"'), id)
  }
  const localPage = await runtime.fetch!(new Request('https://localhost/local/chats'))
  assert.equal(await localPage?.text(), html)
  const script = await runtime.fetch!(new Request('https://localhost/local/chat.js'))
  assert.equal(script?.status, 200)
  const js = await script!.text()
  assert.match(js, /\/local\/v1\/agents/)
  assert.match(js, /X-Local-Agent-Id/)
  assert.match(js, /\/local\/v1\/delegations\?thread_id=/)
  assert.match(js, /X-Local-Approval-Token/)
  assert.match(js, /checkpoint_id: action\.checkpoint_id/)
  assert.match(js, /restore_version_id: version\.id/)
  assert.doesNotMatch(html, /name="(?:task_prompt|platform_prompt)"/)
})

test('intake reads updated config via getConfig on the next turn', async t => {
  const dataDir = tempDataDir(t)
  const mock = installMockBackend({ completions: [completionText('One'), completionText('Two')] })
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    URL_SERVICES: mock.env.URL_BACKEND,
  })
  t.after(async () => { mock.restore(); await worker.namespace.shutdown(); worker.db.close() })
  let current = saveChannelConfig(dataDir, {
    id: randomUUID(),
    workspace_id: WORKSPACE_ID,
    name: 'Agent V1',
    model: 'openai/gpt-4o-mini',
    provider: 'openai-compatible',
    task_prompt: 'ALPHA_PROMPT_MARKER',
    history_limit: 20,
  })
  const intake = createChannelIntake({
    db: worker.db,
    env: worker.env as any,
    config: current,
    getConfig: () => current,
  })
  const first = await intake.handle({ app: 'local-http', channelId: 'c1', messageId: 'm1', text: 'Hi' })
  assert.equal(first.status, 'answered')
  assert.match(mock.completions[0], /ALPHA_PROMPT_MARKER/)

  current = saveChannelConfig(dataDir, { ...current, task_prompt: 'BETA_PROMPT_MARKER' })
  const second = await intake.handle({ app: 'local-http', channelId: 'c1', messageId: 'm2', text: 'Again' })
  assert.equal(second.status, 'answered')
  assert.match(mock.completions[1], /BETA_PROMPT_MARKER/)
})
