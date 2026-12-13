/**
 * The scheduler half of the self-hosted runner: the persisted shape, the
 * cadence, the catch-up window, the retry policy, and the exactly-once loop.
 *
 * Times are asserted against the table the SDK itself migrates
 * (`cf_agents_schedules`, `time` in unix seconds), because that row IS the
 * contract `syncSchedules` and `getRuntimeState` read back.
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Scheduler, type Schedule, type ScheduleCallback, type SchedulerOptions } from '../src/schedules.ts'
import { openDatabase, type D1DatabaseLike } from '../src/sqlite.ts'

const CALLBACK = 'enqueueDueRun'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The payload `durable/agent.ts` builds for `enqueueDueRun`. */
function payload(scheduleId: string): Record<string, unknown> {
  return {
    workspace_id: 'w-1',
    agent_id: 'a-1',
    schedule_id: scheduleId,
    schedule_name: `Schedule ${scheduleId}`,
  }
}

interface Harness {
  db: D1DatabaseLike
  scheduler: Scheduler
  fired: Array<{ payload: any, schedule: Schedule, at: number }>
  events: Array<Record<string, unknown>>
  errors: unknown[]
}

function harness(
  t: TestContext,
  options: Partial<Pick<SchedulerOptions, 'callbacks' | 'retry' | 'catchUpMaxMs'>> = {},
): Harness {
  const db = openDatabase(':memory:')
  const fired: Harness['fired'] = []
  const events: Array<Record<string, unknown>> = []
  const errors: unknown[] = []
  const scheduler = new Scheduler({
    db,
    callbacks: {
      [CALLBACK]: async (payload: any, schedule: Schedule) => { fired.push({ payload, schedule, at: Date.now() }) },
    },
    log: (event) => events.push(event),
    onError: (error) => errors.push(error),
    ...options,
  })
  t.after(async () => {
    await scheduler.shutdown()
    db.close()
  })
  return { db, scheduler, fired, events, errors }
}

/** Arms a row at an instant other than the one the API computed: a crash gap. */
async function forceTime(db: D1DatabaseLike, id: string, seconds: number): Promise<void> {
  await db.prepare('UPDATE cf_agents_schedules SET time = ?1 WHERE id = ?2').bind(seconds, id).run()
}

test('an idempotent set creates one row, not two', async (t) => {
  const { scheduler } = harness(t)
  const when = new Date(Date.now() + 60_000)

  // The replay `syncSchedules` does on every push: same signature, no new row.
  const first = await scheduler.set(when, CALLBACK, payload('s1'), { idempotent: true })
  const second = await scheduler.set(when, CALLBACK, payload('s1'), { idempotent: true })
  assert.equal(second.id, first.id)
  assert.equal((await scheduler.list()).length, 1)
  assert.deepEqual(await scheduler.list(), [first])

  // The SDK's own rule: a one-shot without `idempotent` does duplicate, a
  // recurring timing dedupes unless `idempotent: false` opts out.
  await scheduler.set(when, CALLBACK, payload('s2'), { idempotent: true })
  await scheduler.set(when, CALLBACK, payload('s2'))
  assert.equal((await scheduler.list()).length, 3)
  await scheduler.every(600, CALLBACK, payload('s3'))
  await scheduler.every(600, CALLBACK, payload('s3'))
  assert.equal((await scheduler.list()).length, 4)
})

test('every skips missed occurrences without backfilling and keeps its anchor', async (t) => {
  const { db, scheduler, fired } = harness(t)
  const interval = 60
  const created = await scheduler.every(interval, CALLBACK, payload('s1'), { idempotent: true })
  assert.equal(created.type, 'interval')
  assert.equal(created.intervalSeconds, interval)

  // The process was down for ten intervals and a bit. The row still holds the
  // occurrence that came due first, which is what the fired callback must see,
  // and the 7 extra seconds make any drift from the anchored cadence visible.
  const anchor = Math.floor(Date.now() / 1000) - interval * 10 - 7
  await forceTime(db, created.id, anchor)

  await scheduler.tick()
  assert.equal(fired.length, 1)
  assert.equal(fired[0].schedule.time, anchor)
  assert.equal(fired[0].payload.schedule_id, 's1')

  const [armed] = await scheduler.list()
  const nowSeconds = Math.floor(Date.now() / 1000)
  assert.ok(armed.time > nowSeconds, 're-armed into the future')
  assert.equal((armed.time - anchor) % interval, 0, 'cadence stays anchored to the previous occurrence')
  assert.ok(armed.time - interval <= nowSeconds, 'skipped the missed ones instead of backfilling')
  assert.ok(armed.time - nowSeconds <= interval, 'exactly the next occurrence, nothing else')
})

