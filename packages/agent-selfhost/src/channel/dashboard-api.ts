/**
 * The local-first dashboard API: answers the bundled Always-On UI's
 * `/api/v1/always-on/*` routes from local SQLite when LOCAL_FIRST=1,
 * whether or not the cloud backend is reachable.
 *
 * Every DTO mirrors the backend's public contract so the unchanged Vue build
 * reads it identically: agents, conversations, messages, runs, events, stream,
 * delegations, approvals, worker status and provider catalogs. Routes not listed
 * in the local-first contract answer empty lists or 501 LOCAL_NOT_SUPPORTED —
 * a local id is never forwarded to the cloud.
 *
 * Runs execute through the same `runChannelTurn` the channel intake uses, with
 * `onEvent` writing every event into the local event log, so the stream and the
 * events read share one source of truth.
 */

import { randomUUID } from 'node:crypto'
import type { D1DatabaseLike } from '../sqlite.ts'
import { withWriteTransaction } from '../sqlite.ts'
import { readBoundedRequestBody, RequestBodyTooLargeError } from '../../../worker-cf/src/runtime/bounded-body.ts'
import { TURN_TIMEOUT_MS, type ChannelTurnAgentConfig, type ChannelTurnInput } from '../../../worker-cf/src/index.ts'
import type { LocalAgent, LocalRegistry } from './registry.ts'
import type { LocalOrchestration } from './orchestration.ts'
import type { ChannelTurnEnv } from './intake.ts'
import { createLocalFileTools } from './files-tools.ts'
import type { DashboardAuth } from './dashboard-auth.ts'
import {
  applyFindings,
  CANCELLABLE_RUN_STATUSES,
  STREAMABLE_RUN_STATUSES,
  claimRunRunning,
  collectTurn,
  conversationDTO,
  conversationExists,
  countExecutingRuns,
  createConversation,
  deleteConversation,
  ensureAgentMeta,
  ensureDashboardSchema,
  expirePendingApprovals,
  failPendingApprovalRuns,
  findAgentRun,
  findConversation,
  findConversationRun,
  findMessage,
  findRun,
  getAgentMeta,
  insertMessage,
  isTerminalRun,
  lastReportFindings,
  latestActiveRun,
  listConversationRows,
  listRunEventRows,
  listRunRows,
  loadConversationHistory,
  markRunCancelled,
  markRunStale,
  markRunTerminal,
  markRunWaitingApproval,
  maxEventSeq,
  messageDTO,
  messagePage,
  nextQueuedRun,
  openFindingsCount,
  openFindingsCounts,
  previewOf,
  queueState,
  queuedDepth,
  renameConversation,
  runDTO,
  runEventDTO,
  setApprovalDecisionState,
  settleCancelledAssistant,
  settleExpiredAssistant,
  streamedText,
  titleFromContent,
  touchAgentMeta,
  touchConversationAfterAssistant,
  updateMessageStatus,
  upsertRunEvent,
  type ConversationRow,
  type MessageRow,
  type RunEventRow,
  type RunRow,
} from './dashboard-store.ts'

/** Errors mirroring the backend's status/code/message table (wire error codes). */
class DashboardError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message)
  }
}

const INVALID = (message: string) => new DashboardError(400, 'INVALID_INPUT', message)
const NOT_FOUND = (message = 'Data agent resource not found') => new DashboardError(404, 'RESOURCE_NOT_FOUND', message)
const CONFLICT = (message: string, headers: Record<string, string> = {}) => new DashboardError(409, 'RESOURCE_CONFLICT', message, headers)
const QUEUE_FULL = () => new DashboardError(429, 'QUEUE_FULL', 'This chat already has the maximum number of queued messages; wait for the Worker to catch up', { 'retry-after': '3' })
const INVALID_JSON = (message: string) => new DashboardError(400, 'INVALID_INPUT', message)

const MAX_MESSAGE_RUNES = 32000
const MAX_QUEUED_RUNS = 5
const MESSAGE_DEFAULT_LIMIT = 50
const MESSAGE_MAX_LIMIT = 200
const RUNS_DEFAULT_LIMIT = 20
const RUNS_MAX_LIMIT = 100
const CONVERSATIONS_DEFAULT_LIMIT = 20
const CONVERSATIONS_MAX_LIMIT = 100
const EVENT_LIST_CAP = 2000
const CLIENT_KEY_MAX = 128
const APPROVAL_TTL_MS = 30 * 60_000
const APPROVAL_SWEEP_MS = 5_000
const STREAM_HEARTBEAT_MS = 20_000
const STREAM_FALLBACK_MS = 2_000
const BODY_LIMIT_SMALL = 8 * 1024
const BODY_LIMIT_MESSAGE = 256 * 1024
const BODY_LIMIT_CONFIG = 64 * 1024
const DEFAULT_RUN_CONCURRENCY = 4

interface RouteContext {
  workspaceId: string
  agentId?: string
  conversationId?: string
  runId?: string
  query: URLSearchParams
  params: Record<string, string>
}

// DTO field sets accepted by the cloud, so unknown or unsupported fields answer
// 400 exactly like the backend's strict decoder.
const AGENT_WRITE_FIELDS = new Set([
  'name', 'goal', 'is_orchestrator', 'task_prompt', 'model', 'provider', 'model_billing_mode',
  'reasoning_effort', 'enabled', 'mcp_enabled', 'mcp_scopes', 'web_tools_enabled', 'split_thread',
  'split_task_thread', 'tool_extract_enabled', 'tool_decide_enabled',
])
const DEFAULT_MCP_SCOPES = 'devices:read,automations:read,entities:logs,mandates:read,agents:schedule'
const AGENT_CONFIG_MESSAGE = 'Invalid agent configuration; accepted fields are name, goal, is_orchestrator, task_prompt, model, provider, model_billing_mode, reasoning_effort, enabled, mcp_enabled, mcp_scopes, web_tools_enabled, split_thread, split_task_thread, tool_extract_enabled, and tool_decide_enabled'

function rejectUnknown(body: Record<string, unknown>, allowed: Set<string>, message: string): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw INVALID(message)
  }
}

function parseJsonObject(raw: string, message: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw INVALID(message)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw INVALID(message)
  return value as Record<string, unknown>
}

function parsePositiveInt(raw: string | null, field: string): number | null {
  if (raw === null || raw === '') return null
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw INVALID(`${field} must be a positive integer`)
  return value
}

function parseNonNegativeInt(raw: string | null, field: string): number {
  if (raw === null || raw === '') return 0
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw INVALID(`${field} must be zero or greater`)
  return value
}

function clampLimit(raw: string | null, fallback: number, max: number, field = 'limit'): number {
  if (raw === null || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > max) throw INVALID(`${field} must be between 1 and ${max}`)
  return value
}

function parseOffset(raw: string | null): number {
  if (raw === null || raw === '') return 0
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw INVALID('offset must be zero or greater')
  return value
}

function parseClientKey(raw: string): string {
  const key = raw.trim()
  if (!key) return ''
  if (key.length > CLIENT_KEY_MAX || !/^[A-Za-z0-9_-]+$/.test(key)) {
    throw INVALID('client_message_id is invalid')
  }
  return key
}

function validateMessageContent(content: string): string {
  if (typeof content !== 'string' || !content.trim()) throw INVALID('content is required')
  const trimmed = content.trim()
  if ([...trimmed].length > MAX_MESSAGE_RUNES) throw INVALID(`content must be at most ${MAX_MESSAGE_RUNES} characters`)
  return trimmed
}

function agentDTO(agent: LocalAgent, meta: { created_at: string, updated_at: string, last_run_at: string | null, last_run_status: string } | null, cloudWorkspaceId: string | null, openFindings = 0): Record<string, unknown> {
  const model = agent.model || ''
  const provider = agent.provider || ''
  const created = meta?.created_at ?? new Date().toISOString()
  return {
    id: agent.id,
    user_id: '00000000-0000-4000-8000-000000000000',
    workspace_id: cloudWorkspaceId || agent.workspace_id,
    name: agent.name,
    is_orchestrator: Boolean(agent.is_orchestrator),
    goal: agent.goal || '',
    prompt_status: agent.prompt_status,
    prompt_warning: agent.prompt_warning || '',
    task_prompt: agent.task_prompt || '',
    model,
    provider,
    model_billing_mode: 'byok_direct',
    reasoning_effort: '',
    enabled: Boolean(agent.enabled),
    execution_mode: 'worker',
    mcp_enabled: Boolean(agent.mcp_enabled),
    mcp_scopes: DEFAULT_MCP_SCOPES,
    web_tools_enabled: Boolean(agent.web_tools_enabled),
    split_thread: false,
    split_task_thread: false,
    tool_extract_enabled: false,
    tool_decide_enabled: false,
    tool_budget_usd: null,
    open_findings: openFindings,
    config_revision: agent.config_revision,
    ...(meta?.last_run_at ? { last_run_at: meta.last_run_at } : {}),
    ...(meta?.last_run_status ? { last_run_status: meta.last_run_status } : {}),
    created_at: created,
    updated_at: meta?.updated_at ?? created,
  }
}

function agentPatchFromBody(body: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    if (key === 'id' || key === 'workspace_id' || key === 'config_revision') continue
    patch[key] = value
  }
  return patch
}

function validateAgentFields(body: Record<string, unknown>, creating: boolean): void {
  for (const field of ['name', 'goal', 'task_prompt', 'model', 'provider', 'model_billing_mode', 'reasoning_effort', 'mcp_scopes'] as const) {
    if (body[field] !== undefined && typeof body[field] !== 'string') throw INVALID(AGENT_CONFIG_MESSAGE)
  }
  for (const field of ['is_orchestrator', 'enabled', 'mcp_enabled', 'web_tools_enabled', 'split_thread', 'split_task_thread', 'tool_extract_enabled', 'tool_decide_enabled'] as const) {
    if (body[field] !== undefined && typeof body[field] !== 'boolean') throw INVALID(AGENT_CONFIG_MESSAGE)
  }
  if (creating && body.is_orchestrator === true) throw CONFLICT('The data agent run is no longer in a state that accepts this update')
  const name = body.name
  if (creating && (typeof name !== 'string' || !name.trim())) throw INVALID('name is required')
  if (typeof name === 'string' && ([...name.trim()].length < 1 || [...name.trim()].length > 120)) throw INVALID('name must be 1-120 characters')
  const model = body.model
  if (typeof model === 'string' && model !== undefined && creating && !model.trim()) throw INVALID('model is required')
  if (typeof model === 'string' && [...model.trim()].length > 120) throw INVALID('model must be at most 120 characters')
  const prompt = body.task_prompt
  if (typeof prompt === 'string' && [...prompt].length > 8000) throw INVALID('task_prompt must be at most 8000 characters')
  const goal = body.goal
  if (typeof goal === 'string' && [...goal].length > 8000) throw INVALID('goal must be at most 8000 characters')
  if (body.is_orchestrator === true && body.enabled === false) throw INVALID('The orchestrator is always enabled')
}

