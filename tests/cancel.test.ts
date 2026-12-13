import assert from 'node:assert/strict'
import test from 'node:test'
import { isCancelAcknowledgement, shouldCompleteWake } from '../src/runtime/turn.ts'
import { completionText, installMockBackend, runWake } from './support/worker-harness.ts'

// Owner-cancel regression group.
//
// Stop is a claim the Worker has to observe: the backend writes a terminal row
// and answers every later append-events batch with `{cancel:true}`. These cases
// pin the two halves that make it useful — the acknowledgement is recognised,
// and a cancelled turn stops instead of finishing as a failure the backend must
// reject.

test('an append-events acknowledgement reports the owner stop in either shape', () => {
  assert.equal(isCancelAcknowledgement({ data: { accepted: 0, cancel: true } }), true)
  assert.equal(isCancelAcknowledgement({ accepted: 3, cancel: false }), false)
  assert.equal(isCancelAcknowledgement({ data: { accepted: 2 } }), false)
  assert.equal(isCancelAcknowledgement(null), false)
  assert.equal(isCancelAcknowledgement({ data: { cancel: 'true' } }), false)
})

test('a cancelled turn closes the wake event instead of retrying dead work', () => {
  // The event must close: a pending report would wake a run the backend already
  // settled, and nothing was reported by design.
  assert.equal(shouldCompleteWake('cancelled'), true)
  assert.equal(shouldCompleteWake('delivered'), true)
  assert.equal(shouldCompleteWake('rejected'), false)
  assert.equal(shouldCompleteWake('ambiguous'), false)
})

test('a stop mid-answer ends the turn without an error report', async () => {
  const backend = installMockBackend({
    completions: [completionText('The first devices are ')],
    // message.start lands first; the first answer delta trips the cancel.
    cancelAfterEvents: 2,
  })
  let streamed = ''
  try {
    streamed = await runWake(backend.env)
  } finally {
    backend.restore()
  }

  // No terminal report: the backend already stored the cancel, and a failed
  // report would be rejected (409) and retried as if the work were unfinished.
  assert.deepEqual(backend.patches, [])
  // The turn stopped at the first delta instead of asking the model again.
  assert.equal(backend.completions.length, 1)
  // A cancelled turn is done: the wake stream closes with the run marker.
  assert.match(streamed, /"type":"complete"/)
  assert.doesNotMatch(streamed, /"type":"error"/)
})