test('a stale row fires once inside the catch-up window and is skipped outside it', async (t) => {
  const { db, scheduler, fired, events } = harness(t)
  const nowSeconds = Math.floor(Date.now() / 1000)

  const inside = await scheduler.every(60, CALLBACK, payload('inside'), { idempotent: true })
  const outside = await scheduler.every(3600, CALLBACK, payload('outside'), { idempotent: true })
  // Five minutes late is recoverable; two hours late would run work nobody wants.
  await forceTime(db, inside.id, nowSeconds - 300)
  await forceTime(db, outside.id, nowSeconds - 2 * 3600)

  await scheduler.start()

  assert.deepEqual(fired.map((entry) => entry.payload.schedule_id), ['inside'])
  assert.equal(fired[0].schedule.time, nowSeconds - 300, 'the catch-up fires the occurrence, not now')

  const skipped = events.filter((event) => event.event === 'schedule.skipped')
  assert.equal(skipped.length, 1)
  assert.ok(Number(skipped[0].gap) >= 2 * 3600 * 1000, 'the gap is reported in milliseconds')

  // Neither row is lost, and neither is still due: the loop has nothing to catch up.
  const armed = await scheduler.list()
  assert.equal(armed.length, 2)
  for (const schedule of armed) assert.ok(schedule.time > nowSeconds)
  await scheduler.tick()
  assert.equal(fired.length, 1)
})

test('a throwing callback retries with backoff and keeps its schedule', async (t) => {
  const attempts: number[] = []
  const throwing: ScheduleCallback = async () => {
    attempts.push(Date.now())
    throw new Error('backend unavailable')
  }
  const { db, scheduler, errors } = harness(t, { callbacks: { [CALLBACK]: throwing } })

  const interval = 3600
  const created = await scheduler.every(interval, CALLBACK, payload('s1'), { idempotent: true })
  await forceTime(db, created.id, Math.floor(Date.now() / 1000) - 1)

  await scheduler.tick()

  // The Worker's declared policy: maxAttempts 3, baseDelayMs 250, maxDelayMs 4000.
  assert.equal(attempts.length, 3)
  assert.ok(attempts[1] - attempts[0] >= 240, `first backoff was ${attempts[1] - attempts[0]}ms`)
  assert.ok(attempts[2] - attempts[1] >= 490, `second backoff was ${attempts[2] - attempts[1]}ms`)
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof Error)
  assert.equal((errors[0] as Error).message, 'backend unavailable')

  // The failure never loses the schedule: it is armed for the next occurrence.
  const armed = await scheduler.list()
  assert.equal(armed.length, 1)
  assert.equal(armed[0].id, created.id)
  assert.ok(armed[0].time > Math.floor(Date.now() / 1000))
})

test('the loop fires at the armed instant, and shutdown stops it', async (t) => {
  const { scheduler, fired } = harness(t)
  await scheduler.start()

  // `time` is stored in whole seconds, so the next one is the exact target.
  const armedMs = (Math.floor(Date.now() / 1000) + 1) * 1000
  const created = await scheduler.set(new Date(armedMs), CALLBACK, payload('s1'), { idempotent: true })
  assert.equal(created.time * 1000, armedMs)

  await sleep(armedMs - Date.now() + 200)
  assert.equal(fired.length, 1, 'the timer fired the row without a manual tick')
  assert.ok(fired[0].at >= armedMs, 'never earlier than the armed instant')

  await scheduler.shutdown()
  assert.equal((await scheduler.list()).length, 0, 'the one-shot was consumed by its fire')

  const before = fired.length
  await scheduler.every(1, CALLBACK, payload('s2'))
  await sleep(1300)
  assert.equal(fired.length, before, 'nothing fires once the loop is stopped')
})

test('two racing passes fire an interval occurrence once', async (t) => {
  const { db, scheduler, fired } = harness(t)
  const created = await scheduler.every(60, CALLBACK, payload('s1'), { idempotent: true })
  await forceTime(db, created.id, Math.floor(Date.now() / 1000) - 1)

  await Promise.all([scheduler.tick(), scheduler.tick(), scheduler.tick()])

  assert.equal(fired.length, 1)
  assert.equal((await scheduler.list()).length, 1, 'one row, armed for its next occurrence')
})

test('two racing passes consume a one-shot row once', async (t) => {
  const { scheduler, fired } = harness(t)
  await scheduler.set(new Date(Date.now() - 1000), CALLBACK, payload('s1'), { idempotent: true })

  await Promise.all([scheduler.tick(), scheduler.tick()])

  assert.equal(fired.length, 1)
  assert.equal((await scheduler.list()).length, 0)
})
