/**
 * The evidence ledger is the gate that keeps an `external_tool` observation to a
 * value this run actually read. Two ways it can fail, and both are silent:
 *
 *   - too loose: a value the run never read is accepted, because it happens to
 *     appear somewhere in the result (a date, an id, another field);
 *   - too tight: a value the run did read is refused, because collecting it
 *     depended on how the result happened to be shaped or truncated.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolEvidenceLedger, TOOL_EVIDENCE_TEXT } from '../src/runtime/tool-evidence.ts'

function ledgerWith(...results: Array<[string, 'success' | 'failure', unknown]>): ToolEvidenceLedger {
  const ledger = new ToolEvidenceLedger()
  for (const [tool, outcome, text] of results) ledger.record(tool, outcome, text)
  return ledger
}

test('a value is refused when only an unrelated part of the result contains it', () => {
  const ledger = ledgerWith(['vendor_status', 'success', '{"status":"degraded","checked_at":"2026-12-13T09:00:00Z"}'])

  // "12" appears inside the timestamp, and the partial number "degrad" is not a value.
  assert.equal(ledger.confirms('vendor_status', '12'), false)
  assert.equal(ledger.confirms('vendor_status', '2026'), false)
  assert.equal(ledger.confirms('vendor_status', 'degrad'), false)
  assert.equal(ledger.confirms('vendor_status', 'critical'), false)
  // The value the result actually carries is still accepted.
  assert.equal(ledger.confirms('vendor_status', 'degraded'), true)
  assert.equal(ledger.confirms('vendor_status', '2026-12-13T09:00:00Z'), true)
})

test('a number is matched exactly, never as a piece of another number', () => {
  const ledger = ledgerWith(['readings', 'success', '{"hours":40,"ratio":12.4,"count":123}'])

  assert.equal(ledger.confirms('readings', '40'), true)
  assert.equal(ledger.confirms('readings', '12.4'), true)
  assert.equal(ledger.confirms('readings', '4'), false)
  assert.equal(ledger.confirms('readings', '12'), false)
  assert.equal(ledger.confirms('readings', '1234'), false)
})

test('only a successful result of the named tool can vouch for a value', () => {
  const ledger = ledgerWith(
    ['vendor_other', 'success', '{"status":"degraded"}'],
    ['vendor_status', 'failure', 'request timed out after 10s'],
  )

  assert.equal(ledger.confirms('vendor_status', 'degraded'), false)
  assert.equal(ledger.confirms('vendor_other', 'degraded'), true)
  // A gap is evidence of an attempt, not of a value.
  assert.equal(ledger.attempted('vendor_status'), true)
  assert.equal(ledger.confirms('vendor_status', '10s'), false)
})

test('a long result is quotable even though its text is truncated', () => {
  // MCP puts a whole payload in one string, and real payloads pass the kept-text
  // cap. Truncation must not be what decides whether a reading can be reported.
  const payload = JSON.stringify({ status: 'degraded', rows: Array.from({ length: 400 }, (_, i) => ({ i, v: 'x'.repeat(12) })) })
  assert.ok(payload.length > TOOL_EVIDENCE_TEXT, 'the fixture has to exceed the kept-text cap')

  const ledger = ledgerWith(['vendor_status', 'success', payload])
  assert.equal(ledger.confirms('vendor_status', 'degraded'), true)
  // The late rows are past the cap, so their numbers are not evidence.
  assert.equal(ledger.confirms('vendor_status', '399'), false)
})

test('a payload wrapped in a text field is walked, not scanned', () => {
  const inner = JSON.stringify({ state: 'degraded', hours: 40 })
  const ledger = ledgerWith(['vendor_status', 'success', JSON.stringify({ content: [{ type: 'text', text: inner }] })])

  assert.equal(ledger.confirms('vendor_status', 'degraded'), true)
  assert.equal(ledger.confirms('vendor_status', '40'), true)
  assert.equal(ledger.confirms('vendor_status', '4'), false)
})

test('a result that is not JSON is matched by whole words', () => {
  const ledger = ledgerWith(['vendor_status', 'success', 'Status is degraded, as of 2026-12-13.'])

  assert.equal(ledger.confirms('vendor_status', 'degraded'), true)
  assert.equal(ledger.confirms('vendor_status', 'Status is degraded'), true)
  assert.equal(ledger.confirms('vendor_status', '12'), false)
  assert.equal(ledger.confirms('vendor_status', 'degrade'), false)
})

test('an empty value or tool never confirms', () => {
  const ledger = ledgerWith(['vendor_status', 'success', '{"status":"degraded"}'])

  assert.equal(ledger.confirms('vendor_status', '   '), false)
  assert.equal(ledger.confirms('   ', 'degraded'), false)
})
