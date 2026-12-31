/**
 * Direct channel turns on the Worker source (owner-confirmed path A).
 *
 * `runChannelTurn` runs the same pi engine as a wake, but for a local chat-app
 * message: the agent config and history are local, the provider is the
 * workspace's own BYOK connection, and nothing on the path may call the
 * Firmngin runtime or MCP.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import worker, { runChannelTurn, type ChannelTurnAgentConfig } from '../src/index.ts'
import { createAgentRuntimeTools } from '../src/pi/agent-tools.ts'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  installMockBackend,
} from './support/worker-harness.ts'

const AGENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const WORKSPACE_ID = '7492252c-72a3-4d68-befb-07da8484cc23'
const CONVERSATION_ID = '99999999-2222-4333-8444-555555555555'
const RUN_ID = '11111111-2222-4333-8444-555555555555'

const FORBIDDEN_TOOLS = [
  'manage_agent_monitors',
  'manage_agent_followups',
  'data_reader',
  'decision_assistant',
  'resume_deferred_step',
  'rename_thread',
  'finish_without_report',
]

function channelConfig(overrides: Partial<ChannelTurnAgentConfig> = {}): ChannelTurnAgentConfig {
  return {
    agentId: AGENT_ID,
    workspaceId: WORKSPACE_ID,
    name: 'Asisten',
    model: 'openai/gpt-4o-mini',
    provider: 'openai-compatible',
    taskPrompt: 'You are the local channel assistant.',
    platformPrompt: 'Platform rules for the local channel.',
    timezone: 'Asia/Jakarta',
    ...overrides,
  }
}

/** `completions` is one per model request; a number answers that request with a status. */
function channelEnv(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    WORKER_TOKEN: 'fng_aow_channel_test_token',
    MODEL_API_KEY,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    MODEL_MAX_TOKENS: '512',
    MAX_STEPS: '8',
    SUBREQUEST_BUDGET: '200',
    ...overrides,
  }
}

function offeredToolNames(requestBody: string): string[] {
  const body = JSON.parse(requestBody) as { tools?: Array<Record<string, any>> }
  return (body.tools || []).map((tool) => String(tool?.function?.name ?? tool?.name ?? ''))
}

test('a channel turn answers from the provider and never calls the backend', async () => {
  const mock = installMockBackend({ completions: [completionText('Hello from the channel model.')] })
  try {
    const result = await runChannelTurn({
      conversationId: CONVERSATION_ID,
      runId: RUN_ID,
      message: { content: 'Hi there' },
      history: [],
      config: channelConfig(),
    }, channelEnv() as any)

    assert.deepEqual(result, { status: 'succeeded', content: 'Hello from the channel model.' })
    assert.equal(mock.requests.length, 1, 'exactly one provider request')
    assert.ok(mock.requests.every((entry) => entry.url.startsWith(MODEL_BASE)), 'only provider requests left the process')
    assert.ok(
      mock.requests.every((entry) => !entry.url.includes('/api/v1/agent-runtime') && !entry.url.includes('/agents/')),
      'no Firmngin runtime request was made',
    )
  } finally {
    mock.restore()
  }
})

test('a channel turn offers no backend or MCP coupled tools', async () => {
  const mock = installMockBackend({
    completions: [completionText('No tools needed.'), completionText('Still local.')],
  })
  try {
    // No chat storage bound: the local recall/memory tools are absent too.
    const withoutChat = await runChannelTurn({
      conversationId: CONVERSATION_ID,
      runId: RUN_ID,
      message: { content: 'What tools do you have?' },
      history: [],
      config: channelConfig(),
    }, channelEnv() as any)
    assert.equal(withoutChat.status, 'succeeded')

    // With CHAT_DB bound the local tools exist, but still none of the runtime ones.
    const withChat = await runChannelTurn({
      conversationId: CONVERSATION_ID,
      runId: '22222222-2222-4333-8444-555555555555',
      message: { content: 'What tools do you have now?' },
      history: [],
      config: channelConfig(),
    }, channelEnv({ CHAT_DB: {} }) as any)
    assert.equal(withChat.status, 'succeeded')

    assert.equal(mock.completions.length, 2)
    const withoutNames = offeredToolNames(mock.completions[0])
    const withNames = offeredToolNames(mock.completions[1])
    for (const forbidden of FORBIDDEN_TOOLS) {
      assert.ok(!withoutNames.includes(forbidden), `${forbidden} is not offered without CHAT_DB`)
      assert.ok(!withNames.includes(forbidden), `${forbidden} is not offered with CHAT_DB`)
    }
    assert.ok(!withoutNames.includes('recall_thread'), 'recall_thread needs CHAT_DB')
    assert.ok(!withoutNames.includes('memory'), 'memory needs CHAT_DB')
    assert.ok(withNames.includes('recall_thread'), 'recall_thread is local and offered with CHAT_DB')
    assert.ok(withNames.includes('memory'), 'memory is local and offered with CHAT_DB')
  } finally {
    mock.restore()
  }
})

