/**
 * A scheduled check with nothing to report sends no chat message.
 *
 * The saved task can ask the agent to speak only when something changed. The
 * model honours it by calling `finish_without_report` after the check: the loop
 * stops there with no answer text, the run lands as `succeeded` with `silent:
 * true`, and the backend stores no assistant message. The check itself (its tool
 * calls) still ran. An interactive chat turn never gets that tool: a chat message
 * always gets an answer.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { FINISH_WITHOUT_REPORT_TOOL } from '../src/pi/agent-tools.ts'
import {
  completionText,
  completionToolCall,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'

function offeredTools(body: string): string[] {
  const parsed = JSON.parse(body || '{}') as { tools?: Array<{ function?: { name?: string } }> }
  return (parsed.tools || []).map((entry) => String(entry.function?.name || ''))
}

test('a scheduled check that has nothing to report finishes silent after its check', async () => {
  const mock = installMockBackend({
    lane: 'background',
    runSource: 'cloudflare_cron',
    completions: [
      completionToolCall('call_check', 'list_devices', { limit: 5 }),
      completionToolCall('call_done', FINISH_WITHOUT_REPORT_TOOL, {}),
    ],
  })
  try {
    await runWake(mock.env)

    assert.ok(offeredTools(mock.completions[0]).includes(FINISH_WITHOUT_REPORT_TOOL), 'the scheduled turn is offered the tool')
    assert.equal(mock.completions.length, 2, 'no closing model request after the silent finish')
    assert.deepEqual(mock.toolCalls, ['list_devices'], 'the check ran before the agent decided there was nothing to report')

    assert.equal(mock.patches.length, 1)
    assert.deepEqual(mock.patches[0].body, { status: 'succeeded', silent: true, tool_loop_hit: false })

    assert.equal(
      mock.events.filter((event) => event.type === 'delta').length,
      0,
      'nothing streamed into the chat',
    )
    const final = mock.events.find((event) => event.type === 'message.final')
    assert.ok(final, 'the run still closes its stream')
    assert.equal(final.content, '', 'with no answer text')
    assert.ok(
      mock.events.some((event) => event.type === 'tool.result' && JSON.parse(event.content).name === FINISH_WITHOUT_REPORT_TOOL),
      'the silent decision is on the run timeline',
    )
    assert.equal(mock.events.some((event) => event.type === 'error'), false)
  } finally {
    mock.restore()
  }
})

test('a scheduled run with something to report answers normally and is not marked silent', async () => {
  const mock = installMockBackend({
    lane: 'background',
    runSource: 'cloudflare_cron',
    completions: [
      completionToolCall('call_check', 'list_devices', { limit: 5 }),
      completionText('Garage door went offline.'),
    ],
  })
  try {
    await runWake(mock.env)

    assert.equal(mock.patches.length, 1)
    const report = mock.patches[0].body
    assert.equal(report.status, 'succeeded')
    assert.equal(report.content, 'Garage door went offline.')
    assert.equal(Object.hasOwn(report, 'silent'), false, 'an ordinary report never carries the silent flag')
  } finally {
    mock.restore()
  }
})

test('an interactive chat turn is not offered the silent finish', async () => {
  const mock = installMockBackend({
    completions: [completionText('Still here.')],
  })
  try {
    await runWake(mock.env)

    assert.equal(
      offeredTools(mock.completions[0]).includes(FINISH_WITHOUT_REPORT_TOOL),
      false,
      'a chat message always gets an answer',
    )
    assert.equal(mock.patches[0].body.content, 'Still here.')
    assert.equal(Object.hasOwn(mock.patches[0].body, 'silent'), false)
  } finally {
    mock.restore()
  }
})

test('a continuation run is not offered the silent finish even though its message is labelled scheduled', async () => {
  // A continuation kickoff carries message source `scheduled` (so it gets the
  // scheduled prompt) while its own run source is `continuation`, which the
  // backend refuses as silent. Offering the tool would make the model spend the
  // run on a report the backend rejects.
  const mock = installMockBackend({
    lane: 'background',
    runSource: 'continuation',
    completions: [completionText('Deferred answer arrived.')],
  })
  try {
    await runWake(mock.env)

    assert.equal(
      offeredTools(mock.completions[0]).includes(FINISH_WITHOUT_REPORT_TOOL),
      false,
      'only cron/manual runs may finish silent',
    )
    assert.equal(mock.patches[0].body.content, 'Deferred answer arrived.')
    assert.equal(Object.hasOwn(mock.patches[0].body, 'silent'), false)
  } finally {
    mock.restore()
  }
})