function rejectUnsupportedAgentFields(body: Record<string, unknown>): void {
  if (body.tool_extract_enabled === true || body.tool_decide_enabled === true) {
    throw INVALID('Paid AI tools are not available in local-first mode')
  }
  if (body.split_thread === true || body.split_task_thread === true) {
    throw INVALID('Split threads are not available in local-first mode')
  }
  if (body.model_billing_mode !== undefined && body.model_billing_mode !== 'byok_direct') {
    throw INVALID('model_billing_mode must be byok_direct')
  }
  if (body.reasoning_effort !== undefined && body.reasoning_effort !== '') {
    throw INVALID('reasoning_effort is not available in local-first mode')
  }
  if (body.mcp_scopes !== undefined && body.mcp_scopes !== '' && body.mcp_scopes !== DEFAULT_MCP_SCOPES) {
    throw INVALID('mcp_scopes cannot differ from the local defaults in local-first mode')
  }
}

export interface DashboardApiOptions {
  db: D1DatabaseLike
  env: ChannelTurnEnv
  /** The local storage scope (`channel-agents.json` workspace_id). */
  workspaceId: string
  /** The host's own agent, which can never be deleted. */
  primaryAgentId: string
  /** The learned cloud workspace UUID; DTOs report it when known. */
  cloudWorkspaceId?: () => string | null
  auth: DashboardAuth
  registry: LocalRegistry
  orchestration?: LocalOrchestration
  filesDir?: string
  /** Parallel executing runs across conversations (LOCAL_FIRST_RUN_CONCURRENCY). */
  runConcurrency?: number
  log?: (line: string) => void
  /** Providers are fetched only from their public listing; injectable for tests. */
  fetch?: typeof fetch
  now?: () => number
}

export interface DashboardApi {
  /** Answers /api/v1/always-on/* ; undefined when a path is not a dashboard route. */
  handle(request: Request): Promise<Response | undefined>
  start(): Promise<void>
  stop(): Promise<void>
}

