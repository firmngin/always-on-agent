/**
 * The Cloudflare Agents `Scheduler`, over SQLite, for the self-hosted runner.
 *
 * `packages/worker-cf/src/durable/agent.ts` gets this from the SDK
 * (`agents/dist/scheduler-*.js`) on Cloudflare. It only ever calls four members
 * — `list()`, `set()`, `every()`, `cancel()` — and only ever reads four fields
 * off a `Schedule` (`id`, `callback`, `payload`, `type`, `time`, plus
 * `cron`/`intervalSeconds`), so those are the ones mirrored here, with the same
 * return shapes and the same `{ idempotent: true }` de-duplication.
 *
 * Persisted shape: the SDK's own table, exactly the columns its migration reads
 * out of it (`_migrateLegacyScheduleTable` in the SDK source):
 *
 *   `SELECT * FROM cf_agents_schedules` → `id`, `callback`, `payload` (JSON
 *   text), `retry_options` (JSON text), `type`
 *   (`cron|interval|scheduled|delayed`), `delayInSeconds`, `cron`,
 *   `intervalSeconds`, and `time` in unix SECONDS (`row.time * 1e3` when it
 *   migrates to its millisecond job queue, and `Math.floor(job.time / 1e3)`
 *   when it hands a `Schedule` back to a callback).
 *
 * Cadence: `next = prev + interval` anchored to the previous occurrence, then
 * `while (next <= now) next += interval` — the SDK's `nextDeclaredScheduleTime`,
 * stated here in arithmetic form because a process that was down for a week
 * must not loop a million times. Missed occurrences are skipped, never
 * backfilled, so the phase never drifts. A cron row is evaluated in UTC, exactly
 * as a Durable Object's cron is, by `worker-cf/src/runtime/timezone.ts`: not by
 * `cron-schedule`, which reads the PROCESS's local zone and would therefore fire
 * the same row at a different instant on a container with `TZ` set than on one
 * without. The owner's zone is a property of the schedule (its payload), never
 * of the machine.
 *
 * Two deliberate differences from the object it replaces:
 *  - No `owner_path`: sub-agent hand-over is a facet feature, and one Node
 *    process has no facets. A single row is one schedule.
 *  - A Durable Object alarm fires whatever it finds when it wakes; this process
 *    can be off for a weekend, and running a hundred stale occurrences is worse
 *    than running none. So `start()` fires an overdue row ONCE when the gap is
 *    inside `SCHEDULE_CATCHUP_MAX` (env, milliseconds, default one hour) and
 *    skips it — logged as `{ event: 'schedule.skipped', gap }` — beyond it. That
 *    window exists in `start()` and nowhere else.
 */

import { nextCronOccurrenceMs } from '../../worker-cf/src/runtime/timezone.ts'
import type { D1DatabaseLike } from './sqlite.ts'

/** The SDK's supported range; a longer gap is rejected at `every()` time. */
const MAX_INTERVAL_SECONDS = 720 * 60 * 60

/** setTimeout's ceiling: a longer delay fires immediately instead of later. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

/** The policy `durable/agent.ts` declares on its own Scheduler. */
export const DEFAULT_RETRY: RetryOptions = { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 4000 }

/** One hour: how late an occurrence may be at boot and still run. */
export const DEFAULT_CATCHUP_MAX_MS = 60 * 60_000

export type ScheduleType = 'cron' | 'interval' | 'scheduled' | 'delayed'

export interface RetryOptions {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
}

/** One armed schedule, in the shape the Worker reads. `time` is unix SECONDS. */
export interface Schedule<Payload = Record<string, unknown> | undefined> {
  id: string
  callback: string
  payload: Payload
  type: ScheduleType
  time: number
  delayInSeconds?: number
  cron?: string
  intervalSeconds?: number
  retry?: Partial<RetryOptions>
}

/**
 * A row stores the callback NAME, never the function: after a restart the map
 * is the only thing that can resolve it. `any` matches how `durable/agent.ts`
 * declares its own handler (`Schedule<DueRunPayload>`).
 */
