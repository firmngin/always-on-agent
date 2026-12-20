/**
 * A schedule authored on the owner's clock, through the object core both hosts
 * run: the instant it is armed at, the row that keeps the recurrence, and the
 * successor that is armed when the occurrence fires or is skipped.
 *
 * The host here is a stand-in for `ctx.storage` + the platform Scheduler, so the
 * assertions are about what the core asks for — which is exactly the part that
 * must be identical on Cloudflare and on Node. `object-core.ts` never reads the
 * machine's zone, so these instants are the same on both.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  WorkspaceAgentObject,
  type DesiredSchedule,
  type DueRunPayload,
  type ObjectSchedule,
  type ObjectScheduler,
  type ObjectStore,
  type ObjectTxn,
  type WorkspaceAgentObjectHost,
} from '../../worker-cf/src/durable/object-core.ts'
import { nextCronOccurrenceMs } from '../../worker-cf/src/runtime/timezone.ts'

const WORKSPACE = '3f2f1c1a-1111-4111-8111-aaaaaaaaaaaa'
const AGENT = '5b4b3c3d-3333-4333-8333-cccccccccccc'
const NAME = `w:${WORKSPACE}:a:${AGENT}`

/** `ctx.storage`, in memory: the core only needs get/put/transaction. */
class MemoryStore implements ObjectStore {
  readonly values = new Map<string, unknown>()

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value)
  }

  async transaction<T>(fn: (txn: ObjectTxn) => Promise<T>): Promise<T> {
    return await fn({
      get: (key) => this.get(key),
      put: (key, value) => this.put(key, value),
      delete: async (key) => this.values.delete(key),
    })
  }
}

/** The platform Scheduler, keeping the rows and the options it was asked for. */
class MemoryScheduler implements ObjectScheduler {
  readonly rows: Array<ObjectSchedule & { idempotent?: boolean }> = []
  #next = 0

  async list(): Promise<ObjectSchedule[]> {
    return this.rows.map((row) => ({ ...row }))
  }

  async set(when: Date | number | string, callback: string, payload: Record<string, unknown>, options?: { idempotent?: boolean }): Promise<unknown> {
    if (typeof when === 'string') {
      return await this.#insert({ callback, payload, type: 'cron', cron: when, time: 0 }, options)
    }
    const instant = when instanceof Date ? when.getTime() : Date.now() + when * 1000
    return await this.#insert({ callback, payload, type: 'scheduled', time: Math.floor(instant / 1000) }, options)
  }

  async every(intervalSeconds: number, callback: string, payload: Record<string, unknown>, options?: { idempotent?: boolean }): Promise<unknown> {
    return await this.#insert({ callback, payload, type: 'interval', intervalSeconds, time: 0 }, options)
  }

  async cancel(id: string): Promise<boolean> {
    const index = this.rows.findIndex((row) => row.id === id)
    if (index === -1) return false
    this.rows.splice(index, 1)
    return true
  }

  async #insert(row: Omit<ObjectSchedule, 'id'> & Record<string, unknown>, options?: { idempotent?: boolean }): Promise<unknown> {
    const payloadJson = JSON.stringify(row.payload)
    if (options?.idempotent) {
      const existing = this.rows.find((candidate) =>
        candidate.callback === row.callback
        && candidate.type === row.type
        && JSON.stringify(candidate.payload) === payloadJson
        && candidate.time === row.time)
      if (existing) return existing
    }
    const created = { ...row, id: `row-${++this.#next}`, idempotent: options?.idempotent } as ObjectSchedule & { idempotent?: boolean }
    this.rows.push(created)
    return created
  }
}

interface Fixture {
  core: WorkspaceAgentObject
  scheduler: MemoryScheduler
  storage: MemoryStore
  posts: Array<{ path: string, body: any }>
}

/** A core wired to the two fakes, with a clock the test controls. */
function core(
  fixtureNow: () => number = () => Date.now(),
  fetchJson?: WorkspaceAgentObjectHost['fetchJson'],
): Fixture {
  const scheduler = new MemoryScheduler()
  const storage = new MemoryStore()
  const posts: Fixture['posts'] = []
  const host: WorkspaceAgentObjectHost = {
    storage,
    scheduler,
    start: async () => {},
    name: () => NAME,
    fetchJson: fetchJson ?? (async (_method, path, body) => {
      posts.push({ path, body })
      return { ok: true, status: 200, body: { data: { run_id: 'run-1' } } }
    }),
    now: fixtureNow,
  }
  return { core: new WorkspaceAgentObject(host), scheduler, storage, posts }
}

