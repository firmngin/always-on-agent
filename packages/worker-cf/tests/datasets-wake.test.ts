/** The dataset tools are the host's, fed by the workspace's own export tool. */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { DatasetHost, DatasetSource } from '../src/runtime/datasets.ts'
import {
  completionText,
  completionToolCalls,
  installMockBackend,
  runWake,
  wakeNamespaceStub,
} from './support/worker-harness.ts'

function fakeHost(sources: DatasetSource[]): DatasetHost {
  return {
    tools(source) {
      sources.push(source)
      return ['load_dataset', 'query_dataset'].map((name) => ({
        name,
        label: name,
        description: name,
        parameters: { type: 'object' } as never,
        async execute() {
          const text = name === 'load_dataset' ? await source.fetchChunk({ limit: '10' }) : '{}'
          return { content: [{ type: 'text' as const, text }], details: {} }
        },
      }))
    },
  }
}

const offered = (completion: string): string[] =>
  (JSON.parse(completion).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)

test('a wake turn offers the dataset tools, reads through the MCP export, and hides the export', async () => {
  const sources: DatasetSource[] = []
  let scriptable: string[] = []
  const backend = installMockBackend({
    mcpWriteTool: 'export_entity_samples',
    completions: [
      completionToolCalls([{ id: 'c1', name: 'load_dataset', args: { device_id: 'd1' } }]),
      completionToolCalls([{ id: 'c2', name: 'codemode', args: { code: 'return 1' } }]),
      completionText('Done.'),
    ],
    env: {
      DATASET_HOST: fakeHost(sources),
      CODE_MODE_ENABLED: 'true',
      CODE_MODE_HOST: {
        async run(_code: string, tools: Array<{ name: string }>) {
          scriptable = tools.map((tool) => tool.name)
          return { ok: true, value: 1, output: [], calls: [] }
        },
      },
    },
  })
  try {
    await runWake({ ...backend.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    const names = offered(backend.completions[0])
    assert.ok(names.includes('load_dataset') && names.includes('query_dataset'))
    assert.equal(names.includes('export_entity_samples'), false)
    assert.match(backend.completions[0], /# Large sensor history/)
    assert.ok(sources[0].workspaceId && sources[0].agentId)
    assert.deepEqual(backend.toolCalls, ['export_entity_samples'])
    assert.deepEqual(backend.toolCallArgs[0], { query: { limit: '10' } })
    // A load outlives a script's 20 s, so a script may only query.
    assert.ok(scriptable.includes('query_dataset'))
    assert.equal(scriptable.includes('load_dataset'), false)
  } finally {
    backend.restore()
  }
})

test('no dataset tools without a host, or without an export to load from', async () => {
  for (const options of [
    { mcpWriteTool: 'export_entity_samples' },
    { env: { DATASET_HOST: fakeHost([]) } },
  ]) {
    const backend = installMockBackend({ ...options, completions: [completionText('Hi.')] })
    try {
      await runWake({ ...backend.env, WORKSPACE_AGENT: wakeNamespaceStub() })
      const names = offered(backend.completions[0])
      assert.equal(names.some((name) => name.endsWith('_dataset') || name === 'export_entity_samples'), false)
      assert.doesNotMatch(backend.completions[0], /# Large sensor history/)
    } finally {
      backend.restore()
    }
  }
})
