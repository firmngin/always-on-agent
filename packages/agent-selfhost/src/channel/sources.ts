import type { D1DatabaseLike } from '../sqlite.ts'

export const sourceKinds = new Set(['merchant_transaction','automation_failure','ai_credit','report','revenue','external_tool'])
export const sourceSchema = [
  `CREATE TABLE IF NOT EXISTS local_source_poll (
    scope TEXT, monitor TEXT, target TEXT, stamp TEXT, due INTEGER DEFAULT 0, healthy INTEGER DEFAULT 0,
    PRIMARY KEY(scope,monitor,target))`,
  `CREATE TABLE IF NOT EXISTS local_sources (
    scope TEXT, monitor TEXT, target TEXT, rule TEXT NOT NULL, cursor INTEGER NOT NULL,
    last_id TEXT NOT NULL, period TEXT NOT NULL, triggered INTEGER NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY(scope,monitor,target))`,
  `CREATE TABLE IF NOT EXISTS local_source_events (
    scope TEXT, monitor TEXT, target TEXT, event_id TEXT, observed INTEGER, status TEXT, payload TEXT,
    PRIMARY KEY(scope,monitor,target,event_id))`,
]

export async function sources(db: D1DatabaseLike, scope: string) {
  await db.batch(sourceSchema.map(sql => db.prepare(sql)))
  const {results: items} = await db.prepare(`SELECT monitor,target,rule,cursor,last_id,period,triggered,revision,healthy,due
    FROM local_sources LEFT JOIN local_source_poll USING(scope,monitor,target) WHERE scope=?`).bind(scope).all()
  const {results: events} = await db.prepare(`SELECT monitor,target,event_id,observed,status,payload
    FROM local_source_events WHERE scope=? ORDER BY observed DESC LIMIT 100`).bind(scope).all()
  return {items, events}
}

// Only scoped measurements enter here. A source can report, never issue a device command.
export async function observeSource(db: D1DatabaseLike, scope: string, input: unknown) {
  if (!input || typeof input !== 'object') return false
  const {monitor,target,id,at,value,period,report} = input as Record<string,unknown>
  if (typeof monitor !== 'string' || typeof target !== 'string' || typeof id !== 'string' ||
      !id || id.length > 160 || typeof at !== 'string' || !at.endsWith('Z')) return false
  const observed = Date.parse(at)
  if (!Number.isFinite(observed) || observed > Date.now()) return false
  const exists = await db.prepare("SELECT name FROM sqlite_master WHERE name='local_sources' AND type='table'").first()
  if (!exists) return false
  const row = await db.prepare(`SELECT * FROM local_sources LEFT JOIN local_source_poll USING(scope,monitor,target)
    WHERE scope=? AND monitor=? AND target=?`)
    .bind(scope,monitor,target).first<{rule:string;cursor:number;last_id:string;period:string;triggered:number;revision:number;stamp:string|null}>()
  const fraction = (iso:string) => (iso.match(/\.(\d+)/)?.[1] ?? '').padEnd(9,'0')
  if (!row || observed < row.cursor) return false
  if (observed === row.cursor) {
    const prior = fraction(row.stamp ?? new Date(row.cursor).toISOString())
    if (fraction(at) < prior || (fraction(at) === prior && id <= row.last_id)) return false
  }
  const rule = JSON.parse(row.rule)
  const periodic = rule.kind === 'report' || rule.kind === 'revenue'
  const discrete = periodic || rule.kind === 'merchant_transaction'
  if (periodic && (typeof period !== 'string' || !period || period.length > 120 || period === row.period)) return false
  if (rule.kind === 'report' && (typeof report !== 'string' || !report.trim())) return false
  if (rule.kind === 'external_tool' && rule.window_seconds && observed < Date.now() - rule.window_seconds*1000) return false
  const threshold = rule.kind === 'automation_failure' ? rule.count_threshold : rule.value
  const unconditional = rule.kind === 'report' && !rule.source_config?.condition_metric
  if (!unconditional && typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return false
  const left = Number(value), right = Number(threshold)
  if (!unconditional && (!Number.isFinite(left) || !Number.isFinite(right)) &&
      !(rule.kind === 'external_tool' && ['eq','neq'].includes(rule.operator))) return false
  const equal = Number.isFinite(left) && Number.isFinite(right) ? left === right :
    String(value).trim().toLowerCase() === String(threshold).trim().toLowerCase()
  const comparisons: Record<string,boolean> = { gt:left>right,gte:left>=right,lt:left<right,lte:left<=right,eq:equal,neq:!equal }
  const met = unconditional || comparisons[rule.operator] === true
  const event = discrete ? met : met !== Boolean(row.triggered)
  const statements = []
  if (event) statements.push(db.prepare(`INSERT INTO local_source_events
    SELECT scope,monitor,target,?,?,?,? FROM local_sources WHERE scope=? AND monitor=? AND target=? AND revision=?`)
    .bind(periodic ? String(period) : id,observed,met ? 'reported' : 'recovered',JSON.stringify({value,report}),
      scope,monitor,target,row.revision))
  statements.push(db.prepare(`INSERT INTO local_source_poll(scope,monitor,target,stamp)
    SELECT scope,monitor,target,? FROM local_sources WHERE scope=? AND monitor=? AND target=? AND revision=?
    ON CONFLICT(scope,monitor,target) DO UPDATE SET stamp=excluded.stamp`).bind(at,scope,monitor,target,row.revision))
  statements.push(db.prepare(`UPDATE local_sources SET cursor=?,last_id=?,period=?,triggered=?,revision=revision+1
    WHERE scope=? AND monitor=? AND target=? AND revision=?`).bind(observed,id,periodic ? String(period) : '',
      Number(!discrete && met),scope,monitor,target,row.revision))
  const results = await db.batch(statements)
  return results.at(-1)?.meta.changes === 1
}