function occurrenceFixture(scheduleID = 'sched-watermark') {
  const payload = {
    workspace_id: WORKSPACE,
    agent_id: AGENT,
    schedule_id: scheduleID,
    schedule_name: `Schedule ${scheduleID}`,
  }
  return { payload, row: (time: number): ObjectSchedule => ({
    id: `row-${scheduleID}`,
    callback: 'enqueueDueRun',
    payload,
    type: 'interval',
    intervalSeconds: 60,
    time,
  }) }
}

const JAKARTA_CRON: DesiredSchedule = {
  schedule_id: 'sched-zone',
  name: 'morning report',
  kind: 'cron',
  cron: '0 9 * * *',
  timezone: 'Asia/Jakarta',
  enabled: true,
  desired_version: 1,
}

test('a zone cron is armed at the owner\'s 09:00, as one dated occurrence', async () => {
  // 2026-01-15T02:00Z is 09:00 in Jakarta; the object arms the NEXT one.
  const now = Date.UTC(2026, 0, 15, 4, 0)
  const { core: object, scheduler } = core(() => now)

  const result = await object.syncSchedules([JAKARTA_CRON])
  assert.equal(result.created, 1)
  assert.equal(scheduler.rows.length, 1)

  const row = scheduler.rows[0]
  assert.equal(row.type, 'scheduled', 'not a platform cron: the zone instant is the object\'s to compute')
  assert.equal(row.time, Math.floor(nextCronOccurrenceMs('0 9 * * *', 'Asia/Jakarta', now) / 1000))
  // 09:00 in Jakarta is 02:00Z the next day.
  assert.equal(row.time, Math.floor(Date.UTC(2026, 0, 16, 2, 0) / 1000))
  // The recurrence travels with the row, so the successor can be armed from it.
  assert.equal((row.payload as DueRunPayload).cron, '0 9 * * *')
  assert.equal((row.payload as DueRunPayload).timezone, 'Asia/Jakarta')
  assert.equal((row.payload as DueRunPayload).schedule_id, 'sched-zone')
})

test('a UTC cron is still armed as a platform cron, exactly as before', async () => {
  const { core: object, scheduler } = core(() => Date.UTC(2026, 0, 15, 4, 0))
  await object.syncSchedules([{ ...JAKARTA_CRON, timezone: undefined, cron: '0 9 * * *' }])
  assert.equal(scheduler.rows.length, 1)
  assert.equal(scheduler.rows[0].type, 'cron')
  assert.equal(scheduler.rows[0].cron, '0 9 * * *')
})

test('the plain cron path is unchanged: type cron, expression kept', async () => {
  const { core: object, scheduler } = core(() => Date.UTC(2026, 0, 15, 4, 0))
  await object.syncSchedules([{ ...JAKARTA_CRON, timezone: 'UTC' }])
  assert.equal(scheduler.rows.length, 1)
  assert.equal(scheduler.rows[0].type, 'cron')
  assert.equal(scheduler.rows[0].cron, '0 9 * * *')
  assert.equal((scheduler.rows[0].payload as DueRunPayload).cron, undefined)
})

test('a repeated sync does not cancel and re-create the zone occurrence', async () => {
  const now = Date.UTC(2026, 0, 15, 4, 0)
  const { core: object, scheduler, posts } = core(() => now)
  await object.syncSchedules([JAKARTA_CRON])
  const armed = scheduler.rows.map((row) => row.id)

  const second = await object.syncSchedules([JAKARTA_CRON], 9)
  assert.equal(second.unchanged, 1)
  assert.equal(second.created, 0)
  assert.equal(second.cancelled, 0)
  assert.deepEqual(scheduler.rows.map((row) => row.id), armed, 'the pending occurrence survived the push')
  assert.deepEqual(posts, [])
})

test('firing the occurrence enqueues it and arms the next one', async () => {
  let now = Date.UTC(2026, 0, 15, 4, 0)
  const { core: object, scheduler, posts } = core(() => now)
  await object.syncSchedules([JAKARTA_CRON])
  const row = scheduler.rows[0]

  // The occurrence came due: the loop fires it at its own instant.
  now = Number(row.time) * 1000
  await object.enqueueDueRun(row.payload as DueRunPayload, row)

  // The enqueue is the same call a UTC schedule makes.
  assert.deepEqual(posts, [{
    path: `/agents/${AGENT}/scheduled-runs`,
    body: { schedule_id: 'sched-zone', occurrence_at: new Date(Math.floor(Date.UTC(2026, 0, 16, 2, 0))).toISOString() },
  }])
  // ... and the successor is armed at the next 09:00 in Jakarta, from the
  // occurrence that fired — so a late fire does not drift the owner's time.
  assert.equal(scheduler.rows.length, 2)
  const next = scheduler.rows[1]
  assert.equal(next.time, Math.floor(Date.UTC(2026, 0, 17, 2, 0) / 1000))
  assert.equal((next.payload as DueRunPayload).cron, '0 9 * * *')
  assert.deepEqual((next.payload as DueRunPayload).schedule_id, 'sched-zone')
})

