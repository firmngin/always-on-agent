import assert from 'node:assert/strict'
import test from 'node:test'
import { runChannelTurn } from '../../worker-cf/src/index.ts'
import { createCodemodeTool, type CodemodeHost } from '../../worker-cf/src/pi/codemode.ts'
import { createWorkspaceFileTools } from '../../worker-cf/src/runtime/agent-files.ts'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  completionToolCalls,
  installMockBackend,
  memoryChatFiles,
  wakeNamespaceStub,
} from '../../worker-cf/tests/support/worker-harness.ts'
import { createQuickJSCodemodeHost } from '../src/codemode.ts'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'

function textOf(result: { content?: unknown[] }): string {
  return String((result?.content?.[0] as { text?: string } | undefined)?.text ?? '')
}

/** A host that never runs a real script: it invokes named bridge tools directly. */
function bridgeHost(run: (tools: Array<{ name: string; execute: (args: unknown, context: { signal: AbortSignal }) => Promise<unknown> }>) => Promise<unknown>): CodemodeHost {
  return {
    async run(_code, tools) {
      try {
        const value = await run(tools)
        return { ok: true, value, output: [], calls: [] }
      } catch (error) {
        return {
          ok: false,
          error: { kind: 'script', message: error instanceof Error ? error.message : String(error) },
          output: [],
          calls: [],
        }
      }
    },
  }
}

const echoTool = (name: string, execute: (args: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ type: 'text'; text: string }>; details?: Record<string, unknown>; isError?: boolean }>) => ({
  name,
  label: name,
  description: name,
  parameters: { type: 'object' },
  execute: (_id: string, args: unknown, signal?: AbortSignal) => execute(args, signal),
})

test('a script write appends never overlap, so parallel append calls keep every row', async (t) => {
  const { bucket, files } = memoryChatFiles()
  const script = [
    'const rows = Array.from({ length: 8 }, (_, i) => i)',
    'await Promise.all(rows.map((i) => tools.write_file({ path: "rows.txt", content: `row-${i}\\n`, append: true })))',
    'return "done"',
  ].join('\n')
  const backend = installMockBackend({
    completions: [
      completionToolCalls([{ id: 'call_code', name: 'codemode', args: { code: script } }]),
      completionText('Written.'),
    ],
  })
  t.after(() => backend.restore())

  const result = await runChannelTurn({
    conversationId: 'c-rows',
    runId: 'run-rows',
    message: { content: 'append rows' },
    history: [],
    config: {
      agentId: 'a1',
      workspaceId: 'ws1',
      model: 'openai/gpt-4o-mini',
      provider: 'openai-compatible',
      taskPrompt: 'You keep notes.',
      codeModeEnabled: true,
    },
    extraTools: createWorkspaceFileTools(bucket as any, 'ws1'),
  }, {
    ...backend.env,
    WORKSPACE_AGENT: wakeNamespaceStub(),
    MODEL_API_KEY,
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    CODE_MODE_HOST: createQuickJSCodemodeHost(),
  } as never)

  assert.equal(result.status, 'succeeded')
  const written = new TextDecoder().decode(files.get('ws/ws1/rows.txt'))
  const lines = written.trim().split('\n').sort()
  assert.equal(lines.length, 8, `expected all 8 appended rows, got ${lines.length}`)
})

