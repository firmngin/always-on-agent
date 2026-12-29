/**
 * Code Mode on the wake path and MCP over the channel path.
 *
 * `codemode` used to be offered only on a direct channel turn, where there is no
 * backend and no MCP. On a wake turn the agent's MCP server is already connected
 * (device logs, alarms, OTA, location), so the deployment switch
 * `CODE_MODE_ENABLED` offers the same tool there — and a script can drive real
 * workspace reads with them.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { CodemodeHost } from '../src/pi/codemode.ts'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  completionToolCalls,
  installMockBackend,
  runWake,
  wakeNamespaceStub,
} from './support/worker-harness.ts'

/**
 * A host standing in for QuickJS: it hands the script the tool table and calls
 * one named tool, which is what the bridge under test is. The real sandbox is
 * covered in agent-selfhost/tests/codemode.test.ts.
 */
function callingHost(toolName: string, args: unknown): CodemodeHost {
  return {
    async run(_code, tools) {
      const tool = tools.find((entry) => entry.name === toolName)
      if (!tool) {
        return { ok: false, error: { kind: 'script', message: `no tool ${toolName}` }, output: [], calls: [] }
      }
      const value = await tool.execute(args, { signal: new AbortController().signal })
      return { ok: true, value, output: [], calls: [{ name: toolName, status: 'ok' }] }
    },
  }
}

test('a wake turn offers codemode and the script drives the agent MCP tools when CODE_MODE_ENABLED is set', async () => {
  const backend = installMockBackend({
    completions: [
      completionToolCalls([{
        id: 'call_code_1',
        name: 'codemode',
        args: { code: 'const rows = await tools.list_devices({ limit: 5 }); return rows' },
      }]),
      completionText('The devices are listed.'),
    ],
    env: {
      CODE_MODE_ENABLED: 'true',
      CODE_MODE_HOST: callingHost('list_devices', { limit: 5 }),
    },
  })
  try {
    await runWake({ ...backend.env, WORKSPACE_AGENT: wakeNamespaceStub() })

    // The script's call reached the real MCP client; codemode itself is one step.
    assert.deepEqual(backend.toolCalls, ['list_devices'])
    // The prompt teaches the tool only when it is offered.
    assert.match(backend.completions[0], /# Code mode/)
    assert.equal(backend.completions.length, 2)
    const toolMessage = (JSON.parse(backend.completions[1]).messages ?? [])
      .find((message: { role: string }) => message.role === 'tool')
    assert.match(String(toolMessage?.content ?? ''), /"calls"/)
  } finally {
    backend.restore()
  }
})

test('a wake turn offers no codemode without the deployment switch', async () => {
  const backend = installMockBackend({
    completions: [completionText('No script needed.')],
  })
  try {
    await runWake({ ...backend.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    const offered = (JSON.parse(backend.completions[0]).tools ?? [])
      .map((tool: { function: { name: string } }) => tool.function.name)
    assert.equal(offered.includes('codemode'), false)
    assert.equal(backend.completions[0].includes('# Code mode'), false)
  } finally {
    backend.restore()
  }
})

test('a wake turn with the switch but no sandbox host offers no codemode', async () => {
  const backend = installMockBackend({
    completions: [completionText('No sandbox here.')],
    env: { CODE_MODE_ENABLED: 'true' },
  })
  try {
    await runWake({ ...backend.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    const offered = (JSON.parse(backend.completions[0]).tools ?? [])
      .map((tool: { function: { name: string } }) => tool.function.name)
    assert.equal(offered.includes('codemode'), false)
  } finally {
    backend.restore()
  }
})

test('runChannelTurn connects MCP only when the agent enables it', async () => {
  const { runChannelTurn } = await import('../src/index.ts')
  const backend = installMockBackend({
    completions: [
      completionText('With MCP.'),
      completionText('Without MCP.'),
    ],
  })
  try {
    const input = {
      conversationId: 'c1',
      runId: 'run-mcp-1',
      message: { content: 'list devices' },
      history: [],
      config: {
        agentId: 'a1',
        workspaceId: 'ws1',
        model: 'openai/gpt-4o-mini',
        provider: 'openai-compatible',
        taskPrompt: 'You help.',
        mcpEnabled: true,
      },
    }
    const withMcp = await runChannelTurn(input, {
      ...backend.env,
      WORKER_TOKEN: 'fng_aow_channel_mcp_token',
      MODEL_API_KEY,
      PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
      MODEL_PROVIDER: 'openai-compatible',
      MODEL_BASE_URL: MODEL_BASE,
      SUBREQUEST_BUDGET: '200',
    } as never)
    assert.equal(withMcp.status, 'succeeded')
    assert.ok(backend.requests.some((entry) => entry.url.endsWith('/mcp-token')), 'MCP token exchange ran')

    const without = await runChannelTurn(
      { ...input, runId: 'run-mcp-2', config: { ...input.config, mcpEnabled: false } },
      {
        ...backend.env,
        WORKER_TOKEN: 'fng_aow_channel_mcp_token',
        MODEL_API_KEY,
        PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
        MODEL_PROVIDER: 'openai-compatible',
        MODEL_BASE_URL: MODEL_BASE,
        SUBREQUEST_BUDGET: '200',
      } as never,
    )
    assert.equal(without.status, 'succeeded')
    assert.equal(backend.requests.filter((entry) => entry.url.endsWith('/mcp-token')).length, 1)
  } finally {
    backend.restore()
  }
})
