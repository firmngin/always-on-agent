/**
 * Read tools are fenced as reads, and reads cannot starve the journal's slots.
 *
 * A wake turn driving many workspace read tools must not refuse a later write as
 * "full" just because the reads took the records, and a read tool registered with
 * a read-only annotation on the backend is classified as a read — never a write.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionText,
  completionToolCall,
  completionToolCalls,
  installMockBackend,
  journalBackedObject,
  MODEL_API_KEY,
  MODEL_BASE,
  runWake,
} from './support/worker-harness.ts'
import {
  MAX_JOURNAL_CALLS,
  MAX_JOURNAL_READ_SLOTS,
  runJournalHeaderKey,
  type RunJournal,
} from '../src/runtime/tool-journal.ts'
import { MAX_CODEMODE_CALLS } from '../src/pi/codemode.ts'
import { CODEMODE_TOOL } from '../src/pi/codemode.ts'

test('workspace read tools classify as reads and many reads leave slots for a later write', async () => {
  // More claims than the journal holds (64), in steps a script and a direct batch
  // can really carry: a script's MAX_CODEMODE_CALLS reads, then direct reads and a write.
  const directReads = MAX_JOURNAL_CALLS + 4 - MAX_CODEMODE_CALLS
  const backend = installMockBackend({
    completions: [
      completionToolCall('call_script', CODEMODE_TOOL, { code: 'return 1' }),
      completionToolCalls(Array.from({ length: directReads }, (_, index) => ({
        id: `call_read_${index}`,
        name: 'list_devices',
        args: { limit: index + 1 },
      }))),
      completionToolCall('call_write', 'create_device', { name: 'Pump' }),
      completionText('Done.'),
    ],
    mcpWriteTool: 'create_device',
    env: {
      SUBREQUEST_BUDGET: '2000',
      CODE_MODE_ENABLED: 'true',
      CODE_MODE_HOST: {
        async run(_code: string, tools: Array<{ name: string; execute: (args: unknown, context: { signal: AbortSignal }) => Promise<unknown> }>) {
          const team = tools.find((tool) => tool.name === 'list_devices')
          if (!team) return { ok: false, error: { kind: 'script', message: 'no list_devices' }, output: [], calls: [] }
          for (let index = 0; index < MAX_CODEMODE_CALLS; index++) {
            await team.execute({ limit: index + 1 }, { signal: new AbortController().signal })
          }
          return { ok: true, value: 'done', output: [], calls: [] }
        },
      },
    },
  })
  const object = journalBackedObject()
  try {
    await runWake({ ...backend.env, WORKSPACE_AGENT: object.namespace })

    // Every read ran, and each claim classified it as a read.
    const readClaims = object.calls
      .filter((call) => call.method === 'claimToolEffect' && call.input.tool === 'list_devices')
      .map((call) => call.input.effect)
    assert.equal(readClaims.length, MAX_CODEMODE_CALLS + directReads)
    assert.ok(readClaims.every((effect) => effect === 'read'), 'list_devices is a read')

    const writeClaim = object.calls
      .find((call) => call.method === 'claimToolEffect' && call.input.tool === 'create_device')
    assert.ok(writeClaim, 'the later write was claimed')
    assert.equal(writeClaim!.input.effect, 'write')
    assert.equal(writeClaim!.decision.action, 'execute', 'reads did not fill the journal past the write')

    const header = object.store.get(runJournalHeaderKey('11111111-2222-4333-8444-555555555555')) as RunJournal
    const readKeys = header.calls.length
    assert.ok(readKeys <= MAX_JOURNAL_READ_SLOTS + 1, `reads recorded ${readKeys}, expected at most half the slots plus the write`)
    assert.ok(readKeys < MAX_JOURNAL_CALLS)
  } finally {
    backend.restore()
  }
})

test('backend read-only tools like validate_automation classify as reads, while run_agent is a write', async () => {
  for (const [tool, expected] of [['validate_automation', 'read'], ['get_entity_logs', 'read'], ['run_agent', 'write']] as const) {
    const backend = installMockBackend({
      completions: [
        completionToolCall(`call_${tool}`, tool, { name: 'x' }),
        completionText('Done.'),
      ],
      mcpWriteTool: tool,
    })
    const object = journalBackedObject()
    try {
      await runWake({ ...backend.env, WORKSPACE_AGENT: object.namespace })
      const claim = object.calls.find((call) => call.method === 'claimToolEffect' && call.input.tool === tool)
      assert.ok(claim, `no claim for ${tool}`)
      assert.equal(claim!.input.effect, expected, `effect class for ${tool}`)
    } finally {
      backend.restore()
    }
  }
})

test('a truncated read result re-runs on a re-dispatch instead of answering its cut head', async () => {
  const longOutput = 'x'.repeat(5_000)
  const backend = installMockBackend({
    completions: [
      completionToolCall('call_read_1', 'list_devices', { limit: 5 }),
      completionText('First.'),
      completionToolCall('call_read_2', 'list_devices', { limit: 5 }),
      completionText('Second.'),
    ],
    toolOutput: longOutput,
  })
  // No model-step memo: each wake really asks the provider again.
  const object = journalBackedObject({ modelCache: true })
  try {
    const env = {
      ...backend.env,
      WORKSPACE_AGENT: object.namespace,
      MODEL_API_KEY,
      MODEL_BASE_URL: MODEL_BASE,
      PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    }
    await runWake(env)
    await runWake(env)
    // Both wakes executed the read: the first record's result was truncated, so it
    // cannot answer the re-dispatched call.
    assert.equal(backend.toolCalls.length, 2, 'the truncated read ran again')
    assert.equal(backend.toolCalls.every((name) => name === 'list_devices'), true)
  } finally {
    backend.restore()
  }
})

test('a codemode script never sees control_device or automation execution, while a direct call does', async () => {
  let scriptable: string[] = []
  const backend = installMockBackend({
    completions: [
      completionToolCalls([{
        id: 'call_code',
        name: CODEMODE_TOOL,
        args: { code: 'return 1' },
      }]),
      completionToolCall('call_control', 'control_device', { name: 'x' }),
      completionText('Done.'),
    ],
    mcpWriteTool: 'control_device',
    env: {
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
    // Offered directly to the model.
    const offered = (JSON.parse(backend.completions[0]).tools ?? [])
      .map((tool: { function: { name: string } }) => tool.function.name)
    assert.ok(offered.includes('control_device'))
    // Never offered to a script.
    assert.equal(scriptable.includes('control_device'), false)
    // Prompt statement is accurate: device control is unavailable, not approval-gated.
    assert.match(backend.completions[0], /Device control and running an automation are not available inside a script/)
    assert.doesNotMatch(backend.completions[0], /Tools that need the owner's approval \(device control/)
    // The direct call still runs.
    assert.ok(backend.toolCalls.includes('control_device'))
  } finally {
    backend.restore()
  }
})
