/**
 * The single-writer contract, as units rather than timing tests.
 *
 * A timing test here would be a flaky lie: `node:sqlite` is synchronous, so a
 * contended `BEGIN IMMEDIATE` blocks the event loop and nothing in the same
 * process can release the lock. What is worth pinning is that a lock lost to
 * another PROCESS is recognised and named, and that the message says what to do.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { busyExplanation, DEFAULT_BUSY_TIMEOUT_MS, isBusyError } from '../src/sqlite.ts'

test('SQLITE_BUSY and SQLITE_LOCKED are recognised by code and by message', () => {
  assert.equal(isBusyError({ errcode: 5 }), true)
  assert.equal(isBusyError({ errcode: 6 }), true)
  assert.equal(isBusyError({ message: 'database is locked' }), true)
  assert.equal(isBusyError({ message: 'SQLITE_BUSY: database is locked' }), true)
  assert.equal(isBusyError({ message: 'no such table: nope' }), false)
  assert.equal(isBusyError(null), false)
  assert.equal(isBusyError(new Error('boom')), false)
})

test('the busy message names the knob and the escalation path', () => {
  const named = busyExplanation(DEFAULT_BUSY_TIMEOUT_MS)
  assert.match(named, /11500|5000/)
  assert.match(named, /SQLITE_BUSY_TIMEOUT_MS/)
  assert.match(named, /docs\/self-host\.md/)
})

test('the default waits five seconds, which is the documented value', () => {
  assert.equal(DEFAULT_BUSY_TIMEOUT_MS, 5000)
  assert.doesNotMatch(busyExplanation(), /after|undefined|NaN/)
})
