import { randomUUID } from 'node:crypto'
import type { D1DatabaseLike } from '../sqlite.ts'

const FRESH_MS = 5 * 60_000
const POLL_MS = 30_000
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

type Monitor = {
  id: string
  device_id: string
  entity_id: string
  threshold: number
  delay_seconds: number
  command: string
  above: number
}
export const MONITOR_SCHEMA = `CREATE TABLE IF NOT EXISTS local_monitors (
  scope TEXT NOT NULL, id TEXT NOT NULL, device_id TEXT NOT NULL, entity_id TEXT NOT NULL,
  threshold REAL NOT NULL, delay_seconds INTEGER NOT NULL, command TEXT NOT NULL, above INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, id))`

export const FOLLOWUP_SCHEMA = `CREATE TABLE IF NOT EXISTS local_followups (
          scope TEXT NOT NULL, id TEXT NOT NULL, monitor_id TEXT NOT NULL, device_id TEXT NOT NULL,
          command TEXT NOT NULL, status TEXT NOT NULL, due_at INTEGER NOT NULL, evidence_at INTEGER NOT NULL,
          evidence_value REAL NOT NULL, expires_at INTEGER, PRIMARY KEY (scope, id))`

function matches(monitor: Monitor, reading: string | number) {
  const { operator = 'gte', value: expected } = JSON.parse(monitor.command)
  const value = Number(reading)
  if (!Number.isFinite(value) || !Number.isFinite(monitor.threshold)) {
    if (typeof expected !== 'string') return false
    const same = String(reading).trim().toLowerCase() === expected.trim().toLowerCase()
    return operator === 'eq' ? same : operator === 'neq' && !same
  }
  switch (operator) {
    case 'gte': return value >= monitor.threshold
    case 'gt': return value > monitor.threshold
    case 'lt': return value < monitor.threshold
    case 'lte': return value <= monitor.threshold
    case 'eq': return value === monitor.threshold
    case 'neq': return value !== monitor.threshold
    default: return false
  }
}
type Evidence = { value: number | string; timestamp: number; met?: boolean; origin?: string }
type Followup = {
  id: string
  monitor_id: string
  device_id: string
  command: string
  status: string
  due_at: number
  evidence_at: number
  evidence_value: number
  expires_at: number | null
}

export function parseMonitor(value: unknown) {
  if (!value || typeof value !== 'object') return null
  const input = value as Record<string, unknown>
  const { device_id, entity_id, threshold, delay_seconds, entity_key, value: commandValue } = input
  if (typeof device_id !== 'string' || !UUID.test(device_id) ||
    typeof entity_id !== 'string' || !UUID.test(entity_id) ||
    typeof threshold !== 'number' || !Number.isFinite(threshold) ||
    typeof delay_seconds !== 'number' || !Number.isInteger(delay_seconds) ||
    delay_seconds < 30 || delay_seconds > 86_400 ||
    typeof entity_key !== 'string' || !entity_key.trim() || entity_key.length > 120 ||
    !(typeof commandValue === 'boolean' || (typeof commandValue === 'number' && Number.isFinite(commandValue)))) return null
  return { device_id, entity_id, threshold, delay_seconds, command: JSON.stringify({ entity_key, value: commandValue }) }
}