test('history and the local system prompt reach the model', async () => {
  const mock = installMockBackend({ completions: [completionText('Understood.')] })
  try {
    const result = await runChannelTurn({
      conversationId: CONVERSATION_ID,
      runId: RUN_ID,
      message: { content: 'What did we agree?' },
      history: [
        { role: 'user', content: 'Remember the plan: ship on Friday.' },
        { role: 'assistant', content: 'Friday it is.' },
      ],
      config: channelConfig(),
    }, channelEnv() as any)
    assert.equal(result.status, 'succeeded')

    const body = JSON.parse(mock.completions[0]) as { messages?: Array<{ role: string, content: any }> }
    const messages = body.messages || []
    const system = messages.find((message) => message.role === 'system')
    assert.ok(system, 'the request carries a system message')
    assert.match(String(system.content), /You are the local channel assistant\./)
    assert.match(String(system.content), /Platform rules for the local channel\./)
    const texts = messages.map((message) => `${message.role}:${JSON.stringify(message.content)}`)
    const firstUser = texts.findIndex((line) => line.includes('Remember the plan: ship on Friday.'))
    const firstAssistant = texts.findIndex((line) => line.includes('Friday it is.'))
    const current = texts.findIndex((line) => line.includes('What did we agree?'))
    assert.ok(firstUser >= 0, 'earlier user turn reached the model')
    assert.ok(firstAssistant > firstUser, 'assistant history follows the user turn')
    assert.ok(current > firstAssistant, 'the current message is the last user turn')
  } finally {
    mock.restore()
  }
})

test('a provider failure returns a failed result instead of throwing', async () => {
  const mock = installMockBackend({ modelStatus: 401 })
  try {
    const result = await runChannelTurn({
      conversationId: CONVERSATION_ID,
      runId: RUN_ID,
      message: { content: 'Hello?' },
      history: [],
      config: channelConfig(),
    }, channelEnv() as any)
    assert.equal(result.status, 'failed')
    assert.equal(result.content, '')
    assert.ok(result.error && result.error.length > 0, 'the failure carries a reason')
  } finally {
    mock.restore()
  }
})

test('localOnly runtime tools create no backend or MCP coupled tool', () => {
  const sent: unknown[] = []
  const tools = createAgentRuntimeTools({
    agentId: AGENT_ID,
    runId: RUN_ID,
    request: async (path) => {
      sent.push(path)
      throw new Error('no runtime request on a local-only turn')
    },
    mcp: null,
    lane: 'interactive',
    scheduledRun: true,
    localOnly: true,
  })
  const names = tools.map((tool: AgentTool) => tool.name)
  for (const forbidden of FORBIDDEN_TOOLS) {
    assert.ok(!names.includes(forbidden), `${forbidden} is not created`)
  }
  for (const tool of tools) {
    assert.notEqual(tool.name, 'recall_thread', 'no chat storage, no recall tool')
  }
  assert.deepEqual(sent, [], 'no runtime request was made while creating or listing tools')
})

test('localOnly keeps the local recall and memory tools', () => {
  const tools = createAgentRuntimeTools({
    agentId: AGENT_ID,
    runId: RUN_ID,
    request: async () => {
      throw new Error('no runtime request on a local-only turn')
    },
    mcp: null,
    lane: 'interactive',
    chat: { db: {} as any, workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: CONVERSATION_ID },
    localOnly: true,
  })
  const names = tools.map((tool: AgentTool) => tool.name)
  assert.deepEqual(names.sort(), ['memory', 'recall_thread', 'report_findings', 'set_expression'])
  // The worker module still boots: importing index.ts exposes the entrypoint and runChannelTurn.
  assert.equal(typeof worker.fetch, 'function')
})