export type ScheduleCallback = (payload: any, schedule: Schedule<any>) => Promise<void>

export interface ScheduleCreateOptions {
  /** Recurring timings dedupe by default; one-shots only when this is true. */
  idempotent?: boolean
  retry?: Partial<RetryOptions>
}

export interface SchedulerOptions {
  db: D1DatabaseLike
  callbacks: Record<string, ScheduleCallback>
  retry?: Partial<RetryOptions>
  /** A callback that exhausted its attempts, or a callback name with no handler. */
  onError?: (error: unknown) => void
  /** `SCHEDULE_CATCHUP_MAX`, in milliseconds. Defaults to one hour. */
  catchUpMaxMs?: number
  /**
   * A due row that came due while the process was down for longer than the
   * catch-up window. The row is already consumed by the claim, so a recurring
   * schedule represented as a chain of one-shots ends here unless the owner of
   * the payload re-arms it — the namespace does, through the object core.
   */
  onSkippedOccurrence?: (payload: unknown, schedule: Schedule) => void | Promise<void>
  /** Operational events; skipped occurrences go here. */
  log?: (event: Record<string, unknown>) => void
}

/** The persisted vocabulary plus its armed instant. */
interface Timing {
  type: ScheduleType
  /** Unix SECONDS. */
  time: number
  cron?: string
  intervalSeconds?: number
  delayInSeconds?: number
}

interface Row {
  id: string
  callback: string
  payload: string | null
  retry_options: string | null
  type: string
  time: number
  cron: string | null
  intervalSeconds: number | null
  delayInSeconds: number | null
}

const SCHEDULE_DDL = `CREATE TABLE IF NOT EXISTS cf_agents_schedules (
  id TEXT PRIMARY KEY,
  callback TEXT NOT NULL,
  payload TEXT,
  retry_options TEXT,
  type TEXT NOT NULL,
  time INTEGER NOT NULL,
  cron TEXT,
  intervalSeconds INTEGER,
  delayInSeconds INTEGER
)`

export class Scheduler {
  readonly #db: D1DatabaseLike
  readonly #callbacks: Record<string, ScheduleCallback>
  readonly #retry: RetryOptions
  readonly #onError: (error: unknown) => void
  readonly #catchUpMaxMs: number
  readonly #onSkipped: (payload: unknown, schedule: Schedule) => void | Promise<void>
  readonly #log: (event: Record<string, unknown>) => void
  #schema: Promise<void> | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  /** Timer arms race each other when two passes land together; only the last one wins. */
  #armGeneration = 0
  readonly #inflight = new Set<Promise<void>>()
  #started = false
  #closed = false

  constructor(options: SchedulerOptions) {
    if (!options?.db) throw new Error('Scheduler needs a db')
    this.#db = options.db
    this.#callbacks = options.callbacks ?? {}
    this.#retry = { ...DEFAULT_RETRY, ...options.retry }
    this.#onError = options.onError
      ?? ((error) => console.error('scheduled callback failed:', error instanceof Error ? error.message : error))
    this.#catchUpMaxMs = options.catchUpMaxMs ?? envCatchUpMaxMs()
    this.#onSkipped = options.onSkippedOccurrence ?? (() => {})
    this.#log = options.log ?? ((event) => console.warn(JSON.stringify(event)))
  }