test('a script timeout aborts an inner call and a queued call never starts', async () => {
  let aborted = 0
  let queuedStarted = 0
  let started!: () => void
  const firstStarted = new Promise<void>((resolve) => { started = resolve })
  let lateTools: Array<{ execute: (args: unknown, context: { signal: AbortSignal }) => Promise<unknown> }> = []
  const tools = [
    {
      name: 'slow_call',
      label: 'slow_call',
      description: 'slow call',
      parameters: { type: 'object' },
      async execute(_id: string, _args: unknown, signal?: AbortSignal) {
        started()
        return await new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            aborted++
            resolve({ content: [{ type: 'text' as const, text: 'aborted' }], details: {} })
          }, { once: true })
        })
      },
    },
    {
      name: 'queued_call',
      label: 'queued_call',
      description: 'queued call',
      parameters: { type: 'object' },
      async execute() {
        queuedStarted++
        return { content: [{ type: 'text' as const, text: 'ran' }], details: {} }
      },
    },
  ]
  // The sandbox asks the first call, leaves it in flight and settles the script
  // early: the wrapper must abort it and refuse any call asked after that.
  const host: CodemodeHost = {
    async run(_code, sandboxTools) {
      lateTools = sandboxTools
      void sandboxTools[0].execute({}, { signal: new AbortController().signal }).catch(() => undefined)
      await firstStarted
      return { ok: true, value: 'returned early', output: [], calls: [] }
    },
  }
  const codemode = createCodemodeTool({
    host,
    tools: tools as any,
    wrapTool: (tool) => ({ ...tool, execute: (id, args, signal) => tool.execute(id, args, signal) }),
  })

  const result = await codemode.execute('call_1', { code: 'return tools.slow_call({})' }, new AbortController().signal)
  assert.equal(result.isError, undefined)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(aborted, 1, 'the in-flight call was aborted when the script settled')
  await assert.rejects(() => lateTools[1].execute({}, { signal: new AbortController().signal }), /was not started/)
  await assert.rejects(() => lateTools[0].execute({}, { signal: new AbortController().signal }), /was not started/)
  assert.equal(queuedStarted, 0, 'a not-yet-started call never started after the abort')
})

test('the real QuickJS sandbox timeout aborts an inner call through its signal', async () => {
  let aborted = 0
  let finished = false
  const slow = echoTool('slow_tool', async (_args, signal) => {
    return await new Promise((resolve) => {
      signal?.addEventListener('abort', () => {
        aborted++
        resolve({ content: [{ type: 'text', text: 'aborted' }], details: {} })
      }, { once: true })
    })
  })
  // The deadline includes the VM's start, so it leaves room for a busy machine: its per-call abort signal must reach the tool.
  const host: CodemodeHost = {
    async run(code, sandboxTools, options) {
      const sandbox = new CodemodeSandbox({
        timeoutMs: 1_500,
        memoryLimitBytes: options.memoryLimitBytes,
        tools: sandboxTools.map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema as never } : {}),
          execute: (args: unknown, context: { signal: AbortSignal }) => tool.execute(args, context),
        })),
      })
      try {
        const result = await sandbox.execute(code, { timeoutMs: 1_500 })
        finished = true
        return { ...result, calls: result.calls.map((call) => ({ name: call.name, status: call.status })) } as never
      } finally {
        await sandbox.close().catch(() => undefined)
      }
    },
  }
  const codemode = createCodemodeTool({ host, tools: [slow as any] })
  const result = await codemode.execute('call_timeout', { code: 'const r = await tools.slow_tool({}); return r' }, new AbortController().signal)
  assert.equal(finished, true)
  assert.equal(aborted, 1, 'the timeout aborted the in-flight inner call')
  assert.equal(result.isError, true)
  assert.match(textOf(result), /timed out|timeout/i)
})

test('a script error and its call summary survive long console output', async () => {
  const codemode = createCodemodeTool({
    host: bridgeHost(async (tools) => {
      await tools[0].execute({}, { signal: new AbortController().signal })
      throw new Error('the real failure')
    }),
    tools: [echoTool('probe', async () => ({ content: [{ type: 'text', text: '{"ok":true}' }], details: {} })) as any],
  })
  const result = await codemode.execute('call_err', { code: 'x' }, new AbortController().signal)
  // Simulate huge logs through the host's output by running a real QuickJS script.
  const real = createCodemodeTool({
    host: createQuickJSCodemodeHost(),
    tools: [echoTool('probe', async () => ({ content: [{ type: 'text', text: '{"ok":true}' }], details: {} })) as any],
  })
  const longError = await real.execute('call_long', {
    code: 'await tools.probe({}); for (let i = 0; i < 900; i++) console.log("log line " + i); throw new Error("the real failure")',
  }, new AbortController().signal)
  const payloadText = textOf(longError)
  assert.equal(payloadText.length <= 8_000 + 64, true)
  assert.match(payloadText, /"error"/)
  assert.match(payloadText, /"calls"/)
  assert.match(payloadText, /the real failure/)
  assert.match(payloadText, /probe:ok/)
  assert.equal(result.isError, true)
})

