import assert from 'node:assert/strict'
import test from 'node:test'
import { callModel } from '../src/pi/stream-fn.ts'
import { createSubrequestBudget } from '../src/runtime/subrequest-budget.ts'
import {
  RUN_ID,
  completionText,
  installMockBackend,
  runWake,
  wakeNamespaceStub,
} from './support/worker-harness.ts'

// Failures the code deliberately survives still have to leave a trace, or nobody
// can tell "the model sent less" from "we dropped what it sent" and nobody can
// tell a duplicate delivery from a quiet one. These cases pin the two such lines
// the owner reads: a malformed provider chunk, and a wake that could not be
// released. Neither changes what the turn does.

const WARN_ONLY = (...args: unknown[]) => {
  const captured = args[0]
  if (args.length === 1 && captured && typeof captured === 'object') return captured as Record<string, any>
  return null
}

test('a malformed stream chunk is skipped and logged once per stream', async () => {
  const originalFetch = globalThis.fetch
  const originalWarn = console.warn
  const warnings: Array<Record<string, any>> = []
  console.warn = (...args: unknown[]) => {
    const line = WARN_ONLY(...args)
    if (line) warnings.push(line)
  }

  // Both provider protocols parse their own SSE frames; each stream carries two
  // unparsable chunks between two real ones.
  const streams = [
    {
      protocol: 'openai',
      body: [
        'data: {"choices":[{"delta":{"content":"Hel"}}]}',
        'data: {"choices":[{"delta":{"content":',
        'data: not-json-at-all',
        'data: {"choices":[{"delta":{"content":"lo"}}]}',
        'data: [DONE]',
      ].join('\n\n'),
    },
    {
      protocol: 'anthropic',
      body: [
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}',
        'data: {"type":"content_block_delta","delta":',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}',
        'data: {"type":"message_stop"}',
      ].join('\n\n'),
    },
  ] as const

  try {
    for (const stream of streams) {
      warnings.length = 0
      globalThis.fetch = async () => new Response(stream.body, { headers: { 'content-type': 'text/event-stream' } })
      const deltas: string[] = []
      const turn = await callModel(
        createSubrequestBudget(),
        'test-model',
        [{ role: 'user', content: 'hello' }],
        [],
        async (text) => { deltas.push(text) },
        { baseUrl: 'https://provider.invalid/v1', protocol: stream.protocol, apiKey: 'test-key', maxTokens: 512 },
        undefined,
        'run-stream-skip',
      )

      // The bad chunks are skipped, the turn still answers with what parsed.
      assert.equal(turn.content, 'Hello', stream.protocol)
      assert.deepEqual(deltas, ['Hel', 'lo'], stream.protocol)
      // Two dropped chunks, one line: a broken stream repeats the same failure.
      assert.equal(warnings.length, 1, stream.protocol)
      const line = warnings[0]
      assert.equal(line.event, 'run.stage')
      assert.equal(line.run_id, 'run-stream-skip')
      assert.equal(line.stage, 'provider_stream_chunk_dropped')
      assert.equal(line.protocol, stream.protocol)
      // The second data line is the first one that does not parse.
      assert.equal(line.chunk_index, 2)
      assert.equal(typeof line.reason, 'string')
      // The chunk itself is the model's content, so it never reaches the log.
      assert.equal(JSON.stringify(line).includes('not-json-at-all'), false)
    }
  } finally {
    globalThis.fetch = originalFetch
    console.warn = originalWarn
  }
})

test('a wake that cannot be released is logged and still answers with an error wake', async () => {
  const mock = installMockBackend({ completions: [completionText('ok')] })
  try {
    const streamed = await runWake({
      ...mock.env,
      WORKSPACE_AGENT: wakeNamespaceStub({
        // The turn finished but the wake could not be committed, and releasing it
        // failed too: the event stays open and is delivered again.
        completeWake: async () => { throw new Error('object storage unavailable') },
        releaseWake: async () => { throw new Error('object release unavailable') },
      }),
    })

    // The stream still closes with the error wake; the release failure is not
    // allowed to swallow it.
    assert.ok(streamed.includes('"type":"error"'), streamed)

    const warning = mock.logs.find((entry) => entry.stage === 'wake_release_failed')
    assert.ok(warning, JSON.stringify(mock.logs))
    assert.deepEqual(warning, {
      event: 'run.stage',
      run_id: RUN_ID,
      event_id: 'event-harness-wake-0001',
      stage: 'wake_release_failed',
      reason: 'object storage unavailable',
      release_reason: 'object release unavailable',
    })
  } finally {
    mock.restore()
  }
})