  /**
   * Boot: settle what came due while the process was down, then aim the loop at
   * the next exact instant. Idempotent — a second start only re-arms.
   */
  async start(): Promise<void> {
    if (this.#started || this.#closed) return
    this.#started = true
    await this.#ready()
    await this.#settle(await this.#due(Date.now()), true)
    this.#arm()
  }

  /** Stop the loop and let an in-flight pass finish; the rows are untouched. */
  async shutdown(): Promise<void> {
    this.#closed = true
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = undefined
    await Promise.allSettled([...this.#inflight])
  }

  /**
   * One pass of the loop. The timer calls it; tests call it to force a pass
   * (including two at once, which is the exactly-once guarantee).
   */
  async tick(): Promise<void> {
    if (this.#closed) return
    const pass = this.#pass()
    this.#inflight.add(pass)
    try {
      await pass
    } finally {
      this.#inflight.delete(pass)
    }
  }

  async list(): Promise<Schedule[]> {
    await this.#ready()
    const { results } = await this.#db
      .prepare('SELECT * FROM cf_agents_schedules ORDER BY time, id')
      .all<Row>()
    return results.map(toSchedule)
  }

  /** A dated instant, a delay in seconds, or a cron expression. */
  async set(
    when: Date | number | string,
    callback: string,
    payload: Record<string, unknown> = {},
    options: ScheduleCreateOptions = {},
  ): Promise<Schedule> {
    await this.#ready()
    this.#validate(callback)
    return await this.#insert(parseWhen(when, Date.now(), callback), callback, payload, options)
  }

  /** A fixed interval: the first occurrence is one interval from now. */
  async every(
    intervalSeconds: number,
    callback: string,
    payload: Record<string, unknown> = {},
    options: ScheduleCreateOptions = {},
  ): Promise<Schedule> {
    await this.#ready()
    validateIntervalSeconds(intervalSeconds)
    this.#validate(callback)
    const timing: Timing = {
      type: 'interval',
      time: Math.floor((Date.now() + intervalSeconds * 1000) / 1000),
      intervalSeconds,
    }
    return await this.#insert(timing, callback, payload, options)
  }

  async cancel(id: string): Promise<boolean> {
    await this.#ready()
    const result = await this.#db
      .prepare('DELETE FROM cf_agents_schedules WHERE id = ?1')
      .bind(String(id))
      .run()
    this.#arm()
    return result.meta.changes === 1
  }

  // -------------------------------------------------------------------------
  // Loop
  // -------------------------------------------------------------------------

  async #pass(): Promise<void> {
    await this.#ready()
    await this.#settle(await this.#due(Date.now()), false)
    this.#arm()
  }

  /**
   * Fire (or not) each due row exactly once. The claim comes first: advancing
   * the row is what makes a second, racing pass a no-op — and it arms the NEXT
   * occurrence before the callback runs, so a throwing callback can never lose
   * the schedule.
   */
  async #settle(due: Schedule[], catchingUp: boolean): Promise<void> {
    const now = Date.now()
    for (const schedule of due) {
      if (!(await this.#claim(schedule, now))) continue
      if (catchingUp) {
        const gap = now - schedule.time * 1000
        if (gap > this.#catchUpMaxMs) {
          this.#log({ event: 'schedule.skipped', gap })
          // The occurrence is gone either way; its successor is the caller's to
          // arm, so a schedule that is not simply "skip one" survives an outage.
          try {
            await this.#onSkipped(schedule.payload, schedule)
          } catch (error) {
            this.#report(error)
          }
          continue
        }
      }
      await this.#fire(schedule)
    }
  }

  /**
   * Compare-and-swap the row from the occurrence just collected to the next
   * one. `changes === 0` means another pass already took it.
   */
  async #claim(schedule: Schedule, nowMs: number): Promise<boolean> {
    if (schedule.type === 'interval') {
      const interval = Math.max(1, Math.floor(Number(schedule.intervalSeconds || 0)))
      const next = nextIntervalTime(schedule.time, interval, Math.floor(nowMs / 1000))
      return (await this.#reschedule(schedule.id, schedule.time, next)) === 1
    }
    if (schedule.type === 'cron') {
      const next = Math.floor(nextCronTimeMs(String(schedule.cron ?? ''), nowMs) / 1000)
      return (await this.#reschedule(schedule.id, schedule.time, next)) === 1
    }
    // One-shot: the occurrence is consumed here, so a crash after the fire
    // cannot repeat it.
    const result = await this.#db
      .prepare('DELETE FROM cf_agents_schedules WHERE id = ?1 AND time = ?2')
      .bind(schedule.id, schedule.time)
      .run()
    return result.meta.changes === 1
  }

  async #reschedule(id: string, from: number, to: number): Promise<number> {
    const result = await this.#db
      .prepare('UPDATE cf_agents_schedules SET time = ?1 WHERE id = ?2 AND time = ?3')
      .bind(to, id, from)
      .run()
    return result.meta.changes
  }

  /** Run one occurrence, retrying in place; the row is already armed ahead. */
  async #fire(schedule: Schedule): Promise<void> {
    const handler = this.#callbacks[schedule.callback]
    if (!handler) return this.#report(new Error(`callback ${schedule.callback} not found`))
    const retry = { ...this.#retry, ...schedule.retry }
    for (let attempt = 1; ; attempt++) {
      try {
        await handler(schedule.payload, schedule)
        return
      } catch (error) {
        if (attempt >= retry.maxAttempts) return this.#report(error)
        // No jitter: Cloudflare spreads a whole alarm's worth of objects, this
        // loop fires one callback at a time.
        await sleep(Math.min(retry.baseDelayMs * 2 ** (attempt - 1), retry.maxDelayMs))
      }
    }
  }

  #report(error: unknown): void {
    try {
      this.#onError(error)
    } catch {
      // An onError hook that throws is not a reason to lose the loop.
    }
  }

  /** Aim the one timer at the earliest armed instant, never at a fixed tick. */
  #arm(): void {
    if (!this.#started || this.#closed) return
    const generation = ++this.#armGeneration
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = undefined
    void this.#nextDueMs()
      .then((due) => {
        if (generation !== this.#armGeneration || this.#closed || due === null) return
        const delay = Math.min(Math.max(0, due - Date.now()), MAX_TIMEOUT_MS)
        this.#timer = setTimeout(() => { void this.tick() }, delay)
        // A pending schedule must not be the reason a stopping process hangs.
        this.#timer.unref?.()
      })
      .catch((error) => this.#report(error))
  }

  async #nextDueMs(): Promise<number | null> {
    const time = await this.#db
      .prepare('SELECT time FROM cf_agents_schedules ORDER BY time LIMIT 1')
      .first<number>('time')
    return time === null ? null : Number(time) * 1000
  }

  async #due(nowMs: number): Promise<Schedule[]> {
    const { results } = await this.#db
      .prepare('SELECT * FROM cf_agents_schedules WHERE time <= ?1 ORDER BY time, id')
      .bind(Math.floor(nowMs / 1000))
      .all<Row>()
    return results.map(toSchedule)
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  /**
   * The SDK's rule, verbatim: a recurring timing dedupes unless `idempotent:
   * false` opts out, a one-shot only when `idempotent: true` asks for it.
   */
  async #insert(
    timing: Timing,
    callback: string,
    payload: Record<string, unknown> | undefined,
    options: ScheduleCreateOptions,
  ): Promise<Schedule> {
    const recurring = timing.type === 'cron' || timing.type === 'interval'
    const idempotent = recurring ? options.idempotent !== false : Boolean(options.idempotent)
    const payloadJson = payload === undefined ? null : JSON.stringify(payload)
    const retryJson = options.retry ? JSON.stringify(options.retry) : null

    if (idempotent) {
      const existing = await this.#find(timing, callback, payloadJson)
      if (existing) return existing
    }

    const row: Row = {
      id: crypto.randomUUID(),
      callback,
      payload: payloadJson,
      retry_options: retryJson,
      type: timing.type,
      time: timing.time,
      cron: timing.cron ?? null,
      intervalSeconds: timing.intervalSeconds ?? null,
      delayInSeconds: timing.delayInSeconds ?? null,
    }
    await this.#db
      .prepare(`INSERT INTO cf_agents_schedules
        (id, callback, payload, retry_options, type, time, cron, intervalSeconds, delayInSeconds)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`)
      .bind(row.id, row.callback, row.payload, row.retry_options, row.type, row.time, row.cron, row.intervalSeconds, row.delayInSeconds)
      .run()
    this.#arm()
    return toSchedule(row)
  }

  /**
   * The row an idempotent insert collapses onto: same callback, same timing
   * type, byte-identical payload (the SDK compares `JSON.stringify(payload)`),
   * and the same cron/interval when that is what carries the cadence.
   */
  async #find(timing: Timing, callback: string, payloadJson: string | null): Promise<Schedule | undefined> {
    const { results } = await this.#db
      .prepare('SELECT * FROM cf_agents_schedules WHERE callback = ?1 AND type = ?2 AND payload IS ?3')
      .bind(callback, timing.type, payloadJson)
      .all<Row>()
    return results
      .map(toSchedule)
      .find((candidate) =>
        (timing.type !== 'cron' || candidate.cron === timing.cron)
        && (timing.type !== 'interval' || candidate.intervalSeconds === timing.intervalSeconds))
  }

  #validate(callback: string): void {
    if (typeof callback !== 'string') throw new Error('Callback must be a string')
    if (!this.#callbacks[callback]) {
      throw new Error(`Unknown scheduled callback "${callback}": not registered on this Scheduler`)
    }
  }

  /** One DDL statement, run once per instance; every entry point awaits it. */
  #ready(): Promise<void> {
    this.#schema ??= this.#db.prepare(SCHEDULE_DDL).run().then(() => undefined)
    return this.#schema
  }
}

