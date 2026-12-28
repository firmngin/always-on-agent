import { createHash, randomUUID } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isTimeZone, nextCronOccurrenceMs } from '../../../worker-cf/src/runtime/timezone.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import { sourceKinds, sourceSchema } from './sources.ts'
import { JOB_SCHEMA, SCHEDULE_SCHEMA } from './queue.ts'
import { MONITOR_SCHEMA, FOLLOWUP_SCHEMA } from './monitor.ts'
import type { ChannelAgentConfig } from './config.ts'

type Row = Record<string, unknown>
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

const operators = ['gte', 'gt', 'lt', 'lte', 'eq', 'neq']
function convertRule(row: Row, plans: Row[], states: Row[], entities: Row[]) {
  if (!['threshold', 'sustained'].includes(String(row.kind)) || !['simple','adaptive'].includes(String(row.strategy)) ||
    (row.strategy === 'adaptive' && !row.adaptive) ||
    typeof row.device_id !== 'string' || !uuid.test(row.device_id)) return null
  const conditions = Array.isArray(row.conditions) && row.conditions.length ? row.conditions :
    [{ entity_id: row.entity_id, operator: row.operator, value: row.value }]
  if (!conditions.every(c => uuid.test(c.entity_id) && operators.includes(c.operator) &&
      typeof c.value === 'string' && c.value.trim() && (Number.isFinite(Number(c.value)) || ['eq','neq'].includes(c.operator)))) return null
  const state = states.find(item => item.monitor_id === row.id && item.device_id === row.device_id)
  const base = { device: row.device_id, entity: conditions[0].entity_id, threshold: Number.isFinite(Number(conditions[0].value)) ? Number(conditions[0].value) : 0,
    above: state?.status === 'triggered' ? 1 : 0 }
  const rule = { conditions, adaptive: row.adaptive, origin: state?.pending_origin, logic: row.logic, operator: conditions[0].operator,
    duration: row.kind === 'sustained' ? Number(row.duration_seconds) : 0,
    since: state?.status === 'pending' ? Date.parse(String(state.pending_since)) : null }
  if (!Number.isSafeInteger(rule.duration) || rule.duration < 0) return null
  const active = plans.filter(item => item.monitor_id === row.id && item.enabled === true)
  if (!active.length) return { ...base, command: JSON.stringify({ ...rule, notify: true }), delay: 0, plan: null }
  const [plan] = active
  if (row.adaptive || active.length !== 1 || plan.status !== 'active' || (plan.device_id && plan.device_id !== row.device_id) ||
    !Array.isArray(plan.steps) || !plan.steps.length) return null
  const until = plan.expires_at ? Date.parse(String(plan.expires_at)) : null
  if (until !== null && !Number.isFinite(until)) return null
  const mandate = plan.mandate as { action_targets?: string[]; controls?: { entity_key: string; values: string[] }[]; max_actions?: number }
  function resolve(key: string) {
    const matches = entities.filter(e => e.device_id === row.device_id && e.key === key)
    return matches.length === 1 && uuid.test(String(matches[0].id)) ? matches[0].id : null
  }
  const steps = []
  for (const step of plan.steps) {
    if (!Number.isSafeInteger(step.wait_seconds) || step.wait_seconds < 0 ||
        !['retry','continue','stop'].includes(step.on_mismatch || 'continue') ||
        (step.on_mismatch === 'retry' && !(step.recheck_seconds > 0 && step.max_attempts > 0))) return null
    const entity = step.entity_key ? resolve(step.entity_key) : null
    if (step.entity_key && (!entity || !operators.includes(step.operator))) return null
    const action = step.action
    if (action && (action.kind !== 'control' || !resolve(action.entity_key) ||
        typeof action.value !== 'string' || !action.value.trim())) return null
    steps.push({ ...step, entity, target: action ? resolve(action.entity_key) : null })
  }
  if (steps.some(step => step.action) && !(Number(mandate?.max_actions) > 0)) return null
  // Every action requires a new explicit human grant, even for previously mandated targets.
  return { ...base, delay: steps[0].wait_seconds, plan: plan.id,
    command: JSON.stringify({ ...rule, steps, until, index: 0, attempts: 0, remaining: mandate?.max_actions ?? 0, plan_id: plan.id,
      ...steps[0].action }) }
}
function scheduleTiming(row: Row, now: number) {
  const last = Date.parse(String(row.last_occurrence_at))
  const due = Date.parse(String(row.next_due_at))
  const floor = Number.isFinite(last) ? Math.max(last, now) : now
  if (row.schedule_kind === 'cron' && typeof row.cron_expression === 'string' &&
    typeof row.timezone === 'string' && isTimeZone(row.timezone)) {
    return { cron: row.cron_expression, zone: row.timezone, due: nextCronOccurrenceMs(row.cron_expression, row.timezone, floor) }
  }
  if (row.schedule_kind === 'interval' && typeof row.interval_seconds === 'number' &&
    Number.isSafeInteger(row.interval_seconds) && row.interval_seconds > 0) {
    const period = row.interval_seconds * 1000
    const anchor = Number.isFinite(due) ? due : Number.isFinite(last) ? last : now
    const next = anchor > floor ? anchor : anchor + (Math.floor((floor - anchor) / period) + 1) * period
    return { cron: '@interval:' + row.interval_seconds, zone: 'UTC', due: next }
  }
  const once = Date.parse(String(row.run_at))
  if (row.schedule_kind === 'once' && once > floor) return { cron: '@once', zone: 'UTC', due: once }
  return null
}