test('unclipped codemode output is valid JSON with error first', async () => {
  const codemode = createCodemodeTool({
    host: createQuickJSCodemodeHost(),
    tools: [echoTool('probe', async () => ({ content: [{ type: 'text', text: '{"ok":true}' }], details: {} })) as any],
  })
  const result = await codemode.execute('call_json', { code: 'await tools.probe({}); throw new Error("boom")' }, new AbortController().signal)
  const parsed = JSON.parse(textOf(result))
  assert.deepEqual(Object.keys(parsed), ['error', 'calls', 'result', 'logs'])
  assert.match(parsed.error, /boom/)
})

test('a spent budget answer throws inside the script instead of looking like an empty page', async () => {
  const codemode = createCodemodeTool({
    host: bridgeHost((tools) => tools[0].execute({}, { signal: new AbortController().signal })),
    tools: [echoTool('budgeted', async () => ({
      content: [{ type: 'text', text: "This turn's Worker subrequest budget is spent" }],
      details: { budget: 'spent' },
    })) as any],
  })
  const result = await codemode.execute('call_budget', { code: 'x' }, new AbortController().signal)
  assert.equal(result.isError, true)
  assert.match(textOf(result), /budget is spent/)
})

test('a cached truncated write throws in the script with a no-repeat message', async () => {
  const codemode = createCodemodeTool({
    host: createQuickJSCodemodeHost(),
    tools: [echoTool('write_file', async () => { throw new Error('should not execute') }) as any],
    wrapTool: (tool) => ({
      ...tool,
      async execute() {
        return {
          content: [{ type: 'text' as const, text: '{"written":true}' }],
          details: { journal: 'cached', truncated: true },
        }
      },
    }),
  })
  const result = await codemode.execute('call_trunc', {
    code: 'try { await tools.write_file({ path: "x" }); return "no-throw" } catch (e) { return "threw:" + e.message }',
  }, new AbortController().signal)
  assert.equal(result.isError, undefined)
  const payload = JSON.parse(textOf(result))
  assert.match(String(payload.result), /^threw:/)
  assert.match(String(payload.result), /already completed/)
  assert.match(String(payload.result), /only part of its result was kept/)
  assert.match(String(payload.result), /must not be repeated/)
})

test('an unsettled inner call after the script ends is reported by name and count', async () => {
  let calls = 0
  const host: CodemodeHost = {
    async run(_code, sandboxTools) {
      const first = sandboxTools[0]
      const second = sandboxTools[1]
      void first.execute({}, { signal: new AbortController().signal })
      void second.execute({}, { signal: new AbortController().signal })
      calls = 2
      // They ignore their signal and never settle, so the bounded wait expires.
      return { ok: true, value: 'returned', output: [], calls: [] }
    },
  }
  const stuck = echoTool('stuck_tool', async () => await new Promise(() => {}))
  const codemode = createCodemodeTool({ host, tools: [stuck as any, stuck as any] })
  // Shorten the wait via the exported constant? Not needed: wait is 5 s real.
  const result = await codemode.execute('call_stuck', { code: 'x' }, new AbortController().signal)
  assert.equal(calls, 2)
  const payload = JSON.parse(textOf(result))
  assert.match(payload.unsettled, /2 tool calls did not finish/)
  assert.match(payload.unsettled, /stuck_tool/)
  assert.match(payload.unsettled, /outcome is unknown/)
  assert.match(payload.unsettled, /must not be repeated/)
})