function toSchedule(row: Row): Schedule {
  const schedule: Schedule = {
    id: row.id,
    callback: row.callback,
    payload: row.payload === null ? undefined : JSON.parse(row.payload),
    type: row.type as ScheduleType,
    time: Number(row.time),
  }
  if (row.delayInSeconds !== null) schedule.delayInSeconds = Number(row.delayInSeconds)
  if (row.cron !== null) schedule.cron = row.cron
  if (row.intervalSeconds !== null) schedule.intervalSeconds = Number(row.intervalSeconds)
  if (row.retry_options !== null) schedule.retry = JSON.parse(row.retry_options)
  return schedule
}

/** `SCHEDULE_CATCHUP_MAX`, read in milliseconds; anything unusable is one hour. */
function envCatchUpMaxMs(): number {
  const raw = Number(process.env.SCHEDULE_CATCHUP_MAX)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CATCHUP_MAX_MS
}

function nextCronTimeMs(cron: string, nowMs: number): number {
  // UTC, never the process's zone: a Durable Object's cron is UTC, so this is
  // the same instant on both hosts whatever the container's `TZ` says.
  return nextCronOccurrenceMs(cron, 'UTC', nowMs)
}

/**
 * `next = prev + interval`, then `while (next <= now) next += interval`, in
 * closed form: same values, without one iteration per missed occurrence.
 */
