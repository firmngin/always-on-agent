/**
 * The local MCP server: an external client (Claude, ChatGPT, any MCP client)
 * calls `run_agent` on this runtime and the turn runs locally — no Firmngin
 * backend, no outbound MCP.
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
import { CHANNEL_CONFIG_FILE } from '../src/channel/config.ts'
import { createChannelRuntime } from '../src/channel/index.ts'
import { shimWorker, tempDataDir, WORKSPACE_ID } from './support/harness.ts'

const MCP_TOKEN = 'm'.repeat(40)
const AGENT_ID = 'assistant'

function writeConfig(dataDir: string): void {
  writeFileSync(join(dataDir, CHANNEL_CONFIG_FILE), JSON.stringify({
    agent: {
      id: AGENT_ID,
      workspace_id: WORKSPACE_ID,
      name: 'Asisten',
      model: 'openai/gpt-4o-mini',
      provider: 'openai-compatible',
      task_prompt: 'You are the local assistant.',
      history_limit: 20,
    },
  }))
}

function mcpRequest(body: unknown, token = MCP_TOKEN, method = 'POST'): Request {
  return new Request('https://localhost/mcp', {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  })
}

test('the local MCP endpoint serves initialize, tools/list and run_agent without a backend', async (t) => {
  const mock = installMockBackend({ completions: [completionText('Halo juga!'), completionText('Masih ingat.')] })
  const dataDir = tempDataDir(t)
  try {
    const worker = shimWorker(dataDir, {
      MODEL_PROVIDER: 'openai-compatible',
      MODEL_BASE_URL: MODEL_BASE,
      PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
      URL_SERVICES: mock.env.URL_BACKEND,
    })
    t.after(async () => { await worker.namespace.shutdown(); worker.db.close() })
    writeConfig(dataDir)
    const runtime = createChannelRuntime({ dataDir, env: worker.env, mcpToken: MCP_TOKEN })!

    // A caller without the token is refused before any protocol work.
    const denied = await runtime.fetch!(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, ''))
    assert.equal(denied?.status, 401)

    const initialized = await runtime.fetch!(mcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } },
    }))
    assert.equal(initialized?.status, 200)
    assert.match(initialized!.headers.get('content-type') || '', /application\/json/)
    const init = await initialized!.json() as any
    assert.equal(init.jsonrpc, '2.0')
    assert.equal(init.id, 1)
    assert.equal(typeof init.result.protocolVersion, 'string')
    assert.ok(init.result.capabilities.tools, 'tools capability is advertised')
    assert.equal(typeof init.result.serverInfo.name, 'string')

    const notified = await runtime.fetch!(mcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    assert.equal(notified?.status, 202)
    assert.equal(await notified!.text(), '')

    const listed = await runtime.fetch!(mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }))
    const list = await listed!.json() as any
    const names = (list.result.tools as Array<{ name: string, inputSchema: { required?: string[] } }>).map((tool) => tool.name)
    assert.ok(names.includes('run_agent'))
    assert.ok(names.includes('list_agents'))
    const runTool = (list.result.tools as Array<{ name: string, inputSchema: { required?: string[] } }>)
      .find((tool) => tool.name === 'run_agent')!
    assert.deepEqual(runTool.inputSchema.required, ['prompt'])

    const first = await runtime.fetch!(mcpRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_agent', arguments: { prompt: 'Halo', thread: 'ops' } },
    }))
    assert.equal(first?.status, 200)
    const firstResult = await first!.json() as any
    assert.equal(firstResult.result.isError, undefined)
    assert.equal(firstResult.result.content[0].text, 'Halo juga!')

    // Same thread: the second call carries the first exchange as history.
    const second = await runtime.fetch!(mcpRequest({
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'run_agent', arguments: { prompt: 'Ingat?', thread: 'ops' } },
    }))
    const secondResult = await second!.json() as any
    assert.equal(secondResult.result.content[0].text, 'Masih ingat.')
    const body = JSON.parse(mock.completions[1]) as { messages?: Array<{ role: string, content: any }> }
    const rendered = (body.messages || []).map((message) => `${message.role}:${JSON.stringify(message.content)}`)
    assert.ok(rendered.some((line) => line.includes('Halo')), 'first exchange is in the second thread')
    assert.ok(rendered.some((line) => line.includes('Halo juga!')), 'first answer is in the second thread')

    const agents = await runtime.fetch!(mcpRequest({
      jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_agents', arguments: {} },
    }))
    const agentsResult = await agents!.json() as any
    const parsedAgents = JSON.parse(agentsResult.result.content[0].text) as Array<{ id: string }>
    assert.deepEqual(parsedAgents.map((agent) => agent.id), [AGENT_ID])

    // Unknown tool is an invalid-params error, not a result.
    const unknown = await runtime.fetch!(mcpRequest({
      jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope', arguments: {} },
    }))
    const unknownJson = await unknown!.json() as any
    assert.equal(unknownJson.error?.code, -32602)

    // No SSE stream on this endpoint: GET says so instead of hanging.
    const get = await runtime.fetch!(mcpRequest(null, MCP_TOKEN, 'GET'))
    assert.equal(get?.status, 405)
    assert.equal(get?.headers.get('allow'), 'POST')

    // The whole exchange ran on the local provider: no Firmngin call.
    assert.deepEqual(
      mock.requests.filter((entry) => !entry.url.startsWith(MODEL_BASE)),
      [],
    )
  } finally {
    mock.restore()
  }
})
