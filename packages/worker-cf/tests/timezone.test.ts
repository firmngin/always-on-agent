/**
 * The owner's clock: zone math, DST, and the cron instant a schedule fires at.
 *
 * Every case here is a fact about a real timezone on a real date, so the
 * assertions are instants (`Date.UTC(...)`) rather than rendered strings
 * wherever the instant is what the scheduler needs.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  formatZoned,
  isTimeZone,
  nextCronOccurrenceMs,
  normalizeTimeZone,
  parseCron,
  promptClock,
  wallClockAt,
  zoneOffsetText,
} from '../src/runtime/timezone.ts'

/** US DST 2026: forward on Sunday 8 March, back on Sunday 1 November. */
const NEW_YORK = 'America/New_York'
const JAKARTA = 'Asia/Jakarta'

test('a zone is believed only when the platform knows it', () => {
  assert.equal(normalizeTimeZone(JAKARTA), JAKARTA)
  assert.equal(normalizeTimeZone(' America/New_York '), NEW_YORK)
  assert.equal(normalizeTimeZone('Mars/Olympus'), 'UTC')
  // A fixed offset is not an IANA location: accepting it would silently peg the
  // owner to one side of their own DST change.
  assert.equal(normalizeTimeZone('+07:00'), 'UTC')
  assert.equal(normalizeTimeZone(''), 'UTC')
  assert.equal(normalizeTimeZone(undefined), 'UTC')
  assert.equal(normalizeTimeZone(42), 'UTC')
  assert.equal(isTimeZone('Europe/London'), true)
  assert.equal(isTimeZone('GMT+7'), false)
})

test('an instant renders on the owner clock, offset included and zone named', () => {
  const instant = Date.UTC(2026, 0, 15, 14, 30)
  assert.equal(formatZoned(instant, NEW_YORK), '2026-01-15T09:30:00-05:00[America/New_York]')
  assert.equal(formatZoned(instant, JAKARTA), '2026-01-15T21:30:00+07:00[Asia/Jakarta]')
  assert.equal(formatZoned(instant, 'UTC'), '2026-01-15T14:30:00+00:00[UTC]')
  // A zone that does not exist renders in UTC and says UTC, never the host's zone.
  assert.equal(formatZoned(instant, 'Nowhere/Special'), '2026-01-15T14:30:00+00:00[UTC]')
  assert.equal(zoneOffsetText(instant, NEW_YORK), '-05:00')
  assert.equal(zoneOffsetText(Date.UTC(2026, 6, 1, 0, 0), NEW_YORK), '-04:00')
})

test('the wall clock follows the zone, including the weekday', () => {
  const wall = wallClockAt(Date.UTC(2026, 0, 15, 14, 30), JAKARTA)
  assert.deepEqual(
    { year: wall.year, month: wall.month, day: wall.day, hour: wall.hour, weekday: wall.weekday },
    { year: 2026, month: 1, day: 15, hour: 21, weekday: 4 },
  )
})

test('a daily local time holds through spring forward', () => {
  // 07:00 in New York on 7 March, the day before the change.
  const after = Date.UTC(2026, 2, 7, 12, 0)
  const first = nextCronOccurrenceMs('0 9 * * *', NEW_YORK, after)
  assert.equal(first, Date.UTC(2026, 2, 7, 14, 0), '09:00 EST is 14:00Z')
  const second = nextCronOccurrenceMs('0 9 * * *', NEW_YORK, first)
  // 09:00 EDT is 13:00Z: still 09:00 on the owner's clock, 23 hours later.
  assert.equal(second, Date.UTC(2026, 2, 8, 13, 0))
  assert.equal(wallClockAt(second, NEW_YORK).hour, 9)
})

test('a daily local time holds through fall back', () => {
  const first = nextCronOccurrenceMs('0 9 * * *', NEW_YORK, Date.UTC(2026, 9, 30, 14, 0))
  assert.equal(first, Date.UTC(2026, 9, 31, 13, 0), '09:00 EDT on 31 October is 13:00Z')
  const second = nextCronOccurrenceMs('0 9 * * *', NEW_YORK, first)
  assert.equal(second, Date.UTC(2026, 10, 1, 14, 0), '09:00 EST on 1 November is 14:00Z')
  assert.equal(wallClockAt(second, NEW_YORK).hour, 9)
})

test('a wall-clock time the spring change skips does not run at all', () => {
  // 02:30 on 8 March 2026 does not exist in New York, so the next occurrence is
  // the next day's, exactly as cron behaves — not 03:30 and not 01:30.
  const next = nextCronOccurrenceMs('30 2 * * *', NEW_YORK, Date.UTC(2026, 2, 7, 12, 0))
  assert.equal(next, Date.UTC(2026, 2, 9, 6, 30))
  assert.equal(wallClockAt(next, NEW_YORK).hour, 2)
  assert.equal(wallClockAt(next, NEW_YORK).minute, 30)
})