const tables = [
  'agent_schedules', 'agent_monitors', 'agent_monitor_followups', 'agent_monitor_followup_runs',
  'agent_device_commands', 'agent_run_approvals', 'runs', 'always_on_tool_calls', 'always_on_tool_deferrals',
] as const

function needsReview(table: string, row: Row) {
  const status = String(row.status)
  switch (table) {
    case 'agent_monitors':
    case 'agent_monitor_followups':
    case 'agent_schedules': return row.enabled === true
    case 'agent_monitor_followup_runs':
    case 'runs': return !['failed', 'succeeded', 'cancelled'].includes(status)
    case 'agent_device_commands': return ['held', 'pending', 'sent'].includes(status)
    case 'agent_run_approvals': return status === 'pending'
    case 'always_on_tool_calls': return ['reserved', 'unsettled'].includes(status)
    case 'always_on_tool_deferrals': return ['pending', 'resuming'].includes(status)
    default: return false
  }
}

export async function convertSnapshot(db: D1DatabaseLike, config: ChannelAgentConfig, dataDir: string, raw: string, integrated: boolean) {
  const scope = JSON.stringify([config.workspace_id, config.id])
  const snapshot = JSON.parse(raw)
  const digest = createHash('sha256').update(raw.trim()).digest('hex')
  await db.batch([
    ...sourceSchema.map(sql => db.prepare(sql)),
    db.prepare(SCHEDULE_SCHEMA),
    db.prepare(JOB_SCHEMA),
    db.prepare(MONITOR_SCHEMA),
    db.prepare(FOLLOWUP_SCHEMA),
    db.prepare(`CREATE TABLE IF NOT EXISTS local_workflow_imports (
      scope TEXT NOT NULL, source TEXT NOT NULL, source_id TEXT NOT NULL, state TEXT NOT NULL,
      payload TEXT NOT NULL, PRIMARY KEY(scope, source, source_id))`),
    db.prepare('CREATE TABLE IF NOT EXISTS local_conversions (scope TEXT PRIMARY KEY, digest TEXT NOT NULL)'),
  ])
  const previous = await db.prepare('SELECT digest FROM local_conversions WHERE scope=?').bind(scope).first<{ digest: string }>()
  if (previous && previous.digest !== digest) throw new Error('Conflicting workflow conversion')
  {
    const resolved = new Set<string>()
    if (previous) {
      const prior = await db.prepare("SELECT source,source_id FROM local_workflow_imports WHERE scope=? AND state!='review'")
        .bind(scope).all<{source: string; source_id: string}>()
      for (const item of prior.results) resolved.add(item.source + ':' + item.source_id)
    }
    const statements = []
    const now = Date.now()
    const convertedPlans = new Map<unknown, string>()
    const restoredCommands = new Set<unknown>()
    for (const table of tables) {
      const rows = snapshot[table]
      if (rows !== null && !Array.isArray(rows)) throw new Error('Missing snapshot section: ' + table)
      for (const row of (rows ?? []) as Row[]) {
        if (row.agent_id !== config.id || (table !== 'runs' && row.workspace_id !== config.workspace_id)
          || typeof row.id !== 'string') throw new Error('Invalid workflow ownership in ' + table)
        const sourceRow = table === 'agent_monitors' && sourceKinds.has(String(row.kind))
        if (resolved.has(table + ':' + row.id) && !sourceRow) {
          if (table === 'agent_monitors') {
            const existing = await db.prepare('SELECT command FROM local_monitors WHERE scope=? AND id=?')
              .bind(scope,row.id).first<{command: string}>()
            if (existing) {
              const saved = JSON.parse(existing.command)
              for (const cmd of saved.plans ?? [saved]) {
                if (cmd.plan_id) convertedPlans.set(cmd.plan_id,JSON.stringify(cmd))
              }
            }
          }
          continue
        }
        let state = needsReview(table, row) ? 'review' : 'inactive'
        if (table === 'agent_run_approvals' && row.status === 'pending' && Date.parse(String(row.expires_at)) <= now)
          state = 'expired'
        if (table === 'runs' && row.status === 'waiting_approval' &&
            snapshot.agent_run_approvals?.some((a: Row) => a.run_id === row.id && a.status === 'pending' &&
              Date.parse(String(a.expires_at)) <= now)) state = 'expired'
        if (table === 'agent_monitors' && snapshot.agent.enabled && row.enabled && row.status === 'active' &&
            sourceKinds.has(String(row.kind))) {
          const previousState = await db.prepare("SELECT state FROM local_workflow_imports WHERE scope=? AND source='agent_monitors' AND source_id=?")
            .bind(scope,row.id).first<{state:string}>()
          if (previousState?.state === 'deleted') continue
          let targets: Row[] = (snapshot.agent_monitor_source_states ?? []).filter((r: Row) =>
            r.monitor_id === row.id && r.agent_id === config.id && r.workspace_id === config.workspace_id &&
            r.kind === row.kind && r.version === row.version && typeof r.source_key === 'string')
          const configData = row.source_config as {merchant_ids?:string[];tool?:string} | null
          const keys = row.kind === 'merchant_transaction' ? (configData?.merchant_ids ?? []).map(id=>'merchant:'+id) :
            [row.kind === 'external_tool' ? 'tool:' + (configData?.tool ?? '').trim().toLowerCase() : row.kind === 'report' ? 'report' :
              row.kind === 'ai_credit' ? 'credit' : 'workspace']
          if (row.kind === 'revenue') {
            // The legacy query compares the combined merchant set once per period.
            const current = targets.find(t => t.period_key) ?? targets[0]
            targets = [{ ...current,source_key:'workspace' }]
            statements.push(db.prepare("DELETE FROM local_sources WHERE scope=? AND monitor=? AND target<>'workspace'").bind(scope,row.id))
          }
          for (const key of keys) {
            if (!targets.some(t=>t.source_key===key)) targets.push({source_key:key,cursor_at:row.updated_at ?? row.created_at})
          }
          for (const target of targets) {
            if (row.kind === 'merchant_transaction' && !target.cursor_at) throw new Error('Missing transaction cursor')
            statements.push(db.prepare(`INSERT INTO local_sources VALUES (?,?,?,?,?,?,?,?,0)
              ON CONFLICT(scope,monitor,target) DO UPDATE SET rule=excluded.rule`)
              .bind(scope,row.id,String(target.source_key),JSON.stringify({kind:row.kind,owner:snapshot.agent.user_id,source_config:row.source_config,
                operator:row.operator,value:row.value,count_threshold:row.count_threshold,window_seconds:row.window_seconds}),
                Date.parse(String(target.cursor_at ?? target.last_evidence_at)) || 0,String(target.cursor_id ?? ''),
                String(target.period_key ?? ''),Number(target.status === 'triggered')))
            if (target.cursor_at) statements.push(db.prepare(`INSERT OR IGNORE INTO local_source_poll(scope,monitor,target,stamp)
              VALUES (?,?,?,?)`).bind(scope,row.id,String(target.source_key),String(target.cursor_at)))
          }
          const connected = await db.prepare(`SELECT COUNT(*) AS n FROM local_sources LEFT JOIN local_source_poll
            USING(scope,monitor,target) WHERE scope=? AND monitor=? AND healthy=1 AND due>=?`)
            .bind(scope,row.id,Date.now()-60000).first<{n:number}>()
          if (targets.length && targets.length === connected?.n) state = 'converted'
        }
        if (table === 'agent_monitors' && integrated && snapshot.agent.enabled && row.enabled && row.status === 'active') {
          if (['availability','offline_reminder','flapping'].includes(String(row.kind)) && row.strategy === 'simple' &&
              !row.adaptive && !snapshot.agent_monitor_followups?.some((p: Row) => p.monitor_id === row.id && p.enabled)) {
            const targets: Row[] = (snapshot.entities ?? []).filter((e: Row) => e.type === 'availability' &&
              uuid.test(String(e.id)) && uuid.test(String(e.device_id)) &&
              (row.device_id === e.device_id || (!row.device_id && row.kind === 'availability')))
            for (const target of targets) {
              const prior = snapshot.agent_monitor_states?.find((m: Row) => m.monitor_id === row.id && m.device_id === target.device_id)
              const link = { kind: row.kind, source: row.id, notify: true, operator: row.operator, value: row.value,
                window: Number(row.window_seconds) * 1000, count: row.count_threshold, repeat: Number(row.repeat_seconds) * 1000,
                cursor: Date.parse(prior?.updated_at ?? row.updated_at) || now,
                start: Date.parse(prior?.window_start), changes: prior?.transition_count ?? 0, due: Date.parse(prior?.due_at) }
              statements.push(db.prepare(`INSERT INTO local_monitors
                (scope,id,device_id,entity_id,threshold,delay_seconds,command,above) VALUES (?,?,?,?,0,0,?,?)`)
                .bind(scope, row.device_id ? row.id : randomUUID(),String(target.device_id),String(target.id),
                  JSON.stringify(link),prior?.status === 'triggered' ? 1 : 0))
            }
            if (targets.length) state = 'converted'
          }
          const plans: Row[] = (snapshot.agent_monitor_followups ?? []).filter((p: Row) => p.monitor_id === row.id && p.enabled)
          const rules = (plans.length ? plans.map(p => [p]) : [[]]).map(group =>
            convertRule(row,group,snapshot.agent_monitor_states ?? [],snapshot.entities ?? []))
          const rule = rules[0]
          if (rule && rules.every(Boolean)) {
            const commands = rules.map(item => JSON.parse(item!.command))
            const command = rules.length === 1 ? rule.command : JSON.stringify({ ...commands[0], plans: commands })
            statements.push(db.prepare(`INSERT INTO local_monitors
              (scope,id,device_id,entity_id,threshold,delay_seconds,command,above) VALUES (?,?,?,?,?,?,?,?)`)
              .bind(scope, row.id, rule.device, rule.entity, rule.threshold, rule.delay, command, rule.above))
            for (const item of rules) if (item?.plan) convertedPlans.set(item.plan, item.command)
            state = 'converted'
          }
        }
        if (table === 'agent_monitor_followups' && convertedPlans.has(row.id)) state = 'converted'
        if (table === 'agent_monitor_followup_runs' && convertedPlans.has(row.followup_id)) {
          const plan = snapshot.agent_monitor_followups.find((p: Row) => p.id === row.followup_id)
          const monitor = snapshot.agent_monitors.find((m: Row) => m.id === row.monitor_id)
          const episode = snapshot.agent_monitor_states?.find((m: Row) => m.monitor_id === row.monitor_id &&
            m.device_id === row.device_id && m.status === 'triggered' && m.episode === row.episode)
          const cmd = JSON.parse(convertedPlans.get(row.followup_id)!)
          const index = Number(row.step_index)
          const step = cmd.steps[index]
          const linked = snapshot.agent_device_commands?.find((c: Row) => c.id === row.waiting_on_command_id &&
            c.run_id === row.id && c.device_id === row.device_id && c.followup_id === plan.id &&
            step?.action &&
            c.entity_id === step?.target && c.desired_value === step?.action?.value &&
            c.monitor_version === monitor?.version && c.followup_version === plan.version)
          const held = linked?.status === 'held' && linked.hold_reason === 'approval_required' && !linked.sent_at &&
            linked.send_attempts === 0 && row.status === 'waiting'
          const sent = linked?.status === 'sent' && row.status === 'verifying' && linked.sent_at
          const pending = linked?.status === 'pending' && row.status === 'verifying' && !linked.sent_at && linked.send_attempts === 0
          const until = Math.min(Date.parse(String(row.expires_at)), cmd.until ?? Infinity,
            linked ? Date.parse(linked.expires_at) : Infinity)
          const due = sent ? Date.parse(linked.sent_at) : held || pending ? now : Date.parse(String(row.due_at))
          if (step && episode && monitor && plan.monitor_id === monitor.id && row.device_id === monitor.device_id &&
            row.followup_version === plan.version && row.monitor_version === monitor.version &&
            ((row.status === 'waiting' && !row.waiting_on_command_id) || held || pending || sent) &&
            until > now && Number.isFinite(due)) {
            const command = { ...cmd, index, attempts: row.step_attempt, until,
              remaining: cmd.remaining - Number(row.actions_used) + (held || pending ? 1 : 0), entity_key: step.action?.entity_key, value: step.action?.value }
            statements.push(db.prepare(`INSERT INTO local_followups
              (scope,id,monitor_id,device_id,command,status,due_at,evidence_at,evidence_value)
              VALUES (?,?,?,?,?,?,?,?,?)`).bind(scope,row.id,String(row.monitor_id),String(row.device_id),
              JSON.stringify(command),sent ? 'verifying' : 'waiting',due,now,Number(episode.last_value) || 0))
            state = 'converted'
            if (linked) restoredCommands.add(linked.id)
          }
        }
        if (table === 'agent_device_commands' && restoredCommands.has(row.id)) state = 'converted'
        if (table === 'runs' && row.status === 'queued' && !row.started_at && snapshot.agent.enabled &&
            row.task_prompt_snapshot === config.task_prompt && row.model_snapshot === config.model &&
            !snapshot.agent_run_approvals?.some((a: Row) => a.run_id === row.id) &&
            !snapshot.always_on_tool_calls?.some((a: Row) => a.run_id === row.id) &&
            !snapshot.agent_run_dispatches?.some((a: Row) => a.run_id === row.id && (a.attempt_count !== 0 || a.delivered_at))) {
          const message = snapshot.messages?.find((m: Row) => m.id === String(row.message_id) &&
            m.conversation_id === row.conversation_id && m.status === 'queued' && m.role === 'user')
          const scheduled = row.source === 'cloudflare_cron'
          let content = message?.content
          if (message?.storage_key) {
            const parts = await db.prepare(`SELECT value FROM chat_messages WHERE workspace_id=? AND agent_id=?
              AND conversation_id=? AND message_key=? ORDER BY part`).bind(config.workspace_id, config.id,
              message.conversation_id, message.storage_key).all<{ value: string }>()
            content = JSON.parse(parts.results.map(p => p.value).join('')).content
          }
          if (message && (scheduled || row.source === 'interactive') && typeof content === 'string' && content.trim() &&
              !snapshot.messages.some((other: Row) => other.conversation_id === message.conversation_id &&
                BigInt(String(other.id)) > BigInt(message.id) && ['user','assistant'].includes(String(other.role)))) {
            const input = { app: scheduled ? 'local-schedule' : 'local-http',
              channelId: JSON.stringify([config.workspace_id, config.id, message.conversation_id]),
              messageId: 'legacy:' + row.id, text: content, imported: true }
            if (scheduled) statements.push(db.prepare(`INSERT OR IGNORE INTO channel_conversations
              (app,channel_id,conversation_id,agent_id,workspace_id,created_at) VALUES ('local-schedule',?,?,?,?,?)`)
              .bind(input.channelId,message.conversation_id,config.id,config.workspace_id,new Date(now).toISOString()))
            statements.push(db.prepare(`INSERT INTO local_chat_jobs (scope,id,input,status,created_at)
              VALUES (?,?,?,'queued',?)`).bind(scope,row.id,JSON.stringify(input),Date.parse(String(row.created_at))))
            state = 'converted'
          }
        }
        if (table === 'agent_schedules' && row.enabled === true && snapshot.agent.enabled === true) {
          const timing = scheduleTiming(row, now)
          const payload = typeof row.payload === 'string' ? JSON.parse(row.payload || '{}') : row.payload
          const content = String(payload?.task ?? '').trim() || 'Run your scheduled task now.'
          if (timing && config.task_prompt === snapshot.agent.task_prompt && config.model === snapshot.agent.model) {
            if (typeof row.conversation_id === 'string' && snapshot.threads?.some((t: Row) => t.id === row.conversation_id)) {
              statements.push(db.prepare(`INSERT INTO channel_conversations
                (app,channel_id,conversation_id,agent_id,workspace_id,created_at) VALUES ('local-schedule',?,?,?,?,?)`)
                .bind(JSON.stringify([scope,row.id]),row.conversation_id,config.id,config.workspace_id,new Date(now).toISOString()))
            }
            statements.push(db.prepare(`INSERT INTO local_chat_schedules
              (scope, id, content, cron, timezone, due_at) VALUES (?, ?, ?, ?, ?, ?)`)
              .bind(scope, row.id, content, timing.cron, timing.zone, timing.due))
            state = 'converted'
          }
        }
        statements.push(db.prepare(`INSERT INTO local_workflow_imports VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(scope,source,source_id) DO UPDATE SET state=excluded.state WHERE state='review'`)
          .bind(scope, table, row.id, state, JSON.stringify(row)))
      }
    }
    if (!previous) statements.push(db.prepare('INSERT INTO local_conversions VALUES (?, ?)').bind(scope, digest))
    if (statements.length) await db.batch(statements)
  }
  await refreshReport(db,config,dataDir,digest,tables.reduce((sum, table) => sum + (snapshot[table]?.length ?? 0), 0))
}