export function createDashboardApi(options: DashboardApiOptions): DashboardApi {
  const { db, env, workspaceId, registry, log } = options
  const RUN_CONCURRENCY = Math.max(1, options.runConcurrency ?? DEFAULT_RUN_CONCURRENCY)
  const cloudWorkspace = (): string | null => {
    const id = options.cloudWorkspaceId?.()
    return id && id.trim() ? id.trim() : null
  }
  /** The workspace_id every DTO carries: cloud when known, else local scope. */
  const dtoWorkspace = (): string => cloudWorkspace() ?? workspaceId
  const nowMs = options.now ?? (() => Date.now())
  const nowIso = () => new Date(nowMs()).toISOString()
  const doFetch = options.fetch ?? fetch
  const shutdown = new AbortController()
  const running = new Map<string, AbortController>()
  const executions = new Set<Promise<void>>()
  const waiters = new Set<() => void>()
  let schemaReady: Promise<void> | null = null
  let executorTimer: ReturnType<typeof setInterval> | undefined
  let executorRunning: Promise<void> | undefined
  let stopped = false
  let lastApprovalSweep = 0

  const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
    Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } })

  function ensureSchema(): Promise<void> {
    if (!schemaReady) {
      schemaReady = ensureDashboardSchema(db).catch((error) => {
        schemaReady = null
        throw error
      })
    }
    return schemaReady
  }

  function notify(): void {
    for (const wake of [...waiters]) wake()
  }

  // -------------------------------------------------------------------------
  // Run execution: one executing run per conversation, FIFO; conversations and
  // agents overlap up to RUN_CONCURRENCY.
  // -------------------------------------------------------------------------

  async function loadAgentForRun(agentId: string): Promise<LocalAgent> {
    const agent = await registry.get(agentId)
    if (!agent) throw NOT_FOUND()
    return agent
  }

  function turnConfigFor(agent: LocalAgent, platformPrompt?: string): ChannelTurnAgentConfig {
    return {
      agentId: agent.id,
      workspaceId: agent.workspace_id,
      name: agent.name,
      model: agent.model,
      provider: agent.provider,
      taskPrompt: agent.task_prompt,
      ...(platformPrompt ?? agent.platform_prompt ? { platformPrompt: platformPrompt ?? agent.platform_prompt } : {}),
      timezone: agent.timezone,
      ...(agent.skills ? { skills: agent.skills } : {}),
      ...(agent.web_tools_enabled !== undefined ? { webToolsEnabled: agent.web_tools_enabled } : {}),
      ...(agent.code_mode_enabled ? { codeModeEnabled: true } : {}),
      ...(agent.mcp_enabled ? { mcpEnabled: true } : {}),
      maxSteps: agent.max_steps,
    }
  }

  async function recordRunEvents(run: RunRow, event: { type: string; content: string }, seq: number): Promise<void> {
    const createdAt = nowIso()
    // A deleted agent/conversation removed the run: late events must not leave
    // orphan rows behind for it.
    const exists = await db.prepare('SELECT id FROM local_dashboard_runs WHERE workspace_id = ? AND id = ?')
      .bind(run.workspace_id, run.id).first<{ id: string }>()
    if (!exists) return
    await upsertRunEvent(db, run.workspace_id, run.id, seq, event.type, event.content ?? '', createdAt)
    notify()
  }

  async function executeRun(run: RunRow): Promise<void> {
    const agent = await loadAgentForRun(run.agent_id)
    if (!agent.enabled) {
      await finishFailedRun(run, 'AGENT_DISABLED', 'Data agent is disabled', 0)
      return
    }
    const claimed = run
    await touchAgentMeta(db, run.workspace_id, run.agent_id, { lastRunAt: nowIso(), lastRunStatus: 'running', updatedAt: nowIso() })
    const controller = new AbortController()
    running.set(run.id, controller)
    // The same limit a workspace turn has today (packages/worker-cf TURN_TIMEOUT_MS).
    const timeout = setTimeout(() => controller.abort(new Error('run timed out')), TURN_TIMEOUT_MS)
    timeout.unref?.()
    let seq = 0
    const approvalResume = Boolean(claimed.approved_checkpoint)
    let userContent = ''
    if (claimed.message_id != null) {
      const row = await db.prepare('SELECT content FROM local_dashboard_messages WHERE workspace_id = ? AND id = ?')
        .bind(run.workspace_id, Number(claimed.message_id)).first<{ content: string }>()
      userContent = row?.content ?? ''
    }
    let history: Array<{ role: string, content: string }> = []
    if (approvalResume) {
      // A parked turn resumes on the same run: its seq continues past what the
      // stream already saw, and its history is still the conversation before the
      // turn so the resumed model call keeps the earlier exchange and the request.
      seq = await maxEventSeq(db, claimed.id)
    }
    if (claimed.message_id != null) {
      history = await loadConversationHistory(db, run.workspace_id, run.agent_id, run.conversation_id, Number(claimed.message_id), Number(agent.history_limit) || 20)
    }
    await ensureAssistantRow(claimed, nowIso())
    let turn = { toolTimeline: [] as unknown[], turnDetail: {} as Record<string, unknown>, images: [] as Array<{ file_id: string, media_type: string }>, partial: '' }
    let eventFailed = false
    let eventWrites: Promise<void> = Promise.resolve()
    try {
      const runChannelTurn = await loadRunChannelTurn()
      const manager = agent.is_orchestrator && options.orchestration
        ? await options.orchestration.manager(claimed.id, claimed.conversation_id)
        : undefined
      const useLocalFiles = Boolean(!manager && options.filesDir && agent.files_enabled !== false)
      const input: ChannelTurnInput = {
        conversationId: claimed.conversation_id,
        runId: claimed.id,
        message: {
          content: userContent,
          ...(claimed.message_id != null ? { id: Number(claimed.message_id) } : {}),
        },
        history,
        manager,
        localApproval: true,
        ...(claimed.approved_checkpoint ? { approvedCheckpoint: claimed.approved_checkpoint } : {}),
        config: manager ? { ...turnConfigFor(agent), platformPrompt: options.orchestration!.policy } : turnConfigFor(agent),
        ...(useLocalFiles ? { extraTools: createLocalFileTools(options.filesDir!), localFiles: true } : {}),
      }
      const pushEvent = (type: string, content: string): void => {
        if (eventFailed) return
        seq += 1
        const atSeq = seq
        eventWrites = eventWrites.then(async () => {
          if (eventFailed) return
          try {
            await recordRunEvents(claimed, { type, content }, atSeq)
          } catch (error) {
            // Recorded, never rethrown: this promise may settle long before
            // anything awaits it, and an unhandled rejection ends the process.
            eventFailed = true
            log?.(JSON.stringify({ event: 'local_first.event_write_failed', run_id: claimed.id, error: error instanceof Error ? error.message : String(error) }))
          }
        })
      }
      // The channel entry emits only the engine's events; the turn's own
      // boundaries (message.start, message.final/error) are the dashboard
      // stream's close signals, so the executor records them here.
      if (!approvalResume) pushEvent('message.start', '')
      const result = await runChannelTurn(input, env, (event) => pushEvent(event.type, event.content), controller.signal)
      await eventWrites
      if (eventFailed) throw new Error('event log write failed')
      turn = await collectRunTurn(claimed.id)
      if (result.status === 'waiting_approval' && result.approval) {
        const created = nowIso()
        await markRunWaitingApproval(db, run.workspace_id, claimed.id, {
          checkpointId: result.approval.checkpoint_id,
          tool: result.approval.tool_name,
          args: result.approval.tool_args,
          created,
          expires: String(nowMs() + APPROVAL_TTL_MS),
        }, created)
        if (claimed.message_id != null) {
          await updateMessageStatus(db, run.workspace_id, Number(claimed.message_id), 'running', created)
        }
        await touchAgentMeta(db, run.workspace_id, run.agent_id, { lastRunAt: nowIso(), lastRunStatus: 'waiting_approval', updatedAt: nowIso() })
        notify()
        return
      }
      if (result.status === 'succeeded') {
        const finished = nowIso()
        const terminalSeq = seq + 1
        // Commit the run + assistant + conversation rows first, then append the
        // terminal event: the UI refetches history the moment it sees message.final.
        const committed = await finishSucceededRun(claimed, result.content, terminalSeq, turn, finished)
        if (committed) {
          await recordRunEvents(claimed, { type: 'message.final', content: result.content }, terminalSeq)
        }
        return
      }
      await finishFailedRun(claimed, 'WORKER_ERROR', result.error || 'The run could not be completed.', seq, turn)
    } catch (error) {
      // Everything the turn streamed is stored before the failure is, so the
      // partial answer survives and no event lands after the terminal one.
      await eventWrites
      turn = await collectRunTurn(claimed.id)
      if (eventFailed) {
        // A broken timeline is a failed run, never a reported success.
        await finishFailedRun(claimed, 'EVENT_LOG_FAILED', 'The event log could not be written.', seq, turn)
        return
      }
      if (controller.signal.aborted && (controller.signal.reason as Error | undefined)?.message === 'run timed out') {
        await finishFailedRun(claimed, 'TIMEOUT', 'The run exceeded its time limit.', seq, turn)
        return
      }
      if (stopped) {
        await finishFailedRun(claimed, 'STALE_RUN', 'The run did not finish within its allowed time.', seq, turn)
        return
      }
      if (running.get(claimed.id) === controller && controller.signal.aborted) {
        await finalizeCancelled(claimed, seq)
        return
      }
      log?.(`local-first run failed: ${error instanceof Error ? error.message : String(error)}`)
      await finishFailedRun(claimed, 'WORKER_ERROR', error instanceof Error ? error.message : String(error), seq, turn)
    } finally {
      clearTimeout(timeout)
      if (running.get(run.id) === controller) running.delete(run.id)
      notify()
    }
  }

  async function loadRunChannelTurn(): Promise<typeof import('../../../worker-cf/src/index.ts').runChannelTurn> {
    const module = await import('../../../worker-cf/src/index.ts')
    return module.runChannelTurn
  }

  async function collectRunTurn(runId: string) {
    const rows = await listRunEventRows(db, runId, 0)
    const collected = collectTurn(rows)
    return { ...collected, partial: streamedText(rows) }
  }

  async function ensureAssistantRow(run: RunRow, at: string): Promise<number> {
    const existing = await db.prepare(`SELECT id FROM local_dashboard_messages WHERE workspace_id = ? AND run_id = ? AND role = 'assistant'`)
      .bind(run.workspace_id, run.id).first<{ id: number }>()
    if (existing) return Number(existing.id)
    if (!(await conversationExists(db, run.workspace_id, run.conversation_id))) return 0
    return await insertMessage(db, {
      workspaceId: run.workspace_id, agentId: run.agent_id, conversationId: run.conversation_id,
      runId: run.id, role: 'assistant', source: 'chat', content: '', status: 'running', seq: 0, now: at,
    })
  }

  async function saveAssistantRow(run: RunRow, patch: {
    content: string, status: string, seq: number, errorCode?: string, errorMessage?: string,
    toolTimeline?: unknown, turnDetail?: unknown, images?: unknown, at: string,
  }): Promise<void> {
    const existing = await db.prepare(`SELECT id FROM local_dashboard_messages WHERE workspace_id = ? AND run_id = ? AND role = 'assistant'`)
      .bind(run.workspace_id, run.id).first<{ id: number }>()
    if (existing) {
      await db.prepare(`UPDATE local_dashboard_messages
        SET content = ?, status = ?, seq = ?, error_code = ?, error_message = ?, tool_timeline = ?, turn_detail = ?, images = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?`)
        .bind(patch.content, patch.status, patch.seq, patch.errorCode ?? null, patch.errorMessage ?? null,
          patch.toolTimeline !== undefined ? JSON.stringify(patch.toolTimeline) : null,
          patch.turnDetail !== undefined ? JSON.stringify(patch.turnDetail) : null,
          patch.images !== undefined ? JSON.stringify(patch.images) : null, patch.at, run.workspace_id, Number(existing.id)).run()
    } else if (await conversationExists(db, run.workspace_id, run.conversation_id)) {
      await insertMessage(db, {
        workspaceId: run.workspace_id, agentId: run.agent_id, conversationId: run.conversation_id,
        runId: run.id, role: 'assistant', source: 'chat', content: patch.content, status: patch.status,
        seq: patch.seq, errorCode: patch.errorCode, errorMessage: patch.errorMessage,
        toolTimeline: patch.toolTimeline, turnDetail: patch.turnDetail, images: patch.images, now: patch.at,
      })
    }
  }

  async function finishSucceededRun(run: RunRow, content: string, seq: number, turn: Awaited<ReturnType<typeof collectRunTurn>>, at: string): Promise<boolean> {
    const current = await findRun(db, run.workspace_id, run.id)
    if (!current || current.status === 'cancelled') {
      await finalizeCancelled(current ?? run, seq)
      return false
    }
    const started = current.started_at ? Date.parse(current.started_at) : nowMs()
    const ok = await markRunTerminal(db, run.workspace_id, run.id, {
      status: 'succeeded', output: content, completedAt: at, durationMs: Math.max(0, nowMs() - started), updatedAt: at,
    })
    if (!ok) return false
    await saveAssistantRow(run, {
      content, status: 'complete', seq, errorCode: undefined, errorMessage: undefined,
      toolTimeline: turn.toolTimeline, turnDetail: turn.turnDetail,
      ...(turn.images.length ? { images: turn.images } : {}), at,
    })
    if (run.message_id != null) await updateMessageStatus(db, run.workspace_id, Number(run.message_id), 'complete', at)
    if (await conversationExists(db, run.workspace_id, run.conversation_id)) {
      await touchConversationAfterAssistant(db, run.workspace_id, run.conversation_id, content, at)
    }
    await touchAgentMeta(db, run.workspace_id, run.agent_id, { lastRunAt: at, lastRunStatus: 'succeeded', updatedAt: at })
    await applyRunFindings(run, turn)
    await maybeTitleConversation(run)
    notify()
    return true
  }

  async function finishFailedRun(run: RunRow, code: string, message: string, seq: number, turn?: Awaited<ReturnType<typeof collectRunTurn>>): Promise<boolean> {
    const current = await findRun(db, run.workspace_id, run.id)
    if (!current || current.status === 'cancelled') {
      await finalizeCancelled(current ?? run, seq)
      return false
    }
    if (current.status !== 'queued' && current.status !== 'running' && current.status !== 'streaming') return false
    const at = nowIso()
    const started = current.started_at ? Date.parse(current.started_at) : nowMs()
    const updated = await db.prepare(`UPDATE local_dashboard_runs
      SET status = 'failed', error_code = ?, error_message = ?, completed_at = ?, duration_ms = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ? AND status IN ('queued','running','streaming')`)
      .bind(code, message, at, Math.max(0, nowMs() - started), at, run.workspace_id, run.id).run()
    if (!Number(updated.meta.changes)) return false
    const terminalSeq = seq + 1
    await saveAssistantRow(run, {
      content: turn?.partial ?? '', status: 'failed', seq: terminalSeq, errorCode: code, errorMessage: message,
      ...(turn ? { toolTimeline: turn.toolTimeline, turnDetail: turn.turnDetail } : {}),
      ...(turn?.images.length ? { images: turn.images } : {}), at,
    })
    if (run.message_id != null) await updateMessageStatus(db, run.workspace_id, Number(run.message_id), 'failed', at)
    if (await conversationExists(db, run.workspace_id, run.conversation_id)) {
      await touchConversationAfterAssistant(db, run.workspace_id, run.conversation_id, '', at)
    }
    await touchAgentMeta(db, run.workspace_id, run.agent_id, { lastRunAt: at, lastRunStatus: 'failed', updatedAt: at })
    // Terminal event last, after the rows it announces are committed.
    await upsertRunEvent(db, run.workspace_id, run.id, terminalSeq, 'error', message, at)
    await db.prepare(`UPDATE local_dashboard_messages SET seq = ? WHERE workspace_id = ? AND run_id = ? AND role = 'assistant'`)
      .bind(terminalSeq, run.workspace_id, run.id).run()
    notify()
    return true
  }

  async function applyRunFindings(run: RunRow, turn: Awaited<ReturnType<typeof collectRunTurn>>): Promise<void> {
    const report = lastReportFindings(turn.turnDetail)
    if (!report) return
    try {
      await applyFindings(db, {
        workspaceId: run.workspace_id, agentId: run.agent_id, conversationId: run.conversation_id,
        runId: run.id, report, at: nowIso(),
      })
    } catch (error) {
      log?.(JSON.stringify({ event: 'local_first.findings_write_failed', run_id: run.id, error: error instanceof Error ? error.message : String(error) }))
    }
  }

  async function maybeTitleConversation(run: RunRow): Promise<void> {
    // A local-first turn names its thread locally: the cloud's /title route is
    // not reachable (and its absence is the reason this handler exists). The
    // first user message already seeded a title, so the pending marker clears.
    await db.prepare(`UPDATE local_dashboard_conversations SET pending_title_run_id = NULL
      WHERE workspace_id = ? AND id = ? AND pending_title_run_id = ? AND title_source <> 'user'`)
      .bind(run.workspace_id, run.conversation_id, run.id).run()
  }

  async function finalizeCancelled(run: RunRow, seq: number): Promise<void> {
    if (!(await conversationExists(db, run.workspace_id, run.conversation_id))) return
    const at = nowIso()
    const turn = await collectRunTurn(run.id)
    const terminalSeq = seq + 1
    await settleCancelledAssistant(db, run, turn.partial, terminalSeq, at, turn.toolTimeline, turn.turnDetail, ...(turn.images.length ? [turn.images] : []))
    if (run.message_id != null) await updateMessageStatus(db, run.workspace_id, Number(run.message_id), 'failed', at)
    await touchAgentMeta(db, run.workspace_id, run.agent_id, { lastRunAt: at, lastRunStatus: 'failed', updatedAt: at })
    await upsertRunEvent(db, run.workspace_id, run.id, terminalSeq, 'error', 'The run was cancelled.', at)
    notify()
  }

  function executorTick(): void {
    if (executorRunning || !executorTimer || stopped) return
    executorRunning = (async () => {
      if (nowMs() - lastApprovalSweep >= APPROVAL_SWEEP_MS) {
        lastApprovalSweep = nowMs()
        if ((await expirePendingApprovals(db, workspaceId, nowMs())).length) notify()
      }
      for (let i = 0; i < 8; i += 1) {
        if (stopped) return
        const active = await countExecutingRuns(db)
        if (active >= RUN_CONCURRENCY) return
        const next = await nextQueuedRun(db)
        if (!next) return
        const claimed = await claimRunRunning(db, next.workspace_id, next.id, nowIso())
        if (!claimed) continue
        // Run the claimed row on its own scope; different conversations overlap.
        const job = executeRun(claimed)
          .catch(async (error) => {
            log?.(`local-first run failed: ${error instanceof Error ? error.message : String(error)}`)
            // A throw before the turn started must not leave the run executing:
            // that would block its thread and hold a concurrency slot forever.
            await finishFailedRun(claimed, 'WORKER_ERROR', 'The run could not be completed.', await maxEventSeq(db, claimed.id))
          })
          .catch((error) => log?.(`local-first run could not be settled: ${error instanceof Error ? error.message : String(error)}`))
          .finally(() => { executions.delete(job) })
        executions.add(job)
      }
    })().catch((error) => log?.(`local-first queue failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { executorRunning = undefined })
  }

  // -------------------------------------------------------------------------
  // Route handlers
  // -------------------------------------------------------------------------

  async function handleAgents(request: Request, ctx: RouteContext): Promise<Response | undefined> {
    await ensureSchema()
    const method = request.method.toUpperCase()
    if (!ctx.agentId) {
      if (method === 'GET') {
        const agents = await registry.list()
        const counts = await openFindingsCounts(db, workspaceId)
        const items = await Promise.all(agents.map(async (agent) => {
          await ensureAgentMeta(db, workspaceId, agent.id, nowIso())
          return agentDTO(agent, await getAgentMeta(db, workspaceId, agent.id), cloudWorkspace(), counts.get(agent.id) ?? 0)
        }))
        return json({ data: items })
      }
      if (method !== 'POST') return methodNotAllowed('GET, POST')
      const body = await readJson(request, BODY_LIMIT_CONFIG, AGENT_CONFIG_MESSAGE)
      rejectUnknown(body, AGENT_WRITE_FIELDS, AGENT_CONFIG_MESSAGE)
      validateAgentFields(body, true)
      rejectUnsupportedAgentFields(body)
      const created = await registry.createBot({
        name: body.name,
        goal: body.goal,
        model: body.model,
        ...(body.provider !== undefined ? { provider: body.provider } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.mcp_enabled !== undefined ? { mcp_enabled: body.mcp_enabled } : {}),
        ...(body.web_tools_enabled !== undefined ? { web_tools_enabled: body.web_tools_enabled } : {}),
        ...(body.task_prompt !== undefined ? { task_prompt: body.task_prompt } : {}),
      })
      if (created.status >= 400) return registryError(created.status, created.body)
      const agent = (created.body as { agent?: LocalAgent }).agent
      if (!agent) return json({ data: null }, 500)
      await ensureAgentMeta(db, workspaceId, agent.id, nowIso())
      return json({ data: agentDTO(agent, await getAgentMeta(db, workspaceId, agent.id), cloudWorkspace(), await openFindingsCount(db, workspaceId, agent.id)) }, 201)
    }
    const agent = await registry.get(ctx.agentId)
    if (!agent) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    if (method === 'GET') {
      await ensureAgentMeta(db, workspaceId, agent.id, nowIso())
      return json({ data: agentDTO(agent, await getAgentMeta(db, workspaceId, agent.id), cloudWorkspace(), await openFindingsCount(db, workspaceId, agent.id)) })
    }
    if (method === 'PATCH') {
      const body = await readJson(request, BODY_LIMIT_CONFIG, AGENT_CONFIG_MESSAGE)
      rejectUnknown(body, AGENT_WRITE_FIELDS, AGENT_CONFIG_MESSAGE)
      validateAgentFields(body, false)
      rejectUnsupportedAgentFields(body)
      const reply = await registry.updateBot(agent.id, agentPatchFromBody(body))
      if (reply.status >= 400) return registryError(reply.status, reply.body)
      const updated = (reply.body as { agent?: LocalAgent }).agent ?? agent
      return json({ data: agentDTO(updated, await getAgentMeta(db, workspaceId, updated.id), cloudWorkspace(), await openFindingsCount(db, workspaceId, updated.id)) })
    }
    if (method === 'DELETE') {
      // The built-in agents are refused before anything they are running is touched.
      if (agent.is_orchestrator) return registryError(409, { error: 'ORCHESTRATOR_PROTECTED' })
      if (agent.id === options.primaryAgentId) return registryError(409, { error: 'PRIMARY_PROTECTED' })
      // Abort what this agent is running and drop its steers before the rows go;
      // a deleted agent must never have a run finish into it afterwards.
      const active = await db.prepare(`SELECT id FROM local_dashboard_runs WHERE workspace_id = ? AND agent_id = ? AND status IN ('queued','running','streaming','waiting_approval')`)
        .bind(workspaceId, agent.id).all<{ id: string }>()
      for (const row of active.results) {
        const controller = running.get(row.id)
        if (!controller) continue
        running.delete(row.id)
        controller.abort(new Error('agent deleted'))
      }
      const object = env.WORKSPACE_AGENT
      if (object) {
        await object.getByName(durableObjectName(agent.workspace_id, agent.id)).deleteSteerState({}).catch(() => {})
      }
      const reply = await registry.deleteBot(agent.id, agent.name)
      if (reply.status >= 400) return registryError(reply.status, reply.body)
      await db.batch([
        db.prepare('DELETE FROM local_dashboard_run_events WHERE workspace_id = ? AND run_id IN (SELECT id FROM local_dashboard_runs WHERE workspace_id = ? AND agent_id = ?)').bind(workspaceId, workspaceId, agent.id),
        db.prepare('DELETE FROM local_dashboard_runs WHERE workspace_id = ? AND agent_id = ?').bind(workspaceId, agent.id),
        db.prepare('DELETE FROM local_dashboard_messages WHERE workspace_id = ? AND agent_id = ?').bind(workspaceId, agent.id),
        db.prepare('DELETE FROM local_findings WHERE workspace_id = ? AND agent_id = ?').bind(workspaceId, agent.id),
        db.prepare('DELETE FROM local_dashboard_conversations WHERE workspace_id = ? AND agent_id = ?').bind(workspaceId, agent.id),
      ])
      return json({ data: { ok: true } })
    }
    return methodNotAllowed('GET, PATCH, DELETE')
  }

  async function handleOrchestrator(request: Request): Promise<Response> {
    await ensureSchema()
    if (request.method.toUpperCase() !== 'POST') return methodNotAllowed('POST')
    const agents = await registry.list()
    const existing = agents.find((agent) => agent.is_orchestrator)
    if (existing) {
      if (!existing.enabled && !String(existing.model || '').trim()) {
        return json({
          error: 'ORCHESTRATOR_RUNTIME_UNAVAILABLE',
          message: 'Set a model on the agent or another agent first so the orchestrator can run.',
        }, 409)
      }
      await ensureAgentMeta(db, workspaceId, existing.id, nowIso())
      return json({ data: agentDTO(existing, await getAgentMeta(db, workspaceId, existing.id), cloudWorkspace(), await openFindingsCount(db, workspaceId, existing.id)) })
    }
    return json({ error: 'ORCHESTRATOR_RUNTIME_UNAVAILABLE', message: 'The orchestrator is unavailable.' }, 409)
  }

  async function handleConversations(request: Request, ctx: RouteContext): Promise<Response | undefined> {
    await ensureSchema()
    const method = request.method.toUpperCase()
    if (!ctx.conversationId) {
      if (!ctx.agentId) return undefined
      const agent = await registry.get(ctx.agentId)
      if (!agent) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      if (method === 'GET') {
        const limit = clampLimit(ctx.query.get('limit'), CONVERSATIONS_DEFAULT_LIMIT, CONVERSATIONS_MAX_LIMIT)
        const offset = parseOffset(ctx.query.get('offset'))
        const rows = await listConversationRows(db, workspaceId, agent.id, limit, offset)
        return json({ data: rows.map((row) => conversationDTO(row, dtoWorkspace())) })
      }
      if (method !== 'POST') return methodNotAllowed('GET, POST')
      const body = await readJsonOptional(request, BODY_LIMIT_SMALL, 'Invalid conversation configuration; accepted field is title')
      rejectUnknown(body, new Set(['title']), 'Invalid conversation configuration; accepted field is title')
      const rawTitle = body.title
      if (rawTitle !== undefined && typeof rawTitle !== 'string') throw INVALID('Invalid conversation configuration; accepted field is title')
      const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
      if ([...title].length > 200) throw INVALID('title must be at most 200 characters')
      const id = randomUUID()
      const at = nowIso()
      await createConversation(db, { workspaceId, agentId: agent.id, id, title, now: at })
      const row = await findConversation(db, workspaceId, id)
      return json({ data: conversationDTO(row as ConversationRow, dtoWorkspace()) }, 201)
    }
    const conversation = await findConversation(db, workspaceId, ctx.conversationId)
    if (!conversation || (ctx.agentId && conversation.agent_id !== ctx.agentId)) {
      return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    }
    if (method === 'PATCH') {
      const body = await readJson(request, BODY_LIMIT_SMALL, 'Invalid conversation configuration; accepted field is title')
      rejectUnknown(body, new Set(['title']), 'Invalid conversation configuration; accepted field is title')
      if (typeof body.title !== 'string') throw INVALID('Invalid conversation configuration; accepted field is title')
      const title = body.title.trim()
      if ([...title].length > 200) throw INVALID('title must be at most 200 characters')
      await renameConversation(db, workspaceId, conversation.id, title, nowIso())
      const updated = await findConversation(db, workspaceId, conversation.id)
      return json({ data: conversationDTO(updated as ConversationRow, dtoWorkspace()) })
    }
    if (method === 'DELETE') {
      const active = await db.prepare(`SELECT id FROM local_dashboard_runs WHERE workspace_id = ? AND conversation_id = ? AND status IN ('queued','running','streaming','waiting_approval')`)
        .bind(workspaceId, conversation.id).all<{ id: string }>()
      for (const row of active.results) {
        const controller = running.get(row.id)
        if (!controller) continue
        running.delete(row.id)
        controller.abort(new Error('conversation deleted'))
      }
      const object = env.WORKSPACE_AGENT
      if (object) {
        await object.getByName(durableObjectName(workspaceId, conversation.agent_id)).deleteSteerState({ conversation_id: conversation.id }).catch(() => {})
      }
      await withWriteTransaction(db, async () => {
        await db.prepare("UPDATE local_dashboard_runs SET status = 'cancelled', error_code = 'CANCELLED_BY_USER', error_message = 'The run was cancelled.', completed_at = ?, updated_at = ? WHERE workspace_id = ? AND conversation_id = ? AND status IN ('queued','running','streaming','waiting_approval')")
          .bind(nowIso(), nowIso(), workspaceId, conversation.id).run()
        await deleteConversation(db, workspaceId, conversation.agent_id, conversation.id)
      })
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
    }
    return methodNotAllowed('PATCH, DELETE')
  }

  async function handleMessages(request: Request, ctx: RouteContext): Promise<Response | undefined> {
    await ensureSchema()
    const conversation = await findConversation(db, workspaceId, ctx.conversationId!)
    if (!conversation) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    const method = request.method.toUpperCase()
    if (method === 'GET') {
      const limit = clampLimit(ctx.query.get('limit'), MESSAGE_DEFAULT_LIMIT, MESSAGE_MAX_LIMIT)
      const before = parsePositiveInt(ctx.query.get('before_id'), 'before_id') ?? 0
      const rows = await messagePage(db, workspaceId, conversation.id, before, limit)
      return json({ data: rows.map(messageDTO) })
    }
    if (method !== 'POST') return methodNotAllowed('GET, POST')
    return await sendMessage(request, conversation)
  }

  async function sendMessage(request: Request, conversation: ConversationRow): Promise<Response> {
    const body = await readJson(request, BODY_LIMIT_MESSAGE,
      'Invalid message configuration; accepted fields are content, client_message_id, mode, target_run_id and attachments')
    rejectUnknown(body, new Set(['content', 'client_message_id', 'mode', 'target_run_id', 'attachments']),
      'Invalid message configuration; accepted fields are content, client_message_id, mode, target_run_id and attachments')
    if (body.attachments !== undefined) {
      if (!Array.isArray(body.attachments) || body.attachments.length > 0) {
        throw INVALID('attachments are not supported in local-first mode')
      }
    }
    const rawMode = typeof body.mode === 'string' ? body.mode.trim() : ''
    const rawTarget = typeof body.target_run_id === 'string' ? body.target_run_id.trim() : ''
    if (body.mode !== undefined && typeof body.mode !== 'string') throw INVALID('mode must be "queue" or "steer"')
    if (body.target_run_id !== undefined && typeof body.target_run_id !== 'string') throw INVALID('target_run_id is only valid when mode is steer')
    const mode = rawMode === '' ? 'queue' : rawMode
    if (mode !== 'queue' && mode !== 'steer') throw INVALID('mode must be "queue" or "steer"')
    if (mode === 'queue' && rawTarget !== '') throw INVALID('target_run_id is only valid when mode is steer')
    if (mode === 'steer' && rawTarget === '') throw INVALID('target_run_id is required when mode is steer')
    const content = validateMessageContent(typeof body.content === 'string' ? body.content : '')
    const clientKey = parseClientKey(typeof body.client_message_id === 'string' ? body.client_message_id : '')
    const agent = await registry.get(conversation.agent_id)
    if (!agent) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    if (!agent.enabled) return json({ error: 'FORBIDDEN', message: 'Data agent is disabled' }, 403)
    if (conversation.is_system === 1) throw INVALID('system conversations only accept scheduled runs')
    if (mode === 'steer') return await steerMessage(conversation, agent, rawTarget, content, clientKey)
    return await queueMessage(conversation, agent, content, clientKey)
  }

  async function steerMessage(
    conversation: ConversationRow, agent: LocalAgent, targetRunId: string, content: string, clientKey: string,
  ): Promise<Response> {
    const run = await findRun(db, workspaceId, targetRunId)
    if (!run || run.conversation_id !== conversation.id) {
      return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    }
    const controller = running.get(run.id)
    if (!STREAMABLE_RUN_STATUSES.includes(run.status as (typeof STREAMABLE_RUN_STATUSES)[number]) || !controller) {
      return json({
        error: 'STEER_RUN_STALE',
        message: 'That turn is no longer running, so it cannot be steered; send the message as a new turn instead',
      }, 409)
    }
    // The steer inbox is what makes acceptance real: a turn still running must
    // be the thread's registered target, and it drains this item at its next
    // loop boundary.
    const object = env.WORKSPACE_AGENT
    if (!object) return json({ error: 'STEER_RUNTIME_UNAVAILABLE', message: 'This workspace has no connected Worker that could accept a steer' }, 503)
    const accepted = await object.getByName(durableObjectName(agent.workspace_id, agent.id)).acceptSteer({
      workspace_id: agent.workspace_id,
      agent_id: agent.id,
      conversation_id: conversation.id,
      run_id: run.id,
      client_message_id: clientKey || randomUUID(),
      content,
    }) as { accepted: boolean, id?: string, error?: string }
    if (!accepted?.accepted) {
      return json({
        error: 'STEER_RUN_STALE',
        message: 'That turn is no longer running, so it cannot be steered; send the message as a new turn instead',
      }, 409)
    }
    const at = nowIso()
    const [, bump] = await db.batch([
      db.prepare(`INSERT INTO local_dashboard_messages
        (workspace_id, agent_id, conversation_id, role, source, content, content_format, status, created_at, updated_at)
        VALUES (?, ?, ?, 'user', 'chat', ?, 'markdown', 'steered', ?, ?)`)
        .bind(workspaceId, agent.id, conversation.id, content, at, at),
      db.prepare(`UPDATE local_dashboard_conversations
        SET last_message_at = ?, last_message_preview = ?, message_count = message_count + 1, updated_at = ?
        WHERE workspace_id = ? AND id = ?`)
        .bind(at, previewOf(content), at, workspaceId, conversation.id),
    ])
    if (!Number(bump.meta.changes)) {
      return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    }
    const row = await db.prepare(`SELECT * FROM local_dashboard_messages WHERE workspace_id = ? AND conversation_id = ? AND status = 'steered' ORDER BY id DESC LIMIT 1`)
      .bind(workspaceId, conversation.id).first<MessageRow>()
    const messageId = row ? Number(row.id) : null
    const fresh = await findRun(db, workspaceId, run.id)
    return json({
      data: {
        conversation_id: conversation.id,
        message_id: messageId,
        message: row ? messageDTO({ ...row, turn_message_id: messageId as number }) : null,
        run_id: fresh!.id,
        run: runDTO(fresh!),
        input_mode: 'steer',
        target_run_id: fresh!.id,
        steer_id: accepted.id ?? '',
        steer_state: 'pending_acceptance',
      },
    }, 202)
  }

  async function queueMessage(conversation: ConversationRow, agent: LocalAgent, content: string, clientKey: string): Promise<Response> {
    const idempotencyKey = clientKey ? `chat:${clientKey}` : ''
    const outcome = await withWriteTransaction(db, async () => {
      // Replay: a retried submit with the same client key returns the stored turn.
      if (idempotencyKey) {
        const existing = await db.prepare(`SELECT * FROM local_dashboard_runs
          WHERE workspace_id = ? AND agent_id = ? AND conversation_id = ? AND idempotency_key = ?`)
          .bind(workspaceId, agent.id, conversation.id, idempotencyKey).first<RunRow>()
        if (existing) {
          const message = existing.message_id != null ? await findMessage(db, workspaceId, Number(existing.message_id)) : null
          if (message && message.content !== content) return { kind: 'conflict' as const }
          const state = existing.message_id != null
            ? await queueState(db, workspaceId, conversation.id, Number(existing.message_id))
            : { position: 1, ready: false }
          return { kind: 'replay' as const, run: existing, message, position: state.position, ready: state.ready }
        }
      }
      const depth = await queuedDepth(db, workspaceId, conversation.id)
      if (depth >= MAX_QUEUED_RUNS) return { kind: 'full' as const }
      const at = nowIso()
      const runId = randomUUID()
      // The user message, its run and the conversation bump are one batch: a
      // crash can never leave an orphan message without its run.
      const [, runResult] = await db.batch([
        db.prepare(`INSERT INTO local_dashboard_messages
          (workspace_id, agent_id, conversation_id, run_id, role, source, content, content_format, status,
           error_code, error_message, tool_timeline, turn_detail, images, seq, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'user', 'chat', ?, 'markdown', 'queued', NULL, NULL, NULL, NULL, NULL, 0, ?, ?)`)
          .bind(workspaceId, agent.id, conversation.id, runId, content, at, at),
        db.prepare(`INSERT INTO local_dashboard_runs
          (id, workspace_id, agent_id, conversation_id, message_id, status, source, lane, idempotency_key, config_revision, created_at, updated_at)
          SELECT ?, ?, ?, ?, last_insert_rowid(), 'queued', 'interactive', 'interactive', ?, ?, ?, ?
          FROM local_dashboard_messages WHERE workspace_id = ? AND run_id = ? AND role = 'user'`)
          .bind(runId, workspaceId, agent.id, conversation.id, idempotencyKey, agent.config_revision, at, at, workspaceId, runId),
        db.prepare(`UPDATE local_dashboard_conversations
          SET last_message_at = ?, last_message_preview = ?, message_count = message_count + 1,
              title = CASE WHEN TRIM(title) = '' THEN ? ELSE title END,
              pending_title_run_id = CASE WHEN TRIM(title) = '' AND message_count = 0 THEN ? ELSE pending_title_run_id END,
              updated_at = ?
          WHERE workspace_id = ? AND id = ?`)
          .bind(at, previewOf(content), titleFromContent(content), runId, at, workspaceId, conversation.id),
      ])
      if (!Number(runResult.meta.changes)) return { kind: 'missing' as const }
      const runRow = await findRun(db, workspaceId, runId)
      const message = runRow?.message_id != null ? await findMessage(db, workspaceId, Number(runRow.message_id)) : null
      const state = runRow?.message_id != null ? await queueState(db, workspaceId, conversation.id, Number(runRow.message_id)) : { position: 1, ready: false }
      const updatedConversation = await findConversation(db, workspaceId, conversation.id)
      return { kind: 'queued' as const, run: runRow!, message, position: state.position, ready: state.ready, conversation: updatedConversation ?? conversation }
    })
    if (outcome.kind === 'conflict') throw CONFLICT('The data agent run is no longer in a state that accepts this update')
    if (outcome.kind === 'full') throw QUEUE_FULL()
    if (outcome.kind === 'missing') return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    if (outcome.kind === 'replay') {
      return json({ data: sendEnvelope(conversation, outcome.run, outcome.message, outcome.position, outcome.ready, true) }, 202)
    }
    return json({ data: sendEnvelope(outcome.conversation, outcome.run, outcome.message, outcome.position, outcome.ready, false) }, 202)
  }

  function sendEnvelope(
    conversation: ConversationRow, run: RunRow, message: MessageRow | null, position: number, ready: boolean, replayed: boolean,
  ): Record<string, unknown> {
    return {
      conversation_id: conversation.id,
      message_id: message ? Number(message.id) : (run.message_id != null ? Number(run.message_id) : null),
      run_id: run.id,
      message: message ? messageDTO({ ...message, turn_message_id: Number(message.id) }) : null,
      run: runDTO(run),
      queue_position: position,
      dispatch_ready: ready,
      replayed,
      input_mode: 'queue',
      target_run_id: null,
    }
  }

  async function handleConversationDelegations(request: Request, ctx: RouteContext): Promise<Response | undefined> {
    if (request.method.toUpperCase() !== 'GET') return methodNotAllowed('GET')
    const conversation = await findConversation(db, workspaceId, ctx.conversationId!)
    if (!conversation) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    const runFilter = ctx.query.get('run_id') || ''
    if (runFilter && !/^[0-9a-f-]{36}$/i.test(runFilter)) throw INVALID('run_id must be a valid UUID')
    const summary = ctx.query.get('summary') === 'true'
    const now = nowMs()
    // Expire waiting approvals on the stored `expires` (30 minutes), the same
    // column the orchestration uses, instead of the 2-minute task deadline.
    await db.prepare(`UPDATE local_delegations SET status = 'failed', approval = NULL
      WHERE workspace = ? AND thread = ? AND status = 'waiting_approval' AND expires IS NOT NULL AND expires <= ?`)
      .bind(workspaceId, conversation.id, now).run()
    const { results } = await db.prepare(`SELECT run_id,parent_run_id,agent_id,agent_name,task,status,output,created,deadline,approval
      FROM local_delegations WHERE workspace = ? AND thread = ?
      ORDER BY (status = 'waiting_approval') DESC, created DESC LIMIT 64`)
      .bind(workspaceId, conversation.id).all<{
        run_id: string, parent_run_id: string, agent_id: string, agent_name: string, task: string,
        status: string, output: string, created: number, deadline: number, approval: string | null,
      }>()
    let rows = results.map((row) => {
      const approval = row.status === 'waiting_approval' && row.approval ? safeParse(row.approval) : null
      return {
        parent_run_id: row.parent_run_id,
        run_id: row.run_id,
        agent_id: row.agent_id,
        agent_name: row.agent_name,
        conversation_id: conversation.id,
        status: row.status,
        ...(summary ? {} : { task: row.task }),
        output: summary ? '' : row.output,
        created_at: new Date(Number(row.created)).toISOString(),
        deadline: new Date(Number(row.deadline)).toISOString(),
        ...(approval && row.status === 'waiting_approval' ? { approval } : {}),
      }
    })
    if (runFilter) rows = rows.filter(row => row.parent_run_id === runFilter)
    return json({ data: rows })
  }

  function safeParse(value: string): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(value) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
    } catch {
      return null
    }
  }

  async function handleRuns(request: Request, ctx: RouteContext): Promise<Response | undefined> {
    await ensureSchema()
    const method = request.method.toUpperCase()
    if (ctx.runId && !ctx.agentId) {
      return await handleRunAction(request, ctx)
    }
    if (!ctx.agentId) return undefined
    const agent = await registry.get(ctx.agentId)
    if (!agent) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    if (ctx.runId) {
      if (method !== 'GET') return methodNotAllowed('GET')
      const run = await findAgentRun(db, workspaceId, agent.id, ctx.runId)
      if (!run) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      return json({ data: runDTO(run, { detail: true, now: nowMs() }) })
    }
    if (method !== 'GET') return methodNotAllowed('GET')
    const limit = clampLimit(ctx.query.get('limit'), RUNS_DEFAULT_LIMIT, RUNS_MAX_LIMIT)
    const offset = parseOffset(ctx.query.get('offset'))
    const rows = await listRunRows(db, workspaceId, agent.id, limit, offset)
    return json({ data: rows.map(row => runDTO(row)) })
  }

  async function handleRunAction(request: Request, ctx: RouteContext): Promise<Response> {
    const method = request.method.toUpperCase()
    if (request.url.includes('/events')) {
      if (method !== 'GET') return methodNotAllowed('GET')
      const run = await findRun(db, workspaceId, ctx.runId!)
      if (!run) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      const after = parseNonNegativeInt(ctx.query.get('after_seq'), 'after_seq')
      const rows = await listRunEventRows(db, ctx.runId!, after)
      const capped = rows.length > EVENT_LIST_CAP ? rows.slice(0, EVENT_LIST_CAP) : rows
      return json({ data: capped.map(row => runEventDTO(row, run)) })
    }
    if (request.url.includes('/cancel')) {
      if (method !== 'POST') return methodNotAllowed('POST')
      return await cancelRun(ctx.runId!)
    }
    if (request.url.includes('/approval')) {
      if (method !== 'POST') return methodNotAllowed('POST')
      return await decideApproval(request, ctx.runId!)
    }
    return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
  }

  async function cancelRun(runId: string): Promise<Response> {
    const run = await findRun(db, workspaceId, runId)
    if (!run) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    if (!CANCELLABLE_RUN_STATUSES.includes(run.status as (typeof CANCELLABLE_RUN_STATUSES)[number])) {
      return json({ error: 'RESOURCE_CONFLICT', message: 'The data agent run is no longer in a state that accepts this update' }, 409)
    }
    const controller = running.get(run.id)
    const at = nowIso()
    const turn = await collectRunTurn(run.id)
    const terminalSeq = await maxEventSeq(db, run.id) + 1
    if (run.message_id != null && run.status === 'queued') {
      await updateMessageStatus(db, workspaceId, Number(run.message_id), 'failed', at)
    }
    const ok = await markRunCancelled(db, workspaceId, run.id, turn.partial, at)
    if (!ok) {
      const fresh = await findRun(db, workspaceId, run.id)
      if (!fresh || !CANCELLABLE_RUN_STATUSES.includes(fresh.status as (typeof CANCELLABLE_RUN_STATUSES)[number])) {
        return json({ error: 'RESOURCE_CONFLICT', message: 'The data agent run is no longer in a state that accepts this update' }, 409)
      }
    }
    if (await conversationExists(db, workspaceId, run.conversation_id)) {
      await settleCancelledAssistant(db, run, turn.partial, terminalSeq, at, turn.toolTimeline, turn.turnDetail, ...(turn.images.length ? [turn.images] : []))
      await upsertRunEvent(db, workspaceId, run.id, terminalSeq, 'error', 'The run was cancelled.', at)
    }
    if (run.message_id != null) await updateMessageStatus(db, workspaceId, Number(run.message_id), 'failed', at)
    await touchAgentMeta(db, workspaceId, run.agent_id, { lastRunAt: at, lastRunStatus: 'cancelled', updatedAt: at })
    if (controller) {
      running.delete(run.id)
      controller.abort(new Error('owner cancelled'))
      const object = env.WORKSPACE_AGENT
      if (object) {
        await object.getByName(durableObjectName(run.workspace_id, run.agent_id)).cancelSteerTurn({
          conversation_id: run.conversation_id, run_id: run.id,
        }).catch(() => {})
      }
    }
    notify()
    const fresh = await findRun(db, workspaceId, run.id)
    return json({ data: runDTO(fresh ?? run, { detail: true, now: nowMs() }) })
  }

  async function decideApproval(request: Request, runId: string): Promise<Response> {
    const body = await readJson(request, BODY_LIMIT_SMALL, 'Invalid approval decision; accepted fields are decision and checkpoint_id')
    rejectUnknown(body, new Set(['decision', 'checkpoint_id']), 'Invalid approval decision; accepted fields are decision and checkpoint_id')
    if (body.decision !== 'approve' && body.decision !== 'reject') throw INVALID('decision must be approve or reject')
    if (typeof body.checkpoint_id !== 'string' || !body.checkpoint_id.trim()) throw INVALID('checkpoint_id is required')
    const checkpointId = body.checkpoint_id.trim()
    const run = await findRun(db, workspaceId, runId)
    if (!run) {
      // A delegated child run lives in local_delegations, not a dashboard run.
      if (options.orchestration) {
        const decided = await options.orchestration.decide(runId, body.decision, checkpointId)
        if (decided.status === 200) {
          return json({ data: { id: runId, agent_id: '', conversation_id: '', config_revision: 0, source: 'interactive', lane: 'interactive', status: body.decision === 'approve' ? 'queued' : 'failed', snapshot_version: 1, created_at: nowIso(), updated_at: nowIso() } })
        }
        return json({ error: 'RESOURCE_CONFLICT', message: 'The data agent run is no longer in a state that accepts this update' }, 409)
      }
      return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    }
    if (run.status !== 'waiting_approval') {
      return json({ error: 'RESOURCE_CONFLICT', message: 'The data agent run is no longer in a state that accepts this update' }, 409)
    }
    if (run.approval_expires && Number(run.approval_expires) <= nowMs()) {
      const expiredAt = nowIso()
      await failPendingApprovalRuns(db, workspaceId, run.id, 'APPROVAL_EXPIRED', expiredAt)
      await settleExpiredAssistant(db, run, expiredAt)
      await touchAgentMeta(db, workspaceId, run.agent_id, { lastRunAt: expiredAt, lastRunStatus: 'failed', updatedAt: expiredAt })
      await upsertRunEvent(db, workspaceId, run.id, (await maxEventSeq(db, run.id)) + 1, 'error', 'The approval request expired before it was answered.', expiredAt)
      notify()
      return json({ error: 'RESOURCE_CONFLICT', message: 'The data agent run is no longer in a state that accepts this update' }, 409)
    }
    if (run.approval_checkpoint !== checkpointId) {
      return json({ error: 'RESOURCE_CONFLICT', message: 'The data agent run is no longer in a state that accepts this update' }, 409)
    }
    const decided = await setApprovalDecisionState(db, workspaceId, run.id, body.decision === 'approve', checkpointId)
    if (!decided) {
      return json({ error: 'RESOURCE_CONFLICT', message: 'The data agent run is no longer in a state that accepts this update' }, 409)
    }
    const at = nowIso()
    if (body.decision === 'reject') {
      const turn = await collectRunTurn(run.id)
      await saveAssistantRow(run, {
        content: turn.partial, status: 'failed', seq: await maxEventSeq(db, run.id) + 1, errorCode: 'APPROVAL_REJECTED',
        errorMessage: 'The requested action was rejected.',
        toolTimeline: turn.toolTimeline, turnDetail: turn.turnDetail,
        ...(turn.images.length ? { images: turn.images } : {}), at,
      })
      if (run.message_id != null) await updateMessageStatus(db, workspaceId, Number(run.message_id), 'failed', at)
      if (await conversationExists(db, workspaceId, run.conversation_id)) {
        await touchConversationAfterAssistant(db, workspaceId, run.conversation_id, '', at)
      }
      await touchAgentMeta(db, workspaceId, run.agent_id, { lastRunAt: at, lastRunStatus: 'failed', updatedAt: at })
      await db.prepare(`INSERT OR IGNORE INTO local_dashboard_run_events (run_id, workspace_id, seq, type, content, created_at)
        VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM local_dashboard_run_events WHERE run_id = ?), 'error', ?, ?)`)
        .bind(run.id, workspaceId, run.id, 'The requested action was rejected.', at).run()
    } else {
      await saveAssistantRow(run, { content: '', status: 'running', seq: 0, at })
      await db.prepare(`INSERT OR IGNORE INTO local_dashboard_run_events (run_id, workspace_id, seq, type, content, created_at)
        VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM local_dashboard_run_events WHERE run_id = ?), 'approval.decided', ?, ?)`)
        .bind(run.id, workspaceId, run.id, JSON.stringify({ checkpoint_id: checkpointId, decision: 'approve' }), at).run()
    }
    notify()
    const fresh = await findRun(db, workspaceId, run.id)
    executorTick()
    return json({ data: runDTO(fresh ?? run, { detail: true, now: nowMs() }) })
  }

  async function handleStream(request: Request, ctx: RouteContext): Promise<Response> {
    if (request.method.toUpperCase() !== 'GET') return methodNotAllowed('GET')
    const conversation = await findConversation(db, workspaceId, ctx.conversationId!)
    if (!conversation) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    const queryRunId = ctx.query.get('run_id') || ''
    const lastEventId = request.headers.get('last-event-id') || ''
    const parsedLast = Number(lastEventId)
    const queryAfter = Number(ctx.query.get('after_seq') || '0')
    const lastSeq = Math.max(Number.isFinite(queryAfter) ? queryAfter : 0, Number.isFinite(parsedLast) ? parsedLast : 0)
    const run = queryRunId
      ? await findConversationRun(db, conversation.id, queryRunId)
      : await latestActiveRun(db, workspaceId, conversation.id)
        ?? await db.prepare(`SELECT * FROM local_dashboard_runs WHERE workspace_id = ? AND conversation_id = ?
          ORDER BY created_at DESC, id DESC LIMIT 1`).bind(workspaceId, conversation.id).first<RunRow>()
    if (!run) return json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
    let closeNow: (() => void) | null = null
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        const encoder = new TextEncoder()
        let closed = false
        let sentSeq = lastSeq
        let heartbeat: ReturnType<typeof setInterval> | undefined
        let fallback: ReturnType<typeof setInterval> | undefined
        const send = (event: string, payload: unknown): void => {
          if (closed) return
          try {
            streamController.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`))
          } catch {
            close()
          }
        }
        const close = (): void => {
          if (closed) return
          closed = true
          if (heartbeat) clearInterval(heartbeat)
          if (fallback) clearInterval(fallback)
          waiters.delete(poll)
          try { streamController.close() } catch { /* already closed */ }
        }
        closeNow = close
        let flushing: Promise<void> | null = null
        const flushEvents = (): Promise<void> => {
          if (flushing) return flushing
          flushing = (async () => {
            if (closed) return
            const rows = await listRunEventRows(db, run.id, sentSeq)
            for (const row of rows) {
              if (row.seq <= sentSeq) continue
              sentSeq = row.seq
              send(row.type, runEventPayload(run, row))
              if (row.type === 'message.final' || row.type === 'error') {
                close()
                return
              }
            }
          })().finally(() => { flushing = null })
          return flushing
        }
        const poll = (): void => { void flushEvents().catch(close) }
        // Order the wire the way the backend does: retry, hello, then replay.
        const initialise = async (): Promise<void> => {
          const fresh = await findRun(db, workspaceId, run.id)
          if (closed) return
          try {
            streamController.enqueue(encoder.encode('retry: 5000\n\n'))
          } catch {
            close(); return
          }
          send('hello', {
            run_id: run.id,
            conversation_id: run.conversation_id,
            after_seq: sentSeq,
            run_status: fresh?.status || run.status,
            server_time: nowIso(),
          })
          waiters.add(poll)
          await flushEvents()
          if (closed) return
          heartbeat = setInterval(() => send('ping', {}), STREAM_HEARTBEAT_MS)
          heartbeat.unref?.()
          fallback = setInterval(async () => {
            if (closed) return
            const latest = await findRun(db, workspaceId, run.id)
            if (!latest) {
              // A deleted agent/conversation took the run with it: close instead
              // of holding the stream open forever.
              close()
              return
            }
            if (isTerminalRun(latest.status)) {
              await flushEvents()
              if (closed) return
              send('run.status', { run_id: latest.id, conversation_id: latest.conversation_id, run_status: latest.status, server_time: nowIso() })
              close()
            }
          }, STREAM_FALLBACK_MS)
          fallback.unref?.()
        }
        void initialise().catch(close)
        request.signal.addEventListener('abort', close, { once: true })
      },
      cancel() {
        // A client that drops the stream must release its timers and waiters.
        closeNow?.()
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  }

  function runEventPayload(run: RunRow, event: RunEventRow): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      run_id: run.id,
      conversation_id: run.conversation_id,
      ...(run.message_id != null ? { message_id: Number(run.message_id) } : {}),
      seq: Number(event.seq),
      type: event.type,
      created_at: event.created_at,
    }
    if (event.content) {
      payload.content = event.content
    } else if (event.type === 'message.start' || event.type === 'thinking.start') {
      payload.content = ''
    }
    return payload
  }

  async function handleWorkerStatus(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== 'GET') return methodNotAllowed('GET')
    const at = nowIso()
    return json({
      data: {
        id: 'local-first',
        connected: true,
        last_heartbeat_at: at,
        worker_version: 'local-first',
        runtime_health: null,
      },
    })
  }

  async function handleProviders(request: Request, ctx: RouteContext): Promise<Response> {
    if (request.method.toUpperCase() !== 'GET') return methodNotAllowed('GET')
    if (!ctx.params.provider) {
      return json({ data: PROVIDERS })
    }
    const catalog = await providerModels(ctx.params.provider, doFetch)
    return json({ data: catalog })
  }

  async function handleDeployment(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== 'GET') return json({ error: 'LOCAL_NOT_SUPPORTED', message: 'This action is not available in local-first mode' }, 501)
    return json({
      data: {
        id: 'local-first', workspace_id: dtoWorkspace(), deployment_mode: 'selfhost', status: 'connected',
        cf_worker_name: '', runtime_version: '', runtime_shard_id: null, assignment_generation: 1,
        last_seen_at: nowIso(), connected_at: nowIso(), revoked_at: null,
        cf_model_provider: String(env.MODEL_PROVIDER || ''),
        wake_registered: true, created_at: nowIso(), updated_at: nowIso(),
      },
    })
  }

  function unsupportedListOrError(request: Request, listShaped: boolean): Response {
    const method = request.method.toUpperCase()
    if (listShaped && (method === 'GET' || method === 'HEAD')) {
      return json({ data: [], items: [] })
    }
    return json({ error: 'LOCAL_NOT_SUPPORTED', message: 'This action is not available in local-first mode' }, 501)
  }

  function methodNotAllowed(allow: string): Response {
    return json({ error: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' }, 405, { allow })
  }

  function registryError(status: number, body: Record<string, unknown>): Response {
    const code = typeof body.error === 'string' ? body.error : 'INVALID_INPUT'
    const messages: Record<string, string> = {
      AGENT_NOT_FOUND: 'Data agent resource not found',
      AGENT_CONFLICT: 'The data agent run is no longer in a state that accepts this update',
      PRIMARY_PROTECTED: 'The primary agent cannot be deleted',
      ORCHESTRATOR_PROTECTED: 'The orchestrator cannot be deleted',
      INVALID_GOAL: 'goal must be 1-8000 characters',
      INVALID_NAME: 'name must be 1-120 characters',
      INVALID_AGENT: 'Invalid agent configuration',
      INVALID_TIMEZONE: 'timezone must be an IANA time zone',
      NO_MODEL: 'model is required',
      BOT_LIMIT: 'Maximum number of agents reached',
      NAME_MISMATCH: 'name must match the agent name',
    }
    const mapped = status === 404 ? 404 : status === 409 ? 409 : 400
    const wire = code === 'AGENT_NOT_FOUND' ? 'RESOURCE_NOT_FOUND'
      : code === 'AGENT_CONFLICT' || code === 'NAME_MISMATCH' || code === 'PRIMARY_PROTECTED' || code === 'ORCHESTRATOR_PROTECTED' ? 'RESOURCE_CONFLICT'
      : code === 'BOT_LIMIT' ? 'RESOURCE_CONFLICT' : 'INVALID_INPUT'
    return json({ error: wire, message: messages[code] || 'Invalid agent configuration' }, mapped)
  }

  async function readJson(request: Request, limit: number, message: string): Promise<Record<string, unknown>> {
    let raw: string
    try {
      raw = new TextDecoder().decode(await readBoundedRequestBody(request, limit))
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) throw new DashboardError(413, 'PAYLOAD_TOO_LARGE', `Body must be at most ${limit} bytes`, { connection: 'close' })
      throw INVALID_JSON(message)
    }
    return parseJsonObject(raw, message)
  }

  async function readJsonOptional(request: Request, limit: number, message: string): Promise<Record<string, unknown>> {
    let raw: string
    try {
      raw = new TextDecoder().decode(await readBoundedRequestBody(request, limit))
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) throw new DashboardError(413, 'PAYLOAD_TOO_LARGE', `Body must be at most ${limit} bytes`, { connection: 'close' })
      throw INVALID_JSON(message)
    }
    if (!raw.trim()) return {}
    return parseJsonObject(raw, message)
  }

  // -------------------------------------------------------------------------
  // Routing table (mirrors router/always_on.go + data_agent.go)
  // -------------------------------------------------------------------------

  function parsePath(pathname: string): { name: string, context: RouteContext } | null {
    const parts = pathname.split('/').filter(Boolean).map((part) => {
      try { return decodeURIComponent(part) } catch { return part }
    })
    if (parts[0] !== 'api' || parts[1] !== 'v1' || parts[2] !== 'always-on') return null
    const rest = parts.slice(3)
    const ctx: RouteContext = { workspaceId, query: new URLSearchParams(''), params: {} }
    if (rest[0] === 'agents') {
      if (rest.length === 1) return { name: 'agent', context: ctx }
      ctx.agentId = rest[1]
      if (rest.length === 2) return { name: 'agent', context: ctx }
      if (rest.length === 3 && rest[2] === 'conversations') return { name: 'conversations', context: ctx }
      if (rest.length === 3 && rest[2] === 'runs') return { name: 'agent-runs', context: ctx }
      if (rest.length === 4 && rest[2] === 'runs') { ctx.runId = rest[3]; return { name: 'agent-run', context: ctx } }
      return { name: 'agent-extra', context: ctx }
    }
    if (rest[0] === 'conversations') {
      ctx.conversationId = rest[1]
      if (rest.length === 2) return { name: 'conversation', context: ctx }
      if (rest.length === 3 && rest[2] === 'messages') return { name: 'messages', context: ctx }
      if (rest.length === 3 && rest[2] === 'stream') return { name: 'stream', context: ctx }
      if (rest.length === 3 && rest[2] === 'delegations') return { name: 'delegations', context: ctx }
      return { name: 'conversation-extra', context: ctx }
    }
    if (rest[0] === 'runs' && rest.length === 3) {
      ctx.runId = rest[1]
      if (rest[2] === 'events') return { name: 'run-events', context: ctx }
      if (rest[2] === 'cancel') return { name: 'run-cancel', context: ctx }
      if (rest[2] === 'approval') return { name: 'run-approval', context: ctx }
    }
    if (rest[0] === 'orchestrator' && rest.length === 1) return { name: 'orchestrator', context: ctx }
    if (rest[0] === 'delegations' && rest.length === 1) return { name: 'delegation-create', context: ctx }
    if (rest[0] === 'worker' && rest.length === 1) return { name: 'worker', context: ctx }
    if (rest[0] === 'providers' && rest.length === 1) return { name: 'providers', context: ctx }
    if (rest[0] === 'providers' && rest.length === 3 && rest[2] === 'models') {
      ctx.params.provider = rest[1]
      return { name: 'provider-models', context: ctx }
    }
    if (rest[0] === 'providers') return { name: 'providers', context: ctx }
    if (rest[0] === 'deployment' && rest.length === 1) return { name: 'deployment', context: ctx }
    if (rest[0] === 'deployment' && rest[1] === 'cloudflare' && rest.length === 2) return { name: 'deployment-cloudflare', context: ctx }
    if (rest[0] === 'deployment' && rest[1] === 'connectors' && rest.length === 2) return { name: 'deployment-connectors', context: ctx }
    if (rest[0] === 'deployment') return { name: 'deployment-extra', context: ctx }
    if (rest[0] === 'agent-tools') return { name: 'agent-tools', context: ctx }
    if (rest[0] === 'ui-login') return { name: 'ui-login', context: ctx }
    return { name: 'unknown', context: ctx }
  }

  async function dispatch(request: Request, name: string, ctx: RouteContext): Promise<Response> {
    switch (name) {
      case 'agent': return (await handleAgents(request, ctx)) ?? json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      case 'conversations': return (await handleConversations(request, ctx)) ?? json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      case 'conversation': return (await handleConversations(request, ctx)) ?? json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      case 'messages': return (await handleMessages(request, ctx)) ?? json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      case 'delegations': return (await handleConversationDelegations(request, ctx)) ?? json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      case 'stream': return await handleStream(request, ctx)
      case 'agent-runs': return (await handleRuns(request, ctx)) ?? json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      case 'agent-run': return (await handleRuns(request, ctx)) ?? json({ error: 'RESOURCE_NOT_FOUND', message: 'Data agent resource not found' }, 404)
      case 'run-events': case 'run-cancel': case 'run-approval': return await handleRunAction(request, ctx)
      case 'orchestrator': return await handleOrchestrator(request)
      case 'delegation-create': return json({ error: 'LOCAL_NOT_SUPPORTED', message: 'Agent-to-agent delegation setup is not available in local-first mode' }, 501)
      case 'worker': return await handleWorkerStatus(request)
      case 'providers': case 'provider-models': return await handleProviders(request, ctx)
      case 'deployment': return await handleDeployment(request)
      case 'deployment-cloudflare': {
        if (request.method.toUpperCase() === 'GET') return json({ data: null })
        return json({ error: 'LOCAL_NOT_SUPPORTED', message: 'This action is not available in local-first mode' }, 501)
      }
      case 'deployment-connectors': {
        if (request.method.toUpperCase() === 'GET') return json({ connectors: [] })
        return unsupportedListOrError(request, false)
      }
      case 'deployment-extra': return unsupportedListOrError(request, false)
      case 'agent-tools': return unsupportedListOrError(request, false)
      case 'ui-login': return unsupportedListOrError(request, false)
      case 'agent-extra': {
        // agents/{id}/{sub}: tokens, schedules, monitors, followups and command
        // listings are empty locally; everything else refuses explicitly so a
        // local id never reaches the cloud.
        const sub = new URL(request.url).pathname.replace(/^.*\/agents\/[^/]+\//, '')
        const listShaped = /^(tokens|prompt-versions|deferred-tools|monitors|monitor-sources|followups|schedules|commands)(?:\/|$)/.test(sub)
        return unsupportedListOrError(request, listShaped)
      }
      case 'conversation-extra': return unsupportedListOrError(request, false)
      default: return unsupportedListOrError(request, request.method.toUpperCase() === 'GET' && /\/[a-z-]+s(?:\?|$)/.test(new URL(request.url).pathname))
    }
  }

  return {
    async start() {
      await ensureSchema()
      // Restart: a run that was executing lost its in-process executor. Never
      // guess whether an effect happened; mark it failed, not queued.
      const interrupted = await db.prepare(`SELECT * FROM local_dashboard_runs WHERE workspace_id = ? AND status IN ('running','streaming')`)
        .bind(workspaceId).all<RunRow>()
      for (const run of interrupted.results) {
        const at = nowIso()
        await markRunStale(db, workspaceId, run.id, at)
        const terminalSeq = await maxEventSeq(db, run.id) + 1
        const turn = await collectRunTurn(run.id)
        await saveAssistantRow(run, {
          content: turn.partial, status: 'failed', seq: terminalSeq, errorCode: 'STALE_RUN',
          errorMessage: 'The run did not finish within its allowed time.',
          toolTimeline: turn.toolTimeline, turnDetail: turn.turnDetail, at,
        })
        if (run.message_id != null) await updateMessageStatus(db, workspaceId, Number(run.message_id), 'failed', at)
        await touchAgentMeta(db, workspaceId, run.agent_id, { lastRunAt: at, lastRunStatus: 'failed', updatedAt: at })
        await upsertRunEvent(db, workspaceId, run.id, terminalSeq, 'error', 'The run did not finish within its allowed time.', at)
      }
      await expirePendingApprovals(db, workspaceId, nowMs())
      executorTimer = setInterval(executorTick, 500)
      executorTimer.unref()
      executorTick()
    },
    async stop() {
      stopped = true
      if (executorTimer) clearInterval(executorTimer)
      executorTimer = undefined
      for (const controller of running.values()) controller.abort(new Error('shutdown'))
      running.clear()
      shutdown.abort()
      for (const wake of [...waiters]) wake()
      await executorRunning
      await Promise.allSettled([...executions])
    },
    async handle(request) {
      const url = new URL(request.url)
      const parsed = parsePath(url.pathname)
      if (!parsed) return undefined
      // Query params belong to this request; copy them into the context.
      parsed.context.query = url.searchParams
      // Auth first: unknown ids never reach the cloud or leak existence.
      const auth = await options.auth.check({
        get: (name) => request.headers.get(name),
      })
      if (!auth.ok) {
        return json({ error: auth.error, message: auth.message }, auth.status)
      }
      try {
        return await dispatch(request, parsed.name, parsed.context)
      } catch (error) {
        if (error instanceof DashboardError) {
          return json({ error: error.code, message: error.message }, error.status, error.headers)
        }
        log?.(`local-first dashboard error: ${error instanceof Error ? error.message : String(error)}`)
        return json({ error: 'INTERNAL_ERROR', message: 'Failed to process data agent request' }, 500)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Provider catalogs
// ---------------------------------------------------------------------------

interface ProviderEntry {
  id: string
  label: string
  chat_base_url: string
  protocol: string
  models_url: string
  models_fetchable: boolean
}

const PROVIDERS: ProviderEntry[] = [
  { id: 'openrouter', label: 'OpenRouter', chat_base_url: 'https://openrouter.ai/api/v1', protocol: 'openai', models_url: 'https://openrouter.ai/api/v1/models', models_fetchable: true },
  { id: 'netra', label: 'Netra Runtime', chat_base_url: 'https://api.netraruntime.com/v1', protocol: 'openai', models_url: 'https://api.netraruntime.com/v1/models', models_fetchable: true },
  { id: 'sumopod', label: 'Sumopod', chat_base_url: 'https://ai.sumopod.com/v1', protocol: 'openai', models_url: '', models_fetchable: false },
  { id: 'commandcode', label: 'Command Code', chat_base_url: 'https://api.commandcode.ai/provider/v1', protocol: 'openai', models_url: 'https://api.commandcode.ai/provider/v1/models', models_fetchable: true },
  { id: 'opencode', label: 'OpenCode Zen', chat_base_url: 'https://opencode.ai/zen/v1', protocol: 'openai', models_url: 'https://opencode.ai/zen/v1/models', models_fetchable: true },
  { id: 'openai-compatible', label: 'OpenAI Compatible', chat_base_url: '', protocol: 'openai', models_url: '', models_fetchable: false },
  { id: 'claude-compatible', label: 'Claude Compatible', chat_base_url: '', protocol: 'anthropic', models_url: '', models_fetchable: false },
]

const MODEL_CACHE = new Map<string, { at: number, catalog: ProviderCatalog }>()
const MODEL_CACHE_TTL_MS = 60 * 60_000
const PREFERRED_MODELS = ['anthropic/claude-sonnet-4.5', 'openai/gpt-4o', 'google/gemini-2.0-flash-001', 'meta-llama/llama-3.3-70b-instruct']

interface RawModelRef { id?: string, name?: string, display_name?: string, supported_endpoints?: string[], type?: string }

function prettifyTokens(value: string): string {
  return value.split(/\s+/).filter(Boolean).map((word) => word.length > 1 && word.slice(1) === word.slice(1).toLowerCase()
    ? word[0].toUpperCase() + word.slice(1) : word).join(' ')
}

function prettifyModelId(id: string): string {
  return prettifyTokens(id.replace(/[\/\-_.]/g, ' '))
}

function vendorLabel(vendor: string): string {
  const map: Record<string, string> = { openai: 'OpenAI', 'meta-llama': 'Meta Llama', mistralai: 'Mistral AI', qwen: 'Qwen', nvidia: 'NVIDIA' }
  return map[vendor.toLowerCase()] ?? prettifyTokens(vendor.replace(/-/g, ' '))
}

const NON_CHAT_HINTS = ['embed', 'whisper', 'tts', 'dall-e', 'moderation', 'rerank', 'davinci', 'babbage']

interface ProviderCatalog {
  default_model: string
  groups: Array<{
    id: string
    label: string
    models: Array<{ id: string, label: string, credits_per_request: null, logo_url: null }>
  }>
}

function groupCatalog(models: RawModelRef[], provider: ProviderEntry): ProviderCatalog {
  if (provider.id === 'openrouter') {
    const groups = new Map<string, { id: string, label: string, models: Array<{ id: string, label: string }> }>()
    for (const model of models) {
      const id = String(model.id ?? '').trim()
      if (!id) continue
      const slash = id.indexOf('/')
      const vendor = slash > 0 ? id.slice(0, slash) : id
      let label = String(model.name ?? '').trim()
      if (label) {
        if (label.startsWith(': ')) label = label.slice(2).trim()
        const idx = label.indexOf(': ')
        if (idx >= 0 && label.slice(0, idx).toLowerCase() === vendor.toLowerCase()) label = label.slice(idx + 2).trim()
      }
      if (!label) label = id
      let group = groups.get(vendor)
      if (!group) { group = { id: vendor, label: vendorLabel(vendor), models: [] }; groups.set(vendor, group) }
      group.models.push({ id, label })
    }
    const sorted = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label))
    const all = sorted.flatMap(g => g.models.map(m => m.id))
    const preferred = PREFERRED_MODELS.find(id => all.includes(id)) ?? all[0] ?? ''
    return { default_model: preferred, groups: sorted.map(g => ({ id: g.id, label: g.label, models: g.models.map(m => ({ id: m.id, label: m.label, credits_per_request: null, logo_url: null })) })) }
  }
  const seen = new Set<string>()
  const rows: Array<{ id: string, label: string }> = []
  for (const model of models) {
    const id = String(model.id ?? model.display_name ?? model.name ?? '').trim()
    if (!id || seen.has(id)) continue
    const lower = id.toLowerCase()
    if (NON_CHAT_HINTS.some(hint => lower.includes(hint))) continue
    if (model.type && model.type !== 'chat') continue
    if (model.supported_endpoints && model.supported_endpoints.length > 0) {
      const chat = model.supported_endpoints.some((endpoint) => {
        const clean = endpoint.toLowerCase().replace(/^\/v1/, '')
        return clean === '/chat/completions' || clean === '/v1/chat/completions'
      })
      if (!chat) continue
    }
    seen.add(id)
    const label = String(model.name ?? model.display_name ?? '').trim() || prettifyModelId(id)
    rows.push({ id, label })
  }
  if (!rows.length) return { default_model: '', groups: [] }
  rows.sort((a, b) => a.label.localeCompare(b.label))
  return {
    default_model: rows[0].id,
    groups: [{ id: provider.id, label: provider.label, models: rows.map(m => ({ id: m.id, label: m.label, credits_per_request: null, logo_url: null })) }],
  }
}

function parseModelList(body: string): RawModelRef[] {
  try {
    const parsed = JSON.parse(body) as unknown
    if (Array.isArray(parsed)) return parsed as RawModelRef[]
    if (parsed && typeof parsed === 'object') {
      const data = (parsed as { data?: RawModelRef[] }).data
      if (Array.isArray(data) && data.length) return data
      const models = (parsed as { models?: RawModelRef[] }).models
      if (Array.isArray(models) && models.length) return models
    }
  } catch {
    // not JSON
  }
  return []
}

async function providerModels(providerId: string, doFetch: typeof fetch): Promise<ProviderCatalog> {
  const provider = PROVIDERS.find(p => p.id === providerId.trim().toLowerCase())
  if (!provider) throw new DashboardError(400, 'INVALID_INPUT', 'Unknown provider')
  if (!provider.models_fetchable || !provider.models_url) {
    throw new DashboardError(400, 'INVALID_INPUT', `provider "${provider.id}" has no model listing; type the model id in the form`)
  }
  const cached = MODEL_CACHE.get(provider.id)
  if (cached && Date.now() - cached.at < MODEL_CACHE_TTL_MS) return cached.catalog
  const modelsUrl = provider.models_url
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  timer.unref?.()
  try {
    const response = await doFetch(modelsUrl, { headers: { accept: 'application/json' }, redirect: 'manual', signal: controller.signal })
    if (!response.ok) throw new Error(`provider answered ${response.status}`)
    const body = await response.text()
    const models = parseModelList(body)
    if (!models.length) throw new Error('provider returned no usable models')
    const catalog = groupCatalog(models, provider)
    MODEL_CACHE.set(provider.id, { at: Date.now(), catalog })
    return catalog
  } catch {
    throw new DashboardError(502, 'NETWORK_ERROR', 'Provider is unreachable right now')
  } finally {
    clearTimeout(timer)
  }
}

/** The Durable Object name used by the local namespace; duplicated to avoid an import cycle. */
function durableObjectName(workspaceID: string, agentID: string): string {
  return `w:${workspaceID}:a:${agentID}`
}