test('a wall-clock time that happens twice fires once, at the earlier instant', () => {
  // 01:30 on 1 November 2026 happens at 05:30Z (EDT) and 06:30Z (EST).
  const first = nextCronOccurrenceMs('30 1 * * *', NEW_YORK, Date.UTC(2026, 9, 31, 12, 0))
  assert.equal(first, Date.UTC(2026, 10, 1, 5, 30))
  // The repeat is not a second occurrence: the day after is next.
  const second = nextCronOccurrenceMs('30 1 * * *', NEW_YORK, first)
  assert.equal(second, Date.UTC(2026, 10, 2, 6, 30))
})

test('a zone without DST keeps one fixed offset', () => {
  const after = Date.UTC(2026, 0, 15, 0, 0)
  const next = nextCronOccurrenceMs('0 8 * * *', JAKARTA, after)
  assert.equal(next, Date.UTC(2026, 0, 15, 1, 0), '08:00 in Jakarta is 01:00Z')
  assert.equal(nextCronOccurrenceMs('0 8 * * *', JAKARTA, next), Date.UTC(2026, 0, 16, 1, 0))
})

test('the same expression in UTC and in a zone name different instants', () => {
  const after = Date.UTC(2026, 0, 15, 0, 30)
  assert.equal(nextCronOccurrenceMs('0 8 * * *', 'UTC', after), Date.UTC(2026, 0, 15, 8, 0))
  assert.equal(nextCronOccurrenceMs('0 8 * * *', JAKARTA, after), Date.UTC(2026, 0, 15, 1, 0))
})

test('the cron dialect matches the backend: colours, lists, ranges, steps', () => {
  const fields = parseCron('*/15 9-17 1,15 * 1-5')
  assert.deepEqual(fields.minutes, [0, 15, 30, 45])
  assert.deepEqual(fields.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17])
  assert.deepEqual(fields.days, [1, 15])
  assert.deepEqual(fields.weekdays, [1, 2, 3, 4, 5])
  // 7 and 0 are Sunday.
  assert.deepEqual(parseCron('0 0 * * 7').weekdays, [0])
  assert.deepEqual(parseCron('0 0 * * 0').weekdays, [0])
  assert.deepEqual(parseCron('0 0 * * *').weekdays, [0, 1, 2, 3, 4, 5, 6])
  assert.throws(() => parseCron('0 0 * *'), /exactly five fields/)
  assert.throws(() => parseCron('0 0 * * 8'), /outside 0-7/)
  assert.throws(() => parseCron('60 * * * *'), /outside 0-59/)
  assert.throws(() => parseCron('* * * * mon'), /not numeric/)
})

test('a restricted day of month or day of week means either, as cron does', () => {
  // The 1st of the month OR a Monday. 2026-06-01 is a Monday, so use a month
  // whose 1st is not: 2026-07-01 is a Wednesday.
  const firstOfJuly = nextCronOccurrenceMs('0 0 1 7 1', 'UTC', Date.UTC(2026, 5, 30, 12, 0))
  assert.equal(firstOfJuly, Date.UTC(2026, 6, 1, 0, 0), 'the 1st of July matches day-of-month')
  // 2026-07-06 is the first Monday after that.
  assert.equal(nextCronOccurrenceMs('0 0 1 7 1', 'UTC', firstOfJuly), Date.UTC(2026, 6, 6, 0, 0))
})

test('the clock the model reads names the zone and states the fallback', () => {
  const now = Date.UTC(2026, 0, 15, 14, 30)
  const jakarta = promptClock(now, JAKARTA)
  assert.match(jakarta, /2026-01-15T21:30:00\+07:00\[Asia\/Jakarta\]/)
  assert.match(jakarta, /UTC 2026-01-15T14:30:00\.000Z/)
  assert.match(jakarta, /Thursday/)
  assert.match(jakarta, /owner's timezone is Asia\/Jakarta/)
  assert.doesNotMatch(jakarta, /not an IANA location/)

  const fallback = promptClock(now, '')
  assert.match(fallback, /owner's timezone is UTC/)
  assert.match(fallback, /no usable timezone/)

  const bogus = promptClock(now, 'GMT+7')
  assert.match(bogus, /"GMT\+7" is not an IANA location/)
  // Storage and wire values stay UTC, and the prompt says so.
  assert.match(bogus, /stay UTC ISO-8601/)
})
