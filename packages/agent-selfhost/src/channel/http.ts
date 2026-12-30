import { createHash, timingSafeEqual } from 'node:crypto'
import { readBoundedRequestBody, RequestBodyTooLargeError } from '../../../worker-cf/src/runtime/bounded-body.ts'
import { isTimeZone, nextCronOccurrenceMs } from '../../../worker-cf/src/runtime/timezone.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import { parseChannelConfig, type ChannelAgentConfig } from './config.ts'
import type { ChannelQueue } from './queue.ts'
import type { LegacyActions } from './legacy.ts'
import { LOCAL_CHAT_PAGE, LOCAL_CHAT_SCRIPT } from './page.ts'
import { sources, observeSource } from './sources.ts'
import { parseMonitor, type LocalMonitors } from './monitor.ts'
import { ensureChannelSchema, importConversation, listConversations, loadHistory } from './store.ts'

const APP = 'local-http'
const THREAD = /^\/local\/v1\/threads\/([a-zA-Z0-9_-]{1,80})\/messages$/
const MESSAGE_ID = /^[a-zA-Z0-9_-]{1,80}$/
const digest = (value: string) => createHash('sha256').update(value).digest()

export interface ChannelHttpControl {
  registry?: import('./registry.ts').LocalRegistry
  orchestration?: import('./orchestration.ts').LocalOrchestration
  selected?: (id: string, request: Request) => Promise<Response | undefined>
  getConfig?: () => ChannelAgentConfig
  saveConfig?: (next: ChannelAgentConfig) => ChannelAgentConfig
  status?: () => Record<string, unknown>
}