function nextIntervalTime(prevSeconds: number, intervalSeconds: number, nowSeconds: number): number {
  const next = prevSeconds + intervalSeconds
  if (next > nowSeconds) return next
  return prevSeconds + (Math.floor((nowSeconds - prevSeconds) / intervalSeconds) + 1) * intervalSeconds
}

function parseWhen(when: Date | number | string, nowMs: number, callback: string): Timing {
  if (when instanceof Date) return { type: 'scheduled', time: Math.floor(when.getTime() / 1000) }
  if (typeof when === 'number') {
    return {
      type: 'delayed',
      time: Math.floor((nowMs + when * 1000) / 1000),
      delayInSeconds: when,
    }
  }
  if (typeof when === 'string') {
    return { type: 'cron', time: Math.floor(nextCronTimeMs(when, nowMs) / 1000), cron: when }
  }
  throw new Error(`Invalid schedule type: ${JSON.stringify(when)}(${typeof when}) trying to schedule ${callback}`)
}

function validateIntervalSeconds(intervalSeconds: number): void {
  if (typeof intervalSeconds !== 'number' || intervalSeconds <= 0) {
    throw new Error('intervalSeconds must be a positive number')
  }
  if (intervalSeconds > MAX_INTERVAL_SECONDS) {
    throw new Error(`intervalSeconds cannot exceed ${MAX_INTERVAL_SECONDS} seconds (30 days)`)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}
