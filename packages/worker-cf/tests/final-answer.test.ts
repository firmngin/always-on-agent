/**
 * A turn that ends without a reply is a broken turn.
 *
 * When the step budget is spent, or one tool keeps failing, both engines owe the
 * owner one final answer: a tool-less model request carrying a short instruction
 * to summarize what it did, what failed and what it still needs. That text streams
 * like any other answer (delta + message.final) and becomes the run's content.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionText,
  completionToolCall,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'
import { FINAL_ANSWER_INSTRUCTION, MAX_CONSECUTIVE_TOOL_ERRORS } from '../src/runtime/turn.ts'

const FINAL = 'I listed the devices, but the turn stopped before I could finish.'

function lastRequest(completions: string[]): {
  tools?: unknown
  messages: Array<{ role: string, content: string }>
} {
  return JSON.parse(completions[completions.length - 1] || '{}')
}

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine}: a turn that spends MAX_STEPS still ends with a tool-less reply`, async () => {
    // MAX_STEPS is 8 in the harness: every allowed step asks for a tool, so the
    // guard ends the loop and the last completion is the closing answer.
    const completions = [
      ...Array.from({ length: 8 }, (_, index) =>
        completionToolCall(`call_steps_${index}`, 'list_devices', { limit: 5 })),
      completionText(FINAL),
    ]
    const mock = installMockBackend({ engine, completions })
    try {
      await runWake(mock.env)

      assert.equal(mock.toolCalls.length, 8, `${engine}: every allowed tool step ran`)
      assert.equal(mock.completions.length, 9, `${engine}: one tool-less closing request`)

      const closing = lastRequest(mock.completions)
      assert.equal(closing.tools, undefined, `${engine}: the closing request offers no tools`)
      assert.deepEqual(
        closing.messages[closing.messages.length - 1],
        { role: 'user', content: FINAL_ANSWER_INSTRUCTION },
        `${engine}: the model is told to write the closing summary`,
      )

      assert.equal(mock.patches.length, 1)
      assert.equal(mock.patches[0].body.status, 'succeeded')
      assert.equal(mock.patches[0].body.content, FINAL, `${engine}: the reply is the report content`)
      assert.equal(mock.patches[0].body.tool_loop_hit, true, `${engine}: the step guard still reports`)
      assert.equal(
        mock.events.find((event) => event.type === 'message.final')!.content,
        FINAL,
        `${engine}: the reply lands as message.final`,
      )
      assert.equal(
        mock.events.filter((event) => event.type === 'delta').map((event) => event.content).join(''),
        FINAL,
        `${engine}: the closing reply streams as delta`,
      )
    } finally {
      mock.restore()
    }
  })

  test(`${engine}: repeated failures of one tool stop the loop early for a closing reply`, async () => {
    const completions = [
      ...Array.from({ length: MAX_CONSECUTIVE_TOOL_ERRORS }, (_, index) =>
        completionToolCall(`call_fail_${index}`, 'list_devices', { limit: 5 })),
      completionText(FINAL),
    ]
    const mock = installMockBackend({ engine, completions, mcpToolError: 'backend unavailable' })
    try {
      await runWake(mock.env)

      assert.equal(
        mock.toolCalls.length,
        MAX_CONSECUTIVE_TOOL_ERRORS,
        `${engine}: the loop stops after ${MAX_CONSECUTIVE_TOOL_ERRORS} consecutive errors`,
      )
      const closing = lastRequest(mock.completions)
      assert.equal(closing.tools, undefined, `${engine}: the closing request offers no tools`)
      assert.deepEqual(
        closing.messages[closing.messages.length - 1],
        { role: 'user', content: FINAL_ANSWER_INSTRUCTION },
        `${engine}: the model is told to write the closing summary`,
      )
      assert.equal(mock.patches.length, 1)
      assert.equal(mock.patches[0].body.status, 'succeeded')
      assert.equal(mock.patches[0].body.content, FINAL, `${engine}: the reply is the report content`)
      assert.equal(mock.patches[0].body.tool_loop_hit, false, `${engine}: the step guard did not end this turn`)
      const result = mock.events.find((event) => event.type === 'message.final')
      assert.equal(result?.content, FINAL, `${engine}: the reply lands as message.final`)
    } finally {
      mock.restore()
    }
  })

  test(`${engine}: one tool failing three times with different errors still ends in a closing reply`, async () => {
    // The guard counts failures of the same tool, not identical error text: a
    // model that changes its wrong argument each step must not spin the budget away.
    const completions = [
      completionToolCall('call_diff_0', 'manage_agent_monitors', {
        action: 'create',
        monitor: { name: 'p', instruction: 'warn me', kind: 'threshold', operator: 'gt', value: '60' },
      }),
      completionToolCall('call_diff_1', 'manage_agent_monitors', {
        action: 'create',
        monitor: { name: 'p', instruction: 'warn me', kind: 'threshold', device_id: 'dev-1', operator: 'gt', value: '60' },
      }),
      completionToolCall('call_diff_2', 'manage_agent_monitors', {
        action: 'create',
        monitor: { name: 'p', instruction: 'warn me', kind: 'offline_reminder', device_id: 'dev-1', repeat_seconds: 30 },
      }),
      completionText(FINAL),
    ]
    const mock = installMockBackend({ engine, completions })
    try {
      await runWake(mock.env)

      const errors = mock.events
        .filter((event) => event.type === 'tool.result')
        .map((event) => (JSON.parse(event.content) as { error?: string }).error || '')
      assert.equal(errors.length, MAX_CONSECUTIVE_TOOL_ERRORS, `${engine}: the loop stops after three failures`)
      assert.equal(new Set(errors).size, MAX_CONSECUTIVE_TOOL_ERRORS, `${engine}: the three refusals are different errors`)
      assert.equal(mock.completions.length, MAX_CONSECUTIVE_TOOL_ERRORS + 1, `${engine}: one tool-less closing request`)
      const closing = lastRequest(mock.completions)
      assert.equal(closing.tools, undefined, `${engine}: the closing request offers no tools`)
      assert.deepEqual(
        closing.messages[closing.messages.length - 1],
        { role: 'user', content: FINAL_ANSWER_INSTRUCTION },
        `${engine}: the model is told to write the closing summary`,
      )
      assert.equal(mock.patches.length, 1)
      assert.equal(mock.patches[0].body.status, 'succeeded')
      assert.equal(mock.patches[0].body.content, FINAL, `${engine}: the reply is the report content`)
      assert.equal(mock.patches[0].body.tool_loop_hit, false, `${engine}: the step guard did not end this turn`)
    } finally {
      mock.restore()
    }
  })
}