export function createChannelHttp(
  db: D1DatabaseLike,
  config: ChannelAgentConfig,
  queue: ChannelQueue,
  token: string,
  monitors?: LocalMonitors,
  approvalToken?: string,
  legacy?: LegacyActions,
  refresh?: () => Promise<void>,
  control?: ChannelHttpControl,
): (request: Request) => Promise<Response | undefined> {
  const readConfig = () => control?.getConfig?.() ?? config
  const expected = digest(`Bearer ${token}`)
  const approvalCredential = approvalToken ? digest(approvalToken) : null
  const json = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { 'cache-control': 'no-store' } })

  return async request => {
    const path = new URL(request.url).pathname
    if (path === '/chats' || path === '/local/chats' || path === '/local/chat.js') {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
      const page = path !== '/local/chat.js'
      return new Response(page ? LOCAL_CHAT_PAGE : LOCAL_CHAT_SCRIPT, {
        headers: {
          'content-type': page ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        },
      })
    }
    const match = THREAD.exec(path)
    const threadList = path === '/local/v1/threads'
    const agentRoute = path === '/local/v1/agent'
    const statusRoute = path === '/local/v1/status'
    const migration = /^\/local\/v1\/threads\/([a-zA-Z0-9_-]{1,80})\/import$/.exec(path)
    const run = /^\/local\/v1\/runs\/([a-f0-9-]{36,64})$/.exec(path)
    const runs = path === '/local/v1/runs'
    const schedules = path === '/local/v1/schedules'
    const schedule = /^\/local\/v1\/schedules\/([a-f0-9-]{36})$/.exec(path)
    const source = path === '/local/v1/sources'
    const review = path === '/local/v1/migration'
    const rejectLegacy = /^\/local\/v1\/migration\/approvals\/([a-f0-9-]{36})\/(reject|inspect|approve)$/.exec(path)
    const monitorList = path === '/local/v1/monitors'
    const monitorId = /^\/local\/v1\/monitors\/([a-f0-9-]{36})$/.exec(path)
    const followups = path === '/local/v1/followups'
    const approval = /^\/local\/v1\/followups\/([a-f0-9-]{36})\/decision$/.exec(path)
    const agents = control?.registry && /^\/local\/v1\/agents(?:\/|$)/.test(path)
    const delegations = path === '/local/v1/delegations'
    const decision = /^\/local\/v1\/delegations\/([a-f0-9-]{36})\/decision$/.exec(path)
    if (!agents && !delegations && !decision && !statusRoute && !agentRoute && !threadList && !rejectLegacy && !source && !review && !match && !migration && !run && !runs && !schedules && !schedule && !monitorList && !monitorId && !followups && !approval) return undefined
    if (!timingSafeEqual(expected, digest(request.headers.get('authorization') ?? ''))) {
      return json({ error: 'UNAUTHORIZED' }, 401)
    }
    if (control?.registry && (agents || (agentRoute && await control.registry.hasDefaultOverride()))) {
      return control.registry.handle(request)
    }
    const selected = request.headers.get('x-local-agent-id') || config.id
    if (control?.orchestration && decision && request.method === 'POST') {
      if (!approvalCredential || !timingSafeEqual(approvalCredential, digest(request.headers.get('x-local-approval-token') ?? ''))) {
        return json({ error: 'APPROVAL_REQUIRED' }, 403)
      }
      try {
        const data = JSON.parse(new TextDecoder().decode(await readBoundedRequestBody(request, 4096)))
        return control.orchestration.decide(decision[1], data.decision, data.checkpoint_id)
      } catch { return json({ error: 'INVALID_DECISION' }, 400) }
    }
    if (delegations && request.method === 'GET' && control?.orchestration) {
      const thread = new URL(request.url).searchParams.get('thread_id') ?? ''
      if (!MESSAGE_ID.test(thread)) return json({ error: 'INVALID_THREAD' }, 400)
      return control.orchestration.list(JSON.stringify([config.workspace_id, selected, thread]))
    }
    if (decision || delegations) return json({ error: 'NOT_FOUND' }, 404)
    if (control?.selected && selected !== config.id && (match || threadList || runs || run || schedules || schedule)) {
      return control.selected(selected, request)
    }
    if (control?.registry && request.method === 'POST' && (match || schedules) && !(await control.registry.get(config.id))?.enabled) {
      return json({ error: 'UNAVAILABLE' }, 409)
    }
    const current = readConfig()
    const scope = JSON.stringify([config.workspace_id,config.id])
    if (statusRoute) {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
      return json(control?.status?.() ?? {
        mode: 'standalone',
        agent_id: current.id,
        workspace_id: current.workspace_id,
        integration_enabled: Boolean(monitors),
        business_enabled: false,
        approval_enabled: Boolean(approvalCredential),
        external_observations: 0,
        external_actions: 0,
        adapters: [],
      })
    }
    if (threadList) {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
      return json({ items: await listConversations(db, { workspaceId: config.workspace_id, agentId: config.id }, APP) })
    }
    if (agentRoute) {
      if (request.method === 'GET') return json({ agent: current })
      if (request.method !== 'PUT') return new Response(null, { status: 405, headers: { allow: 'GET, PUT' } })
      if (!control?.saveConfig) return json({ error: 'AGENT_EDIT_DISABLED' }, 503)
      if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        return json({ error: 'UNSUPPORTED_MEDIA_TYPE' }, 415)
      }
      let body: unknown
      try {
        body = JSON.parse(new TextDecoder().decode(await readBoundedRequestBody(request, 64 * 1024)))
      } catch (error) {
        return error instanceof RequestBodyTooLargeError
          ? json({ error: 'PAYLOAD_TOO_LARGE' }, 413)
          : json({ error: 'INVALID_JSON' }, 400)
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'INVALID_AGENT' }, 400)
      const patch = body as Record<string, unknown>
      if (patch.id !== undefined && patch.id !== config.id) {
        return json({ error: 'AGENT_ID_IMMUTABLE' }, 400)
      }
      if (patch.workspace_id !== undefined && patch.workspace_id !== config.workspace_id) {
        return json({ error: 'WORKSPACE_ID_IMMUTABLE' }, 400)
      }
      let validated: ChannelAgentConfig
      try {
        const candidate: Record<string, unknown> = {
          ...current,
          ...patch,
          id: config.id,
          workspace_id: config.workspace_id,
        }
        validated = parseChannelConfig({ agent: candidate })
        if (validated.timezone && !isTimeZone(validated.timezone)) {
          return json({ error: 'INVALID_TIMEZONE' }, 400)
        }
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'INVALID_AGENT' }, 400)
      }
      return json({ agent: control.saveConfig(validated) })
    }
    if (rejectLegacy) {
      if (request.method !== 'POST') return new Response(null,{status:405,headers:{allow:'POST'}})
      if (!approvalCredential || !timingSafeEqual(approvalCredential,digest(request.headers.get('x-local-approval-token') ?? ''))) {
        return json({ error: 'APPROVAL_AUTH_REQUIRED' },403)
      }
      if (rejectLegacy[2] !== 'reject') {
        const result = rejectLegacy[2] === 'inspect' ? await legacy?.inspect(rejectLegacy[1]) :
          await legacy?.approve(rejectLegacy[1],request.headers.get('x-approval-checkpoint') ?? '')
        if (result && rejectLegacy[2] === 'approve') await refresh?.()
        return result ? json(result) : json({error:'CHECKPOINT_OR_TOOL_UNAVAILABLE'},409)
      }
      const exists = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_workflow_imports'").first()
      if (!exists) return json({error:'APPROVAL_NOT_PENDING'},409)
      const result = await db.prepare(`WITH pending AS MATERIALIZED (
        SELECT a.source_id AS approval_id,r.source_id AS run_id FROM local_workflow_imports a
        JOIN local_workflow_imports r ON r.scope=a.scope AND r.source='runs'
          AND r.source_id=json_extract(a.payload,'$.run_id')
        WHERE a.scope=? AND a.source='agent_run_approvals' AND a.source_id=?
          AND r.state='review' AND a.state='review' AND json_extract(r.payload,'$.status')='waiting_approval'
          AND json_extract(a.payload,'$.status')='pending'
          AND julianday(json_extract(a.payload,'$.expires_at')) > julianday('now')
      ) UPDATE local_workflow_imports SET state=CASE source WHEN 'runs' THEN 'cancelled' ELSE 'rejected' END
        WHERE scope=? AND ((source='runs' AND source_id IN (SELECT run_id FROM pending)) OR
          (source='agent_run_approvals' AND source_id IN (SELECT approval_id FROM pending))) RETURNING source`)
        .bind(scope,rejectLegacy[1],scope).all()
      if (result.results.length === 2) await refresh?.()
      return result.results.length === 2 ? json({status:'rejected'}) : json({error:'APPROVAL_NOT_PENDING'},409)
    }
    if (source && request.method === 'GET') return json(await sources(db,scope))
    if (review) {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
      await refresh?.()
      const exists = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_workflow_imports'").first()
      if (!exists) return json({ items: [] })
      const { results } = await db.prepare(`SELECT source,source_id,state,
        json_extract(payload,'$.kind') AS kind, json_extract(payload,'$.status') AS status,
        json_extract(payload,'$.tool_name') AS tool, json_extract(payload,'$.expires_at') AS expires_at
        FROM local_workflow_imports WHERE scope=? AND state IN ('review','unknown','dispatching') ORDER BY source,source_id`)
        .bind(JSON.stringify([config.workspace_id,config.id])).all()
      return json({ items: results })
    }
    if (monitorList || monitorId || followups || approval) {
      if (!monitors) return json({ error: 'INTEGRATION_DISABLED' }, 503)
      if (monitorId) {
        if (request.method !== 'DELETE') return new Response(null, { status: 405, headers: { allow: 'DELETE' } })
        return await monitors.remove(monitorId[1]) ? new Response(null, { status: 204 }) : json({ error: 'NOT_FOUND' }, 404)
      }
      if (request.method === 'GET' && monitorList) return json({ items: await monitors.list() })
      if (followups) {
        if (request.method === 'GET') return json({ items: await monitors.followups() })
        return new Response(null, { status: 405, headers: { allow: 'GET' } })
      }
    }
    if (run || runs) {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
      if (!run) return json({ items: await queue.list() })
      const job = await queue.read(run[1])
      return job ? json(job) : json({ error: 'NOT_FOUND' }, 404)
    }
    if (schedule) {
      if (request.method !== 'DELETE') return new Response(null, { status: 405, headers: { allow: 'DELETE' } })
      return await queue.deleteSchedule(schedule[1])
        ? new Response(null, { status: 204 })
        : json({ error: 'NOT_FOUND' }, 404)
    }
    if (schedules && request.method === 'GET') return json({ items: await queue.schedules() })
    const channelId = JSON.stringify([config.workspace_id, config.id, (match ?? migration)?.[1]])
    if (match && request.method === 'GET') {
      await ensureChannelSchema(db)
      const thread = await db.prepare(
        'SELECT conversation_id FROM channel_conversations WHERE app = ? AND channel_id = ? AND workspace_id = ? AND agent_id = ?',
      ).bind(APP, channelId, config.workspace_id, config.id).first<{ conversation_id: string }>()
      const items = thread ? await loadHistory(db, {
        workspaceId: config.workspace_id,
        agentId: config.id,
        conversationId: thread.conversation_id,
        limit: current.history_limit,
      }) : []
      return json({ items })
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: migration ? 'POST' : 'GET, POST' } })
    }
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return json({ error: 'UNSUPPORTED_MEDIA_TYPE' }, 415)
    }
    let body: unknown
    try {
      body = JSON.parse(new TextDecoder().decode(await readBoundedRequestBody(request, 32 * 1024)))
    } catch (error) {
      return error instanceof RequestBodyTooLargeError
        ? json({ error: 'PAYLOAD_TOO_LARGE' }, 413)
        : json({ error: 'INVALID_JSON' }, 400)
    }
    if (source) return await observeSource(db,scope,body)
      ? json({ accepted: true }) : json({ error: 'INVALID_OR_STALE_OBSERVATION' },409)
    const input = body as { id?: unknown; content?: unknown; cron?: unknown; timezone?: unknown } | null
    if (monitorList && monitors) {
      const monitor = parseMonitor(body)
      if (!monitor) return json({ error: 'INVALID_MONITOR' }, 400)
      const id = await monitors.create(monitor)
      return id ? json({ id }, 201) : json({ error: 'MONITOR_LIMIT' }, 409)
    }
    if (approval && monitors) {
      if (!approvalCredential || !timingSafeEqual(approvalCredential, digest(request.headers.get('x-local-approval-token') ?? ''))) {
        return json({ error: 'APPROVAL_AUTH_REQUIRED' }, 403)
      }
      const decision = (body as { decision?: unknown } | null)?.decision
      if (decision !== 'approve' && decision !== 'reject') return json({ error: 'INVALID_DECISION' }, 400)
      const status = await monitors.decide(approval[1], decision === 'approve')
      if (status === 'unverified') return json({ error: 'CONDITION_NOT_VERIFIED' }, 409)
      return status ? json({ status }) : json({ error: 'APPROVAL_NOT_PENDING' }, 409)
    }
    if (migration) {
      if (typeof input?.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.id)) {
        return json({ error: 'INVALID_CONVERSATION_ID' }, 400)
      }
      const outcome = await importConversation(db, {
        workspaceId: config.workspace_id, agentId: config.id, conversationId: input.id.toLowerCase(),
      }, APP, channelId)
      if (outcome === 'conflict') return json({ error: 'THREAD_ALREADY_BOUND' }, 409)
      if (outcome === 'missing') return json({ error: 'LOCAL_HISTORY_NOT_FOUND' }, 404)
      return json({ status: outcome })
    }
    if (schedules) {
      if (typeof input?.cron !== 'string' || input.cron.length > 128 ||
        typeof input.timezone !== 'string' || !isTimeZone(input.timezone) ||
        typeof input.content !== 'string' || !input.content.trim()) {
        return json({ error: 'INVALID_SCHEDULE' }, 400)
      }
      try {
        nextCronOccurrenceMs(input.cron, input.timezone, Date.now())
      } catch {
        return json({ error: 'INVALID_CRON' }, 400)
      }
      return json(await queue.createSchedule({
        cron: input.cron, timezone: input.timezone, content: input.content,
      }), 201)
    }
    if (typeof input?.id !== 'string' || !MESSAGE_ID.test(input.id)
      || typeof input.content !== 'string' || !input.content.trim()) {
      return json({ error: 'INVALID_MESSAGE' }, 400)
    }
    const messageId = JSON.stringify([channelId, input.id])
    const id = digest(messageId).toString('hex')
    const job = await queue.enqueue(id, {
      app: APP,
      channelId,
      messageId,
      text: input.content,
    })
    return job ? json(job, 202) : json({ error: 'MESSAGE_ID_CONFLICT' }, 409)
  }
}
