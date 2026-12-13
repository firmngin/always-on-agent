import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cleanConversationTitle,
  shouldNameConversation,
  titleInput,
} from '../src/runtime/title.ts'
import { BACKGROUND_LANE, INTERACTIVE_LANE } from '../src/runtime/turn.ts'

// Thread naming contract: the first turn of a chat thread may name it, nothing
// else may. The backend re-checks this, but a wrong local decision would spend a
// model call on every turn of the thread.

test('only a new interactive thread is named', () => {
  assert.equal(shouldNameConversation({ history: [], lane: INTERACTIVE_LANE }), true)
  assert.equal(shouldNameConversation({ history: [], lane: undefined }), true)
})

test('a thread with earlier turns keeps its title', () => {
  assert.equal(shouldNameConversation({
    history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
    lane: INTERACTIVE_LANE,
  }), false)
})

test('background turns are never named even when they start a thread', () => {
  // Scheduled/analysis runs land in a system thread with its own label; naming
  // them with the model would overwrite that label on every scheduled run.
  assert.equal(shouldNameConversation({ history: [], lane: BACKGROUND_LANE }), false)
})

test('a claim without history is left alone', () => {
  // An older backend cannot prove this is the first turn, so the automatic
  // title stays instead of spending a model call on a guess.
  assert.equal(shouldNameConversation({ lane: INTERACTIVE_LANE }), false)
  assert.equal(shouldNameConversation({ history: null, lane: INTERACTIVE_LANE }), false)
})

test('the naming input is bounded and collapsed', () => {
  const long = `  check\n\n the   pump ${'x'.repeat(2000)}`
  const input = titleInput(long)
  assert.equal(input.startsWith('check the pump xxx'), true)
  assert.equal(input.includes('\n'), false)
  assert.equal(input.length, 600)
})

test('model output is reduced to a usable label', () => {
  assert.equal(cleanConversationTitle('Pump Station Check'), 'Pump Station Check')
  assert.equal(cleanConversationTitle('"Pump Station Check"'), 'Pump Station Check')
  assert.equal(cleanConversationTitle('**Pump Station Check**'), 'Pump Station Check')
  assert.equal(cleanConversationTitle('Title: Pump check.'), 'Pump check')
  // Goal-oriented prompts often label their own answer; the label is not the title.
  assert.equal(cleanConversationTitle('Goal: Restore the pump feed'), 'Restore the pump feed')
  assert.equal(cleanConversationTitle('Tujuan: Pulihkan data pompa'), 'Pulihkan data pompa')
  assert.equal(cleanConversationTitle('# Pump check\n\nExplanation follows'), 'Pump check')
  // No placeholder: an unusable answer leaves the automatic title in place.
  assert.equal(cleanConversationTitle(''), '')
  assert.equal(cleanConversationTitle('   \n  '), '')
  assert.equal(cleanConversationTitle('""'), '')
})

test('a long title is cut at a word boundary inside the label budget', () => {
  const title = cleanConversationTitle(
    'sensor calibration report for the north pumping station with weekly totals and anomalies',
  )
  assert.equal(title.split(' ').length <= 8, true)
  assert.equal(title.length <= 60, true)
  assert.equal(/\s$/.test(title), false)
  assert.equal(/-$/.test(title), false)
})
