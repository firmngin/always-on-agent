import assert from 'node:assert/strict'
import test from 'node:test'
import { UNANSWERED_TURN_TEXT } from '../src/pi/engine.ts'
import { completionText, installMockBackend, runWake } from './support/worker-harness.ts'

async function sent(history: Array<{ role: string, content: string }>, extra: Record<string, unknown> = {}) {
  const mock = installMockBackend({ history, completions: [completionText('Hello')], ...extra })
  try {
    await runWake(mock.env)
    return JSON.parse(mock.completions[0]).messages.map((m: any) => ({
      role: m.role, text: typeof m.content === 'string' ? m.content : m.content.map((part: any) => part.text).join(''),
    }))
  } finally { mock.restore() }
}

test('a stored message nobody answered is closed before the new one', async () => {
  const messages = await sent([{ role: 'user', content: 'turn off the pump' }])
  assert.deepEqual(messages.slice(1, 3), [
    { role: 'user', text: 'turn off the pump' },
    { role: 'assistant', text: UNANSWERED_TURN_TEXT },
  ])
  assert.equal(messages[3].role, 'user')
})

test('an answered thread and a new thread are sent as they are', async () => {
  for (const history of [[], [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]]) {
    assert.ok(!JSON.stringify(await sent(history)).includes('No reply was sent'))
  }
})

test('a scheduled run does not close the owner\'s message', async () => {
  const messages = await sent([{ role: 'user', content: 'pending' }], { lane: 'background' })
  assert.ok(!JSON.stringify(messages).includes('No reply was sent'))
})
