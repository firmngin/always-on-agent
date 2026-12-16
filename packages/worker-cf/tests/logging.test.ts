import assert from 'node:assert/strict'
import test from 'node:test'
import {
  THROTTLE_INTERVAL_MS,
  configureLogLevel,
  currentLogLevel,
  logAt,
  logDebug,
  logThrottled,
  resetLogStateForTests,
} from '../src/runtime/log.ts'

function captureLogs<T>(fn: () => T): { logs: Record<string, unknown>[]; result: T } {
  const originalLog = console.log
  const originalWarn = console.warn
  const originalError = console.error
  const logs: Record<string, unknown>[] = []
  console.log = (entry: unknown) => { logs.push(entry as Record<string, unknown>) }
  console.warn = (entry: unknown) => { logs.push({ level: 'warn', ...(entry as object) }) }
  console.error = (entry: unknown) => { logs.push({ level: 'error', ...(entry as object) }) }
  try {
    return { logs, result: fn() }
  } finally {
    console.log = originalLog
    console.warn = originalWarn
    console.error = originalError
  }
}

test('LOG_LEVEL defaults to info and filters debug chatter', () => {
  resetLogStateForTests()
  assert.equal(currentLogLevel(), 'info')
  const { logs } = captureLogs(() => {
    logDebug({ event: 'debug.line' })
    logAt('info', { event: 'info.line' })
    logAt('warn', { event: 'warn.line' })
    logAt('error', { event: 'error.line' })
  })
  assert.deepEqual(logs.map((entry) => entry.event), ['info.line', 'warn.line', 'error.line'])

  configureLogLevel({ LOG_LEVEL: 'debug' })
  assert.equal(currentLogLevel(), 'debug')
  const debugRun = captureLogs(() => {
    logDebug({ event: 'debug.line' })
    logAt('info', { event: 'info.line' })
  })
  assert.deepEqual(debugRun.logs.map((entry) => entry.event), ['debug.line', 'info.line'])

  configureLogLevel({ LOG_LEVEL: 'ERROR' })
  const errorRun = captureLogs(() => {
    logAt('info', { event: 'info.line' })
    logAt('warn', { event: 'warn.line' })
    logAt('error', { event: 'error.line' })
  })
  assert.deepEqual(errorRun.logs.map((entry) => entry.event), ['error.line'])

  configureLogLevel({ LOG_LEVEL: 'off' })
  const offRun = captureLogs(() => { logAt('error', { event: 'error.line' }) })
  assert.deepEqual(offRun.logs, [])

  // An unknown value falls back to the default instead of silencing logs.
  configureLogLevel({ LOG_LEVEL: 'verbose' })
  assert.equal(currentLogLevel(), 'info')
  resetLogStateForTests()
})

test('throttled warnings emit once per interval and report the suppressed count', () => {
  resetLogStateForTests()
  const start = 1_000_000
  const run = captureLogs(() => {
    const first = logThrottled('warn', 'repeated_key', { event: 'run.stage', stage: 'same_warning' }, { now: start })
    const second = logThrottled('warn', 'repeated_key', { event: 'run.stage', stage: 'same_warning' }, { now: start + 1_000 })
    const third = logThrottled('warn', 'repeated_key', { event: 'run.stage', stage: 'same_warning' }, { now: start + 2_000 })
    const next = logThrottled(
      'warn',
      'repeated_key',
      { event: 'run.stage', stage: 'same_warning' },
      { now: start + THROTTLE_INTERVAL_MS + 1 },
    )
    return { first, second, third, next }
  })
  assert.deepEqual(run.result, { first: true, second: false, third: false, next: true })
  assert.equal(run.logs.length, 2)
  assert.equal(run.logs[0].stage, 'same_warning')
  assert.equal(run.logs[0].repeated, undefined)
  assert.equal(run.logs[1].stage, 'same_warning')
  assert.equal(run.logs[1].repeated, 2)

  // Different keys are independent.
  const other = captureLogs(() => {
    logThrottled('error', 'other_key', { event: 'other' }, { now: start + 3_000 })
  })
  assert.equal(other.logs.length, 1)
  resetLogStateForTests()
})
