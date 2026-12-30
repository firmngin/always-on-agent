import { randomUUID } from 'node:crypto'
import { nextCronOccurrenceMs } from '../../../worker-cf/src/runtime/timezone.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import type { ChannelInbound, ChannelIntake } from './intake.ts'

type Job = {
  id: string
  input: string
  status: string
  content: string | null
}

type LocalSchedule = {
  id: string
  content: string
  cron: string
  timezone: string
  due_at: number
}

export const JOB_SCHEMA = `CREATE TABLE IF NOT EXISTS local_chat_jobs (
      scope TEXT NOT NULL, id TEXT NOT NULL, input TEXT NOT NULL,
      status TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (scope, id)
    )`

export const SCHEDULE_SCHEMA = `CREATE TABLE IF NOT EXISTS local_chat_schedules (
  scope TEXT NOT NULL, id TEXT NOT NULL, content TEXT NOT NULL,
  cron TEXT NOT NULL, timezone TEXT NOT NULL, due_at INTEGER NOT NULL,
  PRIMARY KEY (scope, id)
)`

function nextDue(schedule: LocalSchedule, now: number) {
  if (schedule.cron === '@once') return null
  if (schedule.cron.startsWith('@interval:')) {
    const period = Number(schedule.cron.slice(10)) * 1000
    return schedule.due_at + (Math.floor((now - schedule.due_at) / period) + 1) * period
  }
  return nextCronOccurrenceMs(schedule.cron, schedule.timezone, now)
}

export function createChannelQueue(db: D1DatabaseLike, intake: ChannelIntake, scope: string, log?: (line: string) => void, enabled?: () => Promise<boolean>) {
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<void> | undefined
  const shutdown = new AbortController()
  const ready = async () => {
    await db.prepare(JOB_SCHEMA).run()
    await db.prepare(SCHEDULE_SCHEMA).run()
  }
  async function read(id: string) {
    const row = await db.prepare('SELECT status, content FROM local_chat_jobs WHERE scope = ? AND id = ?')
      .bind(scope, id).first<Pick<Job, 'status' | 'content'>>()
    return row && { id, ...row }
  }
  async function drain() {
    if (enabled && !await enabled()) return
    const now = Date.now()
    const { results: due } = await db.prepare(`SELECT id, content, cron, timezone, due_at
      FROM local_chat_schedules WHERE scope = ? AND due_at <= ? ORDER BY due_at LIMIT 20`)
      .bind(scope, now).all<LocalSchedule>()
    for (const schedule of due) {
      const next = nextDue(schedule, now)
      const messageId = `${schedule.id}:${schedule.due_at}`
      const input: ChannelInbound = {
        app: 'local-schedule',
        channelId: JSON.stringify([scope, schedule.id]),
        messageId,
        text: schedule.content,
      }
      await db.batch([
        db.prepare(`INSERT OR IGNORE INTO local_chat_jobs (scope, id, input, status, created_at)
          SELECT scope, ?, ?, 'queued', ? FROM local_chat_schedules
          WHERE scope = ? AND id = ? AND due_at = ?`)
          .bind(randomUUID(), JSON.stringify(input), now, scope, schedule.id, schedule.due_at),
        next === null
          ? db.prepare('DELETE FROM local_chat_schedules WHERE scope = ? AND id = ? AND due_at = ?')
            .bind(scope, schedule.id, schedule.due_at)
          : db.prepare('UPDATE local_chat_schedules SET due_at = ? WHERE scope = ? AND id = ? AND due_at = ?')
            .bind(next, scope, schedule.id, schedule.due_at),
      ])
    }
    for (let processed = 0; timer && processed < 8; processed += 1) {
      const next = await db.prepare(`UPDATE local_chat_jobs SET status = 'running'
        WHERE scope = ? AND id = (
          SELECT id FROM local_chat_jobs WHERE scope = ? AND status = 'queued'
          ORDER BY created_at, rowid LIMIT 1
        ) RETURNING id, input`).bind(scope, scope).first<Pick<Job, 'id' | 'input'>>()
      if (!next) return
      const result = await intake.handle(JSON.parse(next.input) as ChannelInbound, shutdown.signal)
      const status = shutdown.signal.aborted ? 'interrupted' : result.status === 'answered' ? 'succeeded' : 'failed'
      await db.prepare(`UPDATE local_chat_jobs SET status = ?, content = ? WHERE scope = ? AND id = ?`)
        .bind(status, result.text, scope, next.id).run()
    }
  }
  function tick() {
    if (running || !timer) return
    running = drain().catch(() => log?.('local chat queue failed to process a job')).finally(() => {
      running = undefined
    })
  }
  return {
    read,
    async list() {
      const { results } = await db.prepare(`SELECT id, status, content, created_at,
        json_extract(input, '$.app') AS source FROM local_chat_jobs
        WHERE scope = ? ORDER BY created_at DESC, rowid DESC LIMIT 50`).bind(scope).all()
      return results
    },
    async schedules() {
      const { results } = await db.prepare(`SELECT id, content, cron, timezone, due_at
        FROM local_chat_schedules WHERE scope = ? ORDER BY due_at`).bind(scope).all<LocalSchedule>()
      return results
    },
    async createSchedule(input: Pick<LocalSchedule, 'content' | 'cron' | 'timezone'>) {
      const schedule = { ...input, id: randomUUID(), due_at: nextCronOccurrenceMs(input.cron, input.timezone, Date.now()) }
      await db.prepare(`INSERT INTO local_chat_schedules (scope, id, content, cron, timezone, due_at)
        VALUES (?, ?, ?, ?, ?, ?)`).bind(scope, schedule.id, schedule.content, schedule.cron, schedule.timezone, schedule.due_at).run()
      return schedule
    },
    async deleteSchedule(id: string) {
      const result = await db.prepare('DELETE FROM local_chat_schedules WHERE scope = ? AND id = ?').bind(scope, id).run()
      return result.meta.changes > 0
    },
    async start() {
      await ready()
      await db.prepare("UPDATE local_chat_jobs SET status = 'interrupted' WHERE scope = ? AND status = 'running'")
        .bind(scope).run()
      timer = setInterval(tick, 500)
      timer.unref()
      tick()
    },
    async stop() {
      clearInterval(timer)
      timer = undefined
      shutdown.abort()
      await running
    },
    async enqueue(id: string, input: ChannelInbound) {
      const payload = JSON.stringify(input)
      await db.prepare(`INSERT OR IGNORE INTO local_chat_jobs (scope, id, input, status, created_at)
        VALUES (?, ?, ?, 'queued', ?)`).bind(scope, id, payload, Date.now()).run()
      const stored = await db.prepare('SELECT input FROM local_chat_jobs WHERE scope = ? AND id = ?')
        .bind(scope, id).first<{ input: string }>()
      if (stored?.input !== payload) return null
      tick()
      return read(id)
    },
  }
}

export type ChannelQueue = ReturnType<typeof createChannelQueue>
