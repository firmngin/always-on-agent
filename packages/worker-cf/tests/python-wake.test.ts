/** `run_python` is the host's tool: offered only where the host bound it, read-only, never on a manager turn. */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { PythonHost, PythonSource } from '../src/runtime/python.ts'
import {
  completionText,
  completionToolCall,
  installMockBackend,
  journalBackedObject,
  runWake,
  wakeNamespaceStub,
} from './support/worker-harness.ts'

function fakeHost(sources: PythonSource[]): PythonHost {
  return {
    tools(source) {
      sources.push(source)
      return [{
        name: 'run_python',
        label: 'run_python',
        description: 'Run Python.',
        parameters: { type: 'object' } as never,
        async execute() {
          return { content: [{ type: 'text' as const, text: '{"result":1}' }], details: {} }
        },
      }] as AgentTool[]
    },
  }
}

const offered = (completion: string): string[] =>
  (JSON.parse(completion).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)

test('a wake turn offers run_python with the host bound, reads its own agent id, and the guidance appears', async () => {
  const sources: PythonSource[] = []
  const backend = installMockBackend({
    completions: [
      completionToolCall('c1', 'run_python', { code: 'result = 1' }),
      completionText('Done.'),
    ],
    env: { PYTHON_HOST: fakeHost(sources) },
  })
  try {
    await runWake({ ...backend.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    const names = offered(backend.completions[0])
    assert.ok(names.includes('run_python'))
    assert.match(backend.completions[0], /# Running Python/)
    assert.ok(sources.length > 0 && sources[0].workspaceId && sources[0].agentId)
    assert.match(backend.completions[1], /\{\\"result\\":1\}/)
  } finally {
    backend.restore()
  }
})

test('run_python is offered without MCP and its datasets, but never on a manager turn or without a host', async () => {
  // No workspace MCP server at all: the tool needs only the host's disk, not an export.
  const withoutMcp = installMockBackend({
    completions: [completionText('Hi.')],
    env: { PYTHON_HOST: fakeHost([]) },
    mcpEnabled: false,
  })
  try {
    await runWake({ ...withoutMcp.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    assert.ok(offered(withoutMcp.completions[0]).includes('run_python'), 'offered without MCP')
    assert.match(withoutMcp.completions[0], /# Running Python/)
  } finally {
    withoutMcp.restore()
  }
  // An orchestrator (manager) turn never gets it.
  const manager = installMockBackend({
    completions: [completionText('Hi.')],
    env: { PYTHON_HOST: fakeHost([]) },
    orchestration: { orchestrator: true },
  })
  try {
    await runWake({ ...manager.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    assert.equal(offered(manager.completions[0]).includes('run_python'), false)
    assert.doesNotMatch(manager.completions[0], /# Running Python/)
  } finally {
    manager.restore()
  }
  // No host bound: not offered.
  const bare = installMockBackend({ completions: [completionText('Hi.')] })
  try {
    await runWake({ ...bare.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    assert.equal(offered(bare.completions[0]).includes('run_python'), false)
    assert.doesNotMatch(bare.completions[0], /# Running Python/)
  } finally {
    bare.restore()
  }
})

test('run_python is read-only in the journal and excluded from Code Mode scripts', async () => {
  let scriptable: string[] = []
  const backend = installMockBackend({
    completions: [
      completionToolCall('c1', 'run_python', { code: 'result = 1' }),
      completionToolCall('c2', 'codemode', { code: 'return 1' }),
      completionText('Done.'),
    ],
    env: {
      PYTHON_HOST: fakeHost([]),
      CODE_MODE_ENABLED: 'true',
      CODE_MODE_HOST: {
        async run(_code: string, tools: Array<{ name: string }>) {
          scriptable = tools.map((tool) => tool.name)
          return { ok: true, value: 1, output: [], calls: [] }
        },
      },
    },
  })
  const object = journalBackedObject()
  try {
    await runWake({ ...backend.env, WORKSPACE_AGENT: object.namespace })
    assert.equal(scriptable.includes('run_python'), false)
    const claim = object.calls.find((call) => call.method === 'claimToolEffect' && call.input.tool === 'run_python')
    assert.ok(claim, 'run_python was journaled')
    assert.equal(claim!.input.effect, 'read')
    const names = offered(backend.completions[0])
    assert.ok(names.includes('run_python') && names.includes('codemode'))
  } finally {
    backend.restore()
  }
})
