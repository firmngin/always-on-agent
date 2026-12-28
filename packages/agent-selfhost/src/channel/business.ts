import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { D1DatabaseLike } from '../sqlite.ts'
import { observeSource, sourceSchema } from './sources.ts'

export type Endpoint = { url: string; token: string }
export function localEndpoints(dir: string, scope: string) {
  const file = join(dir,'local-integrations.json')
  const result = { observations: new Map<string,Endpoint>(), actions: new Map<string,Endpoint>() }
  if (!existsSync(file)) return result
  const config = JSON.parse(readFileSync(file,'utf8'))
  if (JSON.stringify([config.workspace_id,config.agent_id]) !== scope) throw new Error('Integration scope mismatch')
  for (const group of ['observations','actions'] as const) {
    for (const [name,endpoint] of Object.entries<Endpoint>(config[group] ?? {})) {
      const url = new URL(endpoint.url)
      if (url.protocol !== 'https:' || url.username || url.password || !endpoint.token?.trim())
        throw new Error('Local integrations require authenticated HTTPS endpoints')
      result[group].set(name,endpoint)
    }
  }
  return result
}

type Source = { monitor:string; target:string; rule:string; cursor:number; last_id:string; period:string; revision:number; stamp:string|null }
type Measurement = { id:string; at:string; value?:unknown; period?:string; report?:string }
export function businessReader(db:D1DatabaseLike, scope:string, observations:Map<string,Endpoint>,
  integration?:{ origin:string;token:string },refresh?:()=>Promise<void>) {
  const stop = new AbortController()
  let timer: ReturnType<typeof setInterval> | undefined
  let active: Promise<void> | undefined
  async function read(row:Source) {
    const rule = JSON.parse(row.rule)
    const external = rule.kind === 'external_tool'
    const {merchant_ids,period,compare,failure_scope,include,condition_metric} = rule.source_config ?? {}
    const config = {merchant_ids,period,compare,failure_scope,include,condition_metric}
    const endpoint = external ? observations.get(row.monitor) : integration &&
      { url: new URL('/api/saas/v1/business/measurements',integration.origin).href,token:integration.token }
    if (!endpoint) throw new Error('Missing integration')
    const workspace = JSON.parse(scope)[0]
    const query: Record<string,unknown> = { workspace,owner:rule.owner,kind:rule.kind,window:rule.window_seconds,config }
    if (rule.kind === 'merchant_transaction') {
      if (!row.target.startsWith('merchant:')) throw new Error('Invalid merchant')
      config.merchant_ids = [row.target.slice(9)]
      query.after = row.stamp ?? new Date(row.cursor).toISOString()
      query.after_id = row.last_id
    }
    const headers: Record<string,string> = { authorization:'Bearer ' + endpoint.token }
    if (!external) headers['content-type'] = 'application/json'
    const response = await fetch(endpoint.url, {
      method:external ? 'GET' : 'POST', redirect:'error',
      headers,
      body:external ? undefined : JSON.stringify(query),
      signal:AbortSignal.any([stop.signal,AbortSignal.timeout(15000)]),
    })
    if (!response.ok) { await response.body?.cancel(); throw new Error('Measurement unavailable') }
    const body = await response.json() as {items:Measurement[]}
    if (!Array.isArray(body.items) || (!body.items.length && rule.kind !== 'merchant_transaction'))
      throw new Error('Invalid measurement response')
    for (const item of body.items) {
      if (item.period && item.period === row.period) continue
      if (external && item.id === row.last_id && Date.parse(item.at) === row.cursor) {
        if (rule.window_seconds && Date.now()-row.cursor > rule.window_seconds*1000) throw new Error('Stale observation')
        continue
      }
      if (!await observeSource(db,scope,{ ...item,monitor:row.monitor,target:row.target })) throw new Error('Rejected measurement')
    }
    return rule.kind === 'merchant_transaction' && body.items.length === 200 ? 2 :
      Math.min(86400,Math.max(60,Number(rule.source_config?.check_interval_seconds) || 300))
  }
  async function poll() {
    const { results } = await db.prepare(`SELECT s.*,p.stamp FROM local_sources s LEFT JOIN local_source_poll p
      USING(scope,monitor,target) WHERE s.scope=? AND COALESCE(p.due,0)<=? ORDER BY COALESCE(p.due,0) LIMIT 20`)
      .bind(scope,Date.now()).all<Source>()
    for (const row of results) {
      if (stop.signal.aborted) return
      const delay = await read(row).catch(() => 0)
      if (stop.signal.aborted) return
      await db.prepare(`INSERT INTO local_source_poll(scope,monitor,target,due,healthy) VALUES(?,?,?,?,?)
        ON CONFLICT(scope,monitor,target) DO UPDATE SET due=excluded.due,healthy=excluded.healthy`)
        .bind(scope,row.monitor,row.target,Date.now()+(delay || 60)*1000,Number(delay>0)).run()
    }
    if (results.length) await refresh?.()
  }
  function tick() {
    if (!active) active = poll().catch(() => console.error('Local business poll failed')).finally(() => {active=undefined})
  }
  return {
    poll,
    async start() {
      await db.batch(sourceSchema.map(sql => db.prepare(sql)))
      timer = setInterval(tick,10000)
      timer.unref()
      tick()
    },
    async stop() { clearInterval(timer); stop.abort(); await active },
  }
}