export function createLocalMonitors(db: D1DatabaseLike, scope: string, origin: string, token: string) {
  let timer: ReturnType<typeof setInterval> | undefined
  let active: Promise<void> | undefined
  const stop = new AbortController()

  function request(deviceID: string, route: string, body?: string) {
    return fetch(new URL(`/api/saas/v1/devices/${deviceID}/${route}`, origin), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]),
      body,
    })
  }

  async function observe(monitor: Monitor): Promise<Evidence | null> {
    const query = new URLSearchParams({ device_entity_id: monitor.entity_id, limit: '1', trigger_by: 'device' })
    const response = await request(monitor.device_id, 'entity-states?' + query)
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const data = await response.json() as { data?: Array<Record<string, unknown>> }
    const row = data.data?.[0]
    if (row?.trigger_by !== 'device' || row.device_id !== monitor.device_id || row.device_entity_id !== monitor.entity_id ||
      typeof row.new_value !== 'string' || !row.new_value.trim() || typeof row.timestamp !== 'string') return null
    const value = Number(row.new_value)
    const timestamp = Date.parse(row.timestamp)
    const now = Date.now()
    return timestamp <= now && timestamp >= now - FRESH_MS
      ? { value: Number.isFinite(value) ? value : row.new_value, timestamp } : null
  }

  async function evaluate(monitor: Monitor): Promise<Evidence | null> {
    const rule = JSON.parse(monitor.command)
    if (!rule.conditions) {
      const sample = await observe(monitor)
      if (typeof sample?.value !== 'number') return null
      return sample && { ...sample, met: matches(monitor, sample.value) }
    }
    let anomaly = false
    let met = rule.logic !== 'any'
    let oldest: Evidence | null = null
    for (const condition of rule.conditions) {
      const target = { ...monitor, entity_id: condition.entity_id, threshold: Number(condition.value), command: JSON.stringify(condition) }
      const sample = await observe(target)
      if (!sample) return null
      if (condition === rule.conditions[0] && rule.adaptive?.sufficiency?.sufficient && typeof sample.value === 'number') {
        const { baseline, params } = rule.adaptive
        const radius = baseline.scale * params.multiplier
        anomaly = baseline.scale > 0 && params.multiplier > 0 && Number.isFinite(radius) &&
          Math.abs(sample.value - baseline.median) > radius
      }
      const result = matches(target, sample.value)
      met = rule.logic === 'any' ? met || result : met && result
      if (!oldest || oldest.timestamp > sample.timestamp) oldest = sample
    }
    return oldest && { ...oldest, met: met || anomaly, origin: met ? 'simple' : anomaly ? 'adaptive' : '' }
  }

  async function checkStep(monitor: Monitor, command: string, due: number) {
    const cmd = JSON.parse(command)
    const step = cmd.steps?.[cmd.index]
    if (cmd.until != null && cmd.until <= Date.now()) return 'expired'
    if (!step) return 'match'
    if (step.action && !(cmd.remaining > 0)) return 'exhausted'
    if (!step.entity) return 'match'
    const target = { ...monitor, entity_id: step.entity, threshold: Number(step.value), command: JSON.stringify(step) }
    const sample = await observe(target).catch(() => null)
    if (!sample || sample.timestamp < due) return 'missing'
    return matches(target, sample.value) ? 'match' : 'mismatch'
  }

  async function advance(f: Followup, retry = false) {
    const cmd = JSON.parse(f.command)
    cmd.index += retry ? 0 : 1
    cmd.attempts = retry ? cmd.attempts + 1 : 0
    const step = cmd.steps[cmd.index]
    const delay = retry ? step.recheck_seconds : step?.wait_seconds ?? 0
    const next = { ...cmd, entity_key: step?.action?.entity_key, value: step?.action?.value }
    await db.prepare(`UPDATE local_followups SET id=?, status=?, command=?, due_at=?, expires_at=NULL
      WHERE scope=? AND id=? AND status=? AND command=?`)
      .bind(step && !retry ? randomUUID() : f.id, step ? 'waiting' : 'succeeded', step ? JSON.stringify(next) : f.command,
        Date.now() + delay * 1000, scope, f.id, f.status, f.command).run()
  }

  async function pollLink(monitor: Monitor, now: number) {
    const rule = JSON.parse(monitor.command)
    const query = new URLSearchParams({ device_entity_id: monitor.entity_id, limit: '200', sort_dir: 'DESC' })
    const response = await request(monitor.device_id, 'entity-states?' + query)
    if (!response.ok) { await response.body?.cancel(); return }
    const { data } = await response.json() as { data: Record<string, string>[] }
    if (!Array.isArray(data) || !data.length) return
    const normalize = (v: string) => {
      const text = String(v).trim().toLowerCase()
      if (['1','true','online','on'].includes(text)) return 1
      if (['0','false','offline','off'].includes(text)) return 0
      return null
    }
    let above = monitor.above
    const statements = []
    const emit = (status: string, timestamp: number, value: number) => statements.push(db.prepare(
      `INSERT INTO local_followups (scope,id,monitor_id,device_id,command,status,due_at,evidence_at,evidence_value)
       SELECT scope,?,id,device_id,command,?,?,?,? FROM local_monitors WHERE scope=? AND id=?`)
      .bind(randomUUID(),status,now,timestamp,value,scope,monitor.id))
    const cursor = rule.cursor
    let latest: number | null = null
    for (const row of data.reverse()) {
      const time = Date.parse(row.timestamp)
      if (row.device_id !== monitor.device_id || row.device_entity_id !== monitor.entity_id ||
          !(time <= now) || !['device','system'].includes(row.trigger_by)) continue
      const current = normalize(row.new_value)
      if (current === null) continue
      latest = current
      if (time <= cursor && (rule.kind === 'flapping' || row !== data.at(-1))) continue
      rule.cursor = Math.max(rule.cursor,time)
      let met = current === 0
      if (rule.kind === 'flapping') {
        const previous = normalize(row.old_value)
        if (previous === null || previous === current) continue
        if (!rule.start || time - rule.start > rule.window) {
          rule.start = time
          rule.changes = 0
        }
        rule.changes++
        rule.due = time + rule.window
        met = Boolean(above) || rule.changes >= rule.count
      } else if (rule.operator) {
        const expected = normalize(rule.value)
        if (expected === null) continue
        met = matches({ ...monitor, threshold: expected }, current)
      }
      if (Number(met) !== above) {
        above = Number(met)
        emit(met ? 'reported' : 'recovered',time,current)
        if (rule.kind === 'offline_reminder') rule.due = met ? now + rule.repeat : null
      }
    }
    if (latest === null) return
    if (above && rule.due && rule.due <= now) {
      if (rule.kind === 'flapping') {
        above = 0
        rule.changes = 0
        rule.due = null
        emit('recovered',now,latest)
      } else if (rule.kind === 'offline_reminder' && latest === 0) {
        emit('reminder',now,latest)
        rule.due = now + rule.repeat
      }
    }
    const command = JSON.stringify(rule)
    if (command === monitor.command && above === monitor.above && !statements.length) return
    statements.push(db.prepare('UPDATE local_monitors SET above=?,command=? WHERE scope=? AND id=?')
      .bind(above,command,scope,monitor.id))
    await db.batch(statements)
  }

  async function poll() {
    const now = Date.now()
    await db.prepare(`UPDATE local_followups SET status = 'expired'
      WHERE scope = ? AND status = 'awaiting_approval' AND expires_at <= ?`).bind(scope, now).run()
    const { results: monitors } = await db.prepare('SELECT * FROM local_monitors WHERE scope = ?').bind(scope).all<Monitor>()
    for (const monitor of monitors) {
      if (stop.signal.aborted) return
      const rule = JSON.parse(monitor.command)
      if (rule.kind) {
        await pollLink(monitor,now).catch(() => console.error('local link monitor failed'))
        continue
      }
      const evidence = await evaluate(monitor).catch(() => null)
      if (!evidence) continue
      if (rule.duration && !monitor.above) {
        const since = evidence.met ? (rule.origin === evidence.origin ? rule.since ?? evidence.timestamp : evidence.timestamp) : null
        if (since !== rule.since) {
          rule.since = since
          rule.origin = evidence.origin
          await db.prepare('UPDATE local_monitors SET command=? WHERE scope=? AND id=?')
            .bind(JSON.stringify(rule), scope, monitor.id).run()
        }
        if (since === null || evidence.timestamp < since + rule.duration * 1000) continue
      }
      const above = evidence.met ? 1 : 0
      if (!above && monitor.above && rule.duration) {
        await db.prepare("UPDATE local_monitors SET command=json_set(command,'$.since',NULL) WHERE scope=? AND id=?")
          .bind(scope,monitor.id).run()
      }
      if (above === monitor.above) continue
      const statements = []
      if (above) {
        for (const plan of rule.plans ?? [rule]) {
          const delay = plan.steps?.[0]?.wait_seconds ?? monitor.delay_seconds
          statements.push(db.prepare(`INSERT INTO local_followups
            (scope, id, monitor_id, device_id, command, status, due_at, evidence_at, evidence_value)
            SELECT scope, ?, id, device_id, ?, ?, ?, ?, ? FROM local_monitors
            WHERE scope = ? AND id = ? AND above = 0`)
            .bind(randomUUID(), JSON.stringify(plan), plan.notify ? 'reported' : 'waiting',
              Date.now() + delay * 1000, evidence.timestamp, evidence.value, scope, monitor.id))
        }
      } else {
        statements.push(db.prepare(`UPDATE local_followups SET status = 'closed'
          WHERE scope = ? AND monitor_id = ? AND status IN ('waiting', 'awaiting_approval', 'verifying')`).bind(scope, monitor.id))
      }
      statements.push(db.prepare('UPDATE local_monitors SET above = ? WHERE scope = ? AND id = ?').bind(above, scope, monitor.id))
      await db.batch(statements)
    }
    const { results: followups } = await db.prepare(`SELECT * FROM local_followups
      WHERE scope = ? AND status IN ('waiting','verifying') AND due_at <= ? ORDER BY due_at LIMIT 20`).bind(scope, now).all<Followup>()
    for (const followup of followups) {
      if (stop.signal.aborted) return
      const monitor = monitors.find(item => item.id === followup.monitor_id)
      if (!monitor) continue
      const cmd = JSON.parse(followup.command)
      const step = cmd.steps?.[cmd.index]
      if (cmd.until != null && cmd.until <= now) {
        await db.prepare("UPDATE local_followups SET status='expired' WHERE scope=? AND id=? AND status IN ('verifying','waiting')")
          .bind(scope,followup.id).run()
        continue
      }
      if (followup.status === 'verifying') {
        const sample = await observe({ ...monitor, entity_id: step.target }).catch(() => null)
        if (sample && sample.timestamp >= followup.due_at && matches({ ...monitor, threshold: Number(step.action.value), command: JSON.stringify({operator: 'eq',value: step.action.value}) },sample.value)) {
          await advance(followup)
        } else if (now >= followup.due_at + FRESH_MS) {
          await db.prepare("UPDATE local_followups SET status='unverified' WHERE scope=? AND id=? AND status='verifying'")
            .bind(scope,followup.id).run()
        }
        continue
      }
      const evidence = await evaluate(monitor).catch(() => null)
      // Wait briefly for telemetry to arrive after the scheduled check.
      if ((!evidence || evidence.timestamp < followup.due_at) && now < followup.due_at + FRESH_MS) continue
      const qualifies = evidence && evidence.timestamp >= followup.due_at && evidence.met
      const result = qualifies ? await checkStep(monitor, followup.command, followup.due_at) : 'missing'
      if (result === 'missing' && now < followup.due_at + FRESH_MS) continue
      if (step && ((result === 'match' && !step.action) || (result === 'mismatch' && step.on_mismatch === 'continue'))) {
        await advance(followup)
        continue
      }
      if (result === 'mismatch' && step.on_mismatch === 'retry' && cmd.attempts + 1 < step.max_attempts) {
        await advance(followup, true)
        continue
      }
      await db.prepare(`UPDATE local_followups
        SET status = ?, evidence_at = ?, evidence_value = ?, expires_at = ?
        WHERE scope = ? AND id = ? AND status = 'waiting'`)
        .bind(result === 'match' ? 'awaiting_approval' : 'closed', evidence?.timestamp ?? followup.evidence_at,
          evidence?.value ?? followup.evidence_value, qualifies ? Math.min(evidence.timestamp + FRESH_MS, cmd.until ?? Infinity) : null, scope, followup.id).run()
    }
  }

  function tick() {
    if (active) return
    active = poll().catch(() => console.error('local monitor polling failed')).finally(() => { active = undefined })
  }

  return {
    async start() {
      await db.batch([
        db.prepare(MONITOR_SCHEMA),
        db.prepare(FOLLOWUP_SCHEMA),
        db.prepare("UPDATE local_followups SET status = 'unknown' WHERE scope = ? AND status = 'sending'").bind(scope),
      ])
      timer = setInterval(tick, POLL_MS)
      timer.unref()
      tick()
    },
    async stop() {
      clearInterval(timer)
      stop.abort()
      await active
    },
    async list() {
      return (await db.prepare('SELECT * FROM local_monitors WHERE scope = ?').bind(scope).all<Monitor>()).results
    },
    async followups() {
      return (await db.prepare('SELECT * FROM local_followups WHERE scope = ? ORDER BY due_at DESC LIMIT 100')
        .bind(scope).all<Followup>()).results
    },
    async create(input: NonNullable<ReturnType<typeof parseMonitor>>) {
      const id = randomUUID()
      await db.prepare(`INSERT INTO local_monitors
        (scope, id, device_id, entity_id, threshold, delay_seconds, command)
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM local_monitors WHERE scope = ?) < 10`)
        .bind(scope, id, input.device_id, input.entity_id, input.threshold, input.delay_seconds, input.command, scope).run()
      return (await db.prepare('SELECT id FROM local_monitors WHERE scope = ? AND id = ?').bind(scope, id).first()) ? id : null
    },
    async remove(id: string) {
      const [removed] = await db.batch([
        db.prepare('DELETE FROM local_monitors WHERE scope = ? AND id = ?').bind(scope, id),
        db.prepare(`UPDATE local_followups SET status = 'closed'
          WHERE scope = ? AND monitor_id = ? AND status IN ('waiting', 'awaiting_approval', 'verifying')`).bind(scope, id),
      ])
      return removed.meta.changes > 0
    },
    async decide(id: string, approve: boolean) {
      if (approve) {
        const monitor = await db.prepare(`SELECT m.*, f.command AS pending, f.due_at AS due FROM local_monitors m
          JOIN local_followups f ON m.scope = f.scope AND m.id = f.monitor_id
          WHERE f.scope = ? AND f.id = ? AND f.status = 'awaiting_approval' AND f.expires_at > ?`)
          .bind(scope, id, Date.now()).first<Monitor & { pending: string; due: number }>()
        if (!monitor) return null
        const evidence = await evaluate(monitor).catch(() => null)
        if (!evidence || !evidence.met || evidence.timestamp < monitor.due ||
          await checkStep(monitor, monitor.pending, monitor.due) !== 'match') return 'unverified'
      }
      const claim = await db.prepare(`UPDATE local_followups SET status = ?
        WHERE scope = ? AND id = ? AND status = 'awaiting_approval' AND expires_at > ?
        AND NOT EXISTS (SELECT 1 FROM local_followups busy
          WHERE busy.scope=local_followups.scope AND busy.device_id=local_followups.device_id
          AND busy.status IN ('sending','verifying','unknown')
          AND json_extract(busy.command,'$.entity_key')=json_extract(local_followups.command,'$.entity_key')
          AND ?='sending')
        RETURNING device_id, command`).bind(approve ? 'sending' : 'rejected', scope, id, Date.now(),approve ? 'sending' : 'rejected')
        .first<Pick<Followup, 'device_id' | 'command'>>()
      if (!claim) return null
      if (!approve) return 'rejected'
      let status = 'unknown'
      try {
        const { entity_key, value } = JSON.parse(claim.command)
        const response = await request(claim.device_id, 'commands', JSON.stringify({ entity_key, value }))
        if (response.ok) {
          const result = await response.json() as { data?: { accepted?: boolean } }
          if (result.data?.accepted === true) status = 'accepted'
        } else {
          await response.body?.cancel()
        }
      } catch {
        // A lost response can follow a successful dispatch. Never resend.
      }
      const cmd = JSON.parse(claim.command)
      if (status === 'accepted' && cmd.steps) {
        cmd.remaining--
        await db.prepare(`UPDATE local_followups SET status='verifying',command=?,due_at=?,expires_at=NULL
          WHERE scope=? AND id=? AND status='sending'`).bind(JSON.stringify(cmd), Date.now(), scope, id).run()
        return 'verifying'
      }
      await db.prepare("UPDATE local_followups SET status = ? WHERE scope = ? AND id = ? AND status = 'sending'")
        .bind(status, scope, id).run()
      return status
    },
  }
}

export type LocalMonitors = ReturnType<typeof createLocalMonitors>