test('a retried fire does not arm a second successor', async () => {
  const now = Date.UTC(2026, 0, 15, 4, 0)
  const { core: object, scheduler } = core(() => now)
  await object.syncSchedules([JAKARTA_CRON])
  const row = scheduler.rows[0]

  await object.enqueueDueRun(row.payload as DueRunPayload, row)
  await object.enqueueDueRun(row.payload as DueRunPayload, row)
  assert.equal(scheduler.rows.length, 2, 'the arm is idempotent, so a retry collapses onto it')
})

test('a skipped occurrence still arms its successor', async () => {
  // The self-host loop skips an occurrence that came due while the process was
  // down for longer than the catch-up window. The row is consumed by then, so
  // without this the schedule would simply stop existing.
  const now = Date.UTC(2026, 0, 20, 4, 0)
  const { core: object, scheduler, posts } = core(() => now)
  await object.syncSchedules([JAKARTA_CRON])
  const row = scheduler.rows[0]

  await object.rearmOccurrence(row.payload as DueRunPayload, row)
  assert.equal(posts.length, 0, 'a skipped occurrence sends nothing')
  assert.equal(scheduler.rows.length, 2)
  assert.ok((scheduler.rows[1].time ?? 0) > Math.floor(now / 1000))
})

test('an interval carries no recurrence payload, so no successor is armed', async () => {
  const { core: object, scheduler } = core(() => Date.UTC(2026, 0, 15, 4, 0))
  await object.syncSchedules([{ ...JAKARTA_CRON, kind: 'interval', interval_seconds: 600, cron: undefined }])
  const row = scheduler.rows[0]
  await object.enqueueDueRun(row.payload as DueRunPayload, row)
  assert.equal(scheduler.rows.length, 1, 'the platform holds the recurrence; nothing to re-arm')
})

test('an owner with no timezone keeps UTC timing, on both hosts', async () => {
  const now = Date.UTC(2026, 0, 15, 4, 0)
  const { core: object, scheduler } = core(() => now)
  await object.syncSchedules([{ ...JAKARTA_CRON, timezone: undefined }])
  assert.equal(scheduler.rows[0].type, 'cron')
  assert.equal(scheduler.rows[0].cron, '0 9 * * *')
})

test('a replayed or stale occurrence is fenced by the schedule watermark, and the next one passes', async () => {
  const now = Date.UTC(2026, 0, 15, 4, 0)
  const { core: object, posts, storage } = core(() => now)
  const { payload, row } = occurrenceFixture()
  const firedAt = Math.floor(now / 1000)

  await object.enqueueDueRun(payload, row(firedAt))
  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.occurrence_at, new Date(now).toISOString())

  await object.enqueueDueRun(payload, row(firedAt))
  assert.equal(posts.length, 1, 'a replay of the accepted occurrence is a no-op')

  await object.enqueueDueRun(payload, row(firedAt - 600))
  assert.equal(posts.length, 1, 'a stale occurrence behind the watermark is a no-op')

  const nextAt = firedAt + 60
  await object.enqueueDueRun(payload, row(nextAt))
  assert.equal(posts.length, 2, 'the next occurrence is not fenced')
  assert.equal(posts[1].body.occurrence_at, new Date(nextAt * 1000).toISOString())
  assert.deepEqual(storage.values.get('schedule_watermark_v1'), { 'sched-watermark': nextAt * 1000 })
})

test('a failed scheduled-runs attempt does not advance the watermark', async () => {
  const now = Date.UTC(2026, 0, 15, 4, 0)
  const { payload, row } = occurrenceFixture()
  const firedAt = Math.floor(now / 1000)
  let attempts = 0
  let ok = false
  const { core: object } = core(() => now, async () => {
    attempts += 1
    return { ok, status: ok ? 200 : 429, body: {} }
  })

  await object.enqueueDueRun(payload, row(firedAt))
  assert.equal(attempts, 1)
  ok = true
  await object.enqueueDueRun(payload, row(firedAt))
  assert.equal(attempts, 2, 'a failed attempt did not fence a never-accepted occurrence')
  await object.enqueueDueRun(payload, row(firedAt))
  assert.equal(attempts, 2, 'the accepted occurrence is fenced')
})

test('the schedule watermark map stays bounded', async () => {
  const now = Date.UTC(2026, 0, 15, 4, 0)
  const { core: object, storage } = core(() => now)
  const firedAt = Math.floor(now / 1000)
  for (let index = 0; index < 70; index += 1) {
    const { payload, row } = occurrenceFixture(`sched-${index}`)
    await object.enqueueDueRun(payload, row(firedAt))
  }
  const watermark = storage.values.get('schedule_watermark_v1') as Record<string, number>
  assert.equal(Object.keys(watermark).length, 64)
})
