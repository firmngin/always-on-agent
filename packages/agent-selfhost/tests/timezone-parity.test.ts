/**
 * The cron evaluator the runtime uses, checked against the parser it replaced.
 *
 * `cron-schedule` — the library the self-hosted Scheduler used until now, and
 * the one Cloudflare's SDK still uses — computes a next occurrence on the
 * PROCESS's local clock (`Date#getHours` and friends), not in UTC. On a container
 * with no `TZ` that is UTC and everything agreed; on a container with
 * `TZ=Asia/Jakarta` the same row fired seven hours early. That is the bug these
 * tests pin down, and it is why the runtime now evaluates cron itself:
 *
 *  - `nextCronOccurrenceMs(expr, zone, t)` is the authority, with `zone` explicit,
 *  - for the plain path the zone is `UTC`, so both hosts agree,
 *  - the equivalence check below uses the machine's own zone, which is what
 *    `cron-schedule` really implements, so the semantics (not the zone) are what
 *    is being compared.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCronExpression } from 'cron-schedule'

import { nextCronOccurrenceMs } from '../../worker-cf/src/runtime/timezone.ts'

const EXPRESSIONS = [
  '* * * * *',
  '*/5 * * * *',
  '0 * * * *',
  '30 2 * * *',
  '0 9 * * *',
  '0 9 * * 1-5',
  '0 0 1 * *',
  '0 0 1 1 *',
  '15 */6 1,15 * *',
  '0 0 29 2 *',
  '0 23 * * 0',
  '59 23 31 12 *',
]

const BASES = [
  Date.UTC(2026, 0, 15, 14, 30, 0),
  Date.UTC(2026, 2, 8, 6, 59, 0),
  Date.UTC(2026, 10, 1, 5, 30, 0),
  Date.UTC(2026, 6, 4, 23, 59, 59),
  Date.UTC(2024, 1, 28, 12, 0, 0),
]

/** What `cron-schedule` is evaluating in: this process's own zone. */
const PROCESS_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone

test('the evaluator reproduces cron-schedule semantics, on the clock that library reads', () => {
  for (const expression of EXPRESSIONS) {
    const cron = parseCronExpression(expression)
    for (const base of BASES) {
      assert.equal(
        nextCronOccurrenceMs(expression, PROCESS_ZONE, base),
        cron.getNextDate(new Date(base)).getTime(),
        `${expression} after ${new Date(base).toISOString()} in ${PROCESS_ZONE}`,
      )
    }
  }
})

test('consecutive occurrences stay in step with cron-schedule', () => {
  for (const expression of ['*/5 * * * *', '0 9 * * 1-5', '0 0 1 * *']) {
    const cron = parseCronExpression(expression)
    const start = Date.UTC(2026, 0, 1, 0, 0, 0)
    let mine = nextCronOccurrenceMs(expression, PROCESS_ZONE, start)
    let theirs = cron.getNextDate(new Date(start)).getTime()
    for (let step = 0; step < 200; step++) {
      assert.equal(mine, theirs, `${expression} step ${step}`)
      mine = nextCronOccurrenceMs(expression, PROCESS_ZONE, mine)
      theirs = cron.getNextDate(new Date(theirs)).getTime()
    }
  }
})

test('a cron row is evaluated in UTC whatever the machine claims to be', () => {
  const base = Date.UTC(2026, 0, 15, 0, 30)
  const utc = nextCronOccurrenceMs('0 8 * * *', 'UTC', base)
  assert.equal(utc, Date.UTC(2026, 0, 15, 8, 0))
  // The zone is an argument, never a machine setting: the same expression in an
  // owner's zone lands a whole offset away, which is exactly the drift reading
  // the process clock used to introduce on a container with `TZ` set.
  assert.equal(nextCronOccurrenceMs('0 8 * * *', 'Asia/Jakarta', base), utc - 7 * 3_600_000)
  assert.equal(nextCronOccurrenceMs('0 8 * * *', 'America/New_York', base), utc + 5 * 3_600_000)
})

test('a defaulted zone is UTC, so an owner who set none keeps UTC timing', () => {
  const base = Date.UTC(2026, 0, 15, 0, 30)
  assert.equal(nextCronOccurrenceMs('0 8 * * *', undefined, base), Date.UTC(2026, 0, 15, 8, 0))
  assert.equal(nextCronOccurrenceMs('0 8 * * *', '', base), Date.UTC(2026, 0, 15, 8, 0))
  assert.equal(nextCronOccurrenceMs('0 8 * * *', 'Not/AZone', base), Date.UTC(2026, 0, 15, 8, 0))
})
