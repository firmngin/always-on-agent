/**
 * What the wake stream carries besides the answer text.
 *
 * The dashboard draws the turn it is watching from these events alone, so both
 * engines must report the same three things in the same shapes:
 *   - `thinking.start` / `thinking.stop` for the model's reasoning,
 *   - `tool.call` / `tool.result` for what it did,
 *   - one `usage` event per model answer, for tokens/second.
 * A provider that reports no reasoning or no token counts emits neither: an empty
 * or invented block is worse than a missing one.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionReasoningText,
  completionText,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'

const ANSWER = 'Both sensors are online.'
const REASONING = 'The device list is what answers this, so read it first.'

function eventTypes(events: Array<{ type: string }>): string[] {
  return events.map((event) => event.type)
}

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine}: the stream carries the reasoning block with its own duration`, async () => {
    const mock = installMockBackend({
      engine,
      completions: [completionReasoningText(REASONING, ANSWER, { prompt: 120, completion: 40 })],
    })
    try {
      await runWake(mock.env)

      const types = eventTypes(mock.events)
      assert.ok(types.includes('thinking.start'), `${engine}: reasoning opens`)
      assert.ok(types.includes('thinking.stop'), `${engine}: reasoning closes`)
      assert.ok(
        types.indexOf('thinking.start') < types.indexOf('thinking.stop'),
        `${engine}: the block closes after it opens`,
      )

      const stop = mock.events.find((event) => event.type === 'thinking.stop')!
      const payload = JSON.parse(stop.content) as { duration_ms?: number, content?: string }
      assert.equal(payload.content, REASONING, `${engine}: the reasoning text travels with the stop`)
      assert.equal(typeof payload.duration_ms, 'number', `${engine}: the block reports how long it ran`)

      // The block also fills in while the model reasons: without these, the
      // dashboard shows an empty "Thinking" row until the phase ends.
      const deltas = mock.events.filter((event) => event.type === 'thinking.delta')
      assert.ok(deltas.length >= 1, `${engine}: reasoning streams`)
      assert.equal(
        deltas.map((event) => event.content).join(''),
        REASONING,
        `${engine}: the deltas are the reasoning, and reading them in order rebuilds it`,
      )
      assert.ok(
        types.lastIndexOf('thinking.delta') < types.indexOf('thinking.stop'),
        `${engine}: the stop closes the block, so it comes last`,
      )

      // Reasoning is not answer text: the reply the owner reads stays clean.
      assert.equal(mock.events.find((event) => event.type === 'message.final')!.content, ANSWER)
      assert.equal(
        mock.events.filter((event) => event.type === 'delta').map((event) => event.content).join(''),
        ANSWER,
        `${engine}: only the answer streams as delta`,
      )
    } finally {
      mock.restore()
    }
  })

  test(`${engine}: the stream carries token counts and the generation window`, async () => {
    const mock = installMockBackend({
      engine,
      completions: [completionText(ANSWER)],
      claimUsage: { prompt: 900, completion: 45 },
    })
    try {
      await runWake(mock.env)

      const usageEvents = mock.events.filter((event) => event.type === 'usage')
      assert.equal(usageEvents.length, 1, `${engine}: one usage event for the one answer`)
      const usage = JSON.parse(usageEvents[0]!.content) as {
        prompt_tokens?: number
        completion_tokens?: number
        duration_ms?: number
      }
      // The provider's own counts, not an estimate made from the text.
      assert.equal(usage.prompt_tokens, 900)
      assert.equal(usage.completion_tokens, 45)
      assert.equal(typeof usage.duration_ms, 'number')
      assert.ok(Number(usage.duration_ms) >= 0)

      // It lands before the terminal report, so a live reader can divide during
      // the turn instead of only after it.
      const types = eventTypes(mock.events)
      assert.ok(types.indexOf('usage') < types.indexOf('message.final'))
    } finally {
      mock.restore()
    }
  })

  test(`${engine}: a provider that reports no counts emits no usage event`, async () => {
    const mock = installMockBackend({ engine, completions: [completionText(ANSWER)] })
    try {
      await runWake(mock.env)
      assert.deepEqual(
        mock.events.filter((event) => event.type === 'usage'),
        [],
        `${engine}: zeroed counts are not a measurement`,
      )
      assert.deepEqual(
        mock.events.filter((event) => event.type.startsWith('thinking')),
        [],
        `${engine}: a provider that does not reason has no reasoning block`,
      )
    } finally {
      mock.restore()
    }
  })
}