export async function refreshReport(db:D1DatabaseLike, config:ChannelAgentConfig, dataDir:string, digest?:string, expected?:number) {
  const scope = JSON.stringify([config.workspace_id,config.id])
  if (!digest) {
    if (!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_conversions'").first()) return
    const stored = await db.prepare('SELECT digest FROM local_conversions WHERE scope=?').bind(scope).first<{digest:string}>()
    if (!stored) return
    digest = stored.digest
  }
  await db.prepare(`UPDATE local_workflow_imports SET state='expired'
    WHERE scope=? AND state='review' AND source IN ('runs','agent_run_approvals') AND EXISTS (
      SELECT 1 FROM local_workflow_imports a WHERE a.scope=local_workflow_imports.scope AND a.source='agent_run_approvals'
        AND a.state IN ('review','expired') AND json_extract(a.payload,'$.status')='pending'
        AND julianday(json_extract(a.payload,'$.expires_at'))<=julianday('now')
        AND ((local_workflow_imports.source='agent_run_approvals' AND a.source_id=local_workflow_imports.source_id) OR
          (local_workflow_imports.source='runs' AND json_extract(local_workflow_imports.payload,'$.status')='waiting_approval'
            AND json_extract(a.payload,'$.run_id')=local_workflow_imports.source_id)))`).bind(scope).run()
  await db.prepare(`UPDATE local_workflow_imports AS w SET state=CASE WHEN EXISTS (
    SELECT 1 FROM local_sources s LEFT JOIN local_source_poll p USING(scope,monitor,target)
      WHERE s.scope=w.scope AND s.monitor=w.source_id AND (COALESCE(p.healthy,0)=0 OR p.due<?)
    ) THEN 'review' ELSE 'converted' END
    WHERE w.scope=? AND w.source='agent_monitors' AND w.state IN ('review','converted')
      AND EXISTS (SELECT 1 FROM local_sources s WHERE s.scope=w.scope AND s.monitor=w.source_id)`)
    .bind(Date.now()-60000,scope).run()
  const { results } = await db.prepare(`SELECT source, source_id FROM local_workflow_imports
    WHERE scope=? AND state IN ('review','unknown','dispatching')`).bind(scope).all()
  const { results: counts } = await db.prepare(`SELECT source,state,COUNT(*) AS total FROM local_workflow_imports
    WHERE scope=? GROUP BY source,state ORDER BY source,state`).bind(scope).all<{source: string; state: string; total: number}>()
  const total = counts.reduce((sum, item) => sum + item.total, 0)
  if (expected !== undefined && total !== expected) {
    throw new Error('Incomplete local workflow inventory')
  }
  const report = { version: 2, workspace_id: config.workspace_id, agent_id: config.id, digest, total, counts, review: results }
  const temporary = join(dataDir, 'conversion-report-' + randomUUID() + '.tmp')
  writeFileSync(temporary, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' })
  renameSync(temporary, join(dataDir, 'conversion-report.json'))
  if (expected !== undefined && results.length) console.warn('Imported workflows requiring review:', results.length)
}
