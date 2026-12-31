/**
 * Local SQLite storage and DTO shapes for the local-first dashboard API.
 *
 * The bundled Always-On UI talks to the Cloudflare/Firmngin DTOs
 * (`packages/agent-selfhost/src/channel/dashboard-api.ts` answers those routes
 * from local rows). All tables here are additive (`CREATE TABLE IF NOT EXISTS`)
 * beside the existing channel tables in the process's own `CHAT_DB`.
 */

import type { D1DatabaseLike } from '../sqlite.ts'
import { findingKey, parseFindings, REPORT_FINDINGS_TOOL, type ReportFindings } from '../../../worker-cf/src/pi/findings.ts'

const CONVERSATIONS_DDL = `CREATE TABLE IF NOT EXISTS local_dashboard_conversations (
  workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '', is_system INTEGER NOT NULL DEFAULT 0,
  title_source TEXT NOT NULL DEFAULT '', pending_title_run_id TEXT,
  last_message_at TEXT, last_message_preview TEXT NOT NULL DEFAULT '',
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`

const CONVERSATIONS_INDEX = `CREATE INDEX IF NOT EXISTS local_dashboard_conv_agent
  ON local_dashboard_conversations (workspace_id, agent_id, last_message_at DESC, created_at DESC)`

const MESSAGES_DDL = `CREATE TABLE IF NOT EXISTS local_dashboard_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  run_id TEXT, role TEXT NOT NULL, source TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '', content_format TEXT NOT NULL DEFAULT 'markdown',
  status TEXT NOT NULL, error_code TEXT, error_message TEXT,
  tool_timeline TEXT, turn_detail TEXT, attachments TEXT, images TEXT,
  seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`

const MESSAGES_INDEX = `CREATE INDEX IF NOT EXISTS local_dashboard_msg_conv
  ON local_dashboard_messages (workspace_id, conversation_id, id)`

const RUNS_DDL = `CREATE TABLE IF NOT EXISTS local_dashboard_runs (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL, message_id INTEGER,
  status TEXT NOT NULL, source TEXT NOT NULL, lane TEXT NOT NULL,
  output TEXT NOT NULL DEFAULT '', error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '', idempotency_key TEXT NOT NULL DEFAULT '',
  payload_sha256 TEXT NOT NULL DEFAULT '', config_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
  approval_checkpoint TEXT, approval_tool TEXT, approval_tool_args TEXT,
  approval_created TEXT, approval_expires TEXT, approved_checkpoint TEXT)`

const RUNS_INDEXES = [
  `CREATE INDEX IF NOT EXISTS local_dashboard_run_agent
    ON local_dashboard_runs (workspace_id, agent_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS local_dashboard_run_conv
    ON local_dashboard_runs (workspace_id, conversation_id, message_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS local_dashboard_run_key
    ON local_dashboard_runs (workspace_id, agent_id, idempotency_key)
    WHERE idempotency_key <> ''`,
]

const EVENTS_DDL = `CREATE TABLE IF NOT EXISTS local_dashboard_run_events (
  run_id TEXT NOT NULL, workspace_id TEXT NOT NULL, seq INTEGER NOT NULL,
  type TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq))`

const AGENT_META_DDL = `CREATE TABLE IF NOT EXISTS local_agent_meta (
  workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  last_run_at TEXT, last_run_status TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workspace_id, agent_id))`

const FINDINGS_DDL = `CREATE TABLE IF NOT EXISTS local_findings (
  workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, finding_key TEXT NOT NULL,
  subject TEXT NOT NULL, context TEXT NOT NULL DEFAULT '', state TEXT NOT NULL,
  conversation_id TEXT NOT NULL, run_id TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id, finding_key))`

export async function ensureDashboardSchema(db: D1DatabaseLike): Promise<void> {
  await db.batch([
    db.prepare(CONVERSATIONS_DDL),
    db.prepare(CONVERSATIONS_INDEX),
    db.prepare(MESSAGES_DDL),
    db.prepare(MESSAGES_INDEX),
    db.prepare(RUNS_DDL),
    ...RUNS_INDEXES.map((sql) => db.prepare(sql)),
    db.prepare(EVENTS_DDL),
    db.prepare(AGENT_META_DDL),
    db.prepare(FINDINGS_DDL),
  ])
}

// ---------------------------------------------------------------------------
// DTOs (identical field names to firmnginbe controller DTOs)
// ---------------------------------------------------------------------------

export interface ConversationRow {
  workspace_id: string
  agent_id: string
  id: string
  title: string
  is_system: number
  title_source: string
  pending_title_run_id: string | null
  last_message_at: string | null
  last_message_preview: string
  message_count: number
  created_at: string
  updated_at: string
}

export function conversationDTO(row: ConversationRow, cloudWorkspaceId?: string): Record<string, unknown> {
  return {
    id: row.id,
    agent_kind: 'data',
    agent_id: row.agent_id,
    workspace_id: cloudWorkspaceId || row.workspace_id,
    user_id: '00000000-0000-4000-8000-000000000000',
    title: row.title,
    is_system: Number(row.is_system) === 1,
    ...(row.last_message_at ? { last_message_at: row.last_message_at } : {}),
    last_message_preview: row.last_message_preview,
    message_count: Number(row.message_count) || 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export interface MessageRow {
  id: number
  workspace_id: string
  agent_id: string
  conversation_id: string
  run_id: string | null
  role: string
  source: string
  content: string
  content_format: string
  status: string
  error_code: string | null
  error_message: string | null
  tool_timeline: string | null
  turn_detail: string | null
  attachments: string | null
  images: string | null
  seq: number
  created_at: string
  updated_at: string
  turn_message_id?: number
}

export interface RunRow {
  id: string
  workspace_id: string
  agent_id: string
  conversation_id: string
  message_id: number | null
  status: string
  source: string
  lane: string
  output: string
  error_code: string
  error_message: string
  idempotency_key: string
  payload_sha256: string
  config_revision: number
  created_at: string
  started_at: string | null
  completed_at: string | null
  duration_ms: number
  updated_at: string
  approval_checkpoint: string | null
  approval_tool: string | null
  approval_tool_args: string | null
  approval_created: string | null
  approval_expires: string | null
  approved_checkpoint: string | null
}

export interface RunEventRow {
  run_id: string
  workspace_id: string
  seq: number
  type: string
  content: string
  created_at: string
}

/** The public error mapping of services.AlwaysOnPublicRunError (go backend). */
export function publicRunError(code: string): { code: string, message: string } {
  switch (code) {
    case '': return { code: '', message: '' }
    case 'QUOTA_EXCEEDED': return { code, message: 'The available AI balance or quota is insufficient.' }
    case 'SESSION_BUSY': return { code, message: 'The agent conversation is busy.' }
    case 'CHAT_ENGINE_RATE_LIMITED': return { code, message: 'The AI service is temporarily rate limited.' }
    case 'TIMEOUT': return { code, message: 'The run exceeded its time limit.' }
    case 'AGENT_DISABLED': return { code, message: 'The agent is disabled or no longer available.' }
    case 'HITL_PENDING': return { code, message: 'The run requires human approval, which scheduled runs do not support.' }
    case 'STALE_RUN': return { code, message: 'The run did not finish within its allowed time.' }
    case 'APPROVAL_REJECTED': return { code, message: 'The requested action was rejected.' }
    case 'APPROVAL_EXPIRED': return { code, message: 'The approval request expired before it was answered.' }
    case 'CANCELLED_BY_USER': return { code, message: 'The run was cancelled.' }
    case 'RUN_SNAPSHOT_INVALID': return { code, message: 'This run has no supported execution snapshot. Start a new run.' }
    case 'MODEL_AUTH': case 'MODEL_AUTH_FAILED': return { code, message: 'The model provider rejected the Worker credentials.' }
    case 'MODEL_REQUEST_FAILED': return { code, message: 'The model provider could not accept the request.' }
    case 'MODEL_PROVIDER_INVALID': return { code, message: "The Worker's model provider setting does not match the agent's model." }
    case 'SUBREQUEST_BUDGET': return { code, message: 'The Worker ran out of its request allowance before the reply finished.' }
    case 'EMPTY_RESPONSE': return { code, message: 'The agent finished without a reply.' }
    case 'CONFIG_INVALID': return { code, message: "The agent's model configuration is invalid." }
    case 'MODEL_RATE_LIMITED': return { code, message: 'The model provider is rate limiting requests. Try again shortly.' }
    case 'MODEL_UNAVAILABLE': case 'MODEL_ERROR': case 'WORKER_ERROR': case 'WORKER_OFFLINE':
      return { code, message: 'The agent could not complete the model call.' }
    case 'CONTEXT_TOO_LARGE': return { code, message: 'This conversation is too long for the selected model. Start a new chat.' }
    case 'MCP_SCOPE_DENIED': return { code, message: 'The agent tried to use a tool that its MCP scopes do not allow.' }
    case 'CHAT_ENGINE_AUTH': case 'CHAT_ENGINE_UNAVAILABLE': case 'CHAT_ENGINE_ERROR': case 'INTERNAL_ERROR':
      return { code, message: 'The run could not be completed.' }
    default: return { code: 'INTERNAL_ERROR', message: 'The run could not be completed.' }
  }
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

function parseJsonColumn(value: string | null): JsonValue | undefined {
  if (!value) return undefined
  try {
    return JSON.parse(value) as JsonValue
  } catch {
    return undefined
  }
}

export function messageDTO(row: MessageRow): Record<string, unknown> {
  const timeline = parseJsonColumn(row.tool_timeline)
  const detail = parseJsonColumn(row.turn_detail)
  const attachments = parseJsonColumn(row.attachments)
  const images = parseJsonColumn(row.images)
  return {
    id: Number(row.id),
    conversation_id: row.conversation_id,
    agent_kind: 'data',
    ...(row.run_id ? { run_id: row.run_id } : {}),
    role: row.role,
    source: row.source,
    content: row.content,
    content_format: row.content_format || 'markdown',
    status: row.status,
    ...(row.error_code ? { run_error_code: publicRunError(row.error_code).code } : {}),
    ...(row.error_message ? { run_error_message: row.error_message } : {}),
    ...(timeline !== undefined ? { tool_timeline: timeline } : {}),
    ...(detail !== undefined ? { turn_detail: detail } : {}),
    ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
    ...(Array.isArray(images) && images.length ? { images } : {}),
    seq: Number(row.seq) || 0,
    turn_message_id: Number(row.turn_message_id ?? row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export function runDTO(row: RunRow, options: { detail?: boolean, now?: number } = {}): Record<string, unknown> {
  const error = publicRunError(row.error_code || (row.status === 'failed' ? 'INTERNAL_ERROR' : ''))
  const pending = options.detail === true && row.status === 'waiting_approval' && row.approval_checkpoint && row.approval_expires
    && Number(row.approval_expires) > (options.now ?? Date.now())
  return {
    id: row.id,
    agent_id: row.agent_id,
    conversation_id: row.conversation_id,
    ...(row.message_id != null ? { message_id: Number(row.message_id) } : {}),
    config_revision: Number(row.config_revision) || 0,
    idempotency_key: row.idempotency_key || '',
    payload_sha256: row.payload_sha256 || '',
    source: row.source,
    lane: row.lane || 'interactive',
    status: row.status,
    ...(row.started_at ? { started_at: row.started_at } : {}),
    ...(row.completed_at ? { completed_at: row.completed_at } : {}),
    duration_ms: Number(row.duration_ms) || 0,
    ...(row.output ? { output: row.output } : {}),
    ...(error.code ? { error_code: error.code } : {}),
    ...(error.message ? { error_message: error.message } : {}),
    snapshot_version: 1,
    ...(pending ? {
      pending_approval: {
        checkpoint_id: row.approval_checkpoint,
        tool_name: row.approval_tool || '',
        created_at: row.approval_created || row.updated_at,
        expires_at: new Date(Number(row.approval_expires)).toISOString(),
      },
    } : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export function runEventDTO(event: RunEventRow, run: RunRow): Record<string, unknown> {
  return {
    run_id: run.id,
    conversation_id: run.conversation_id,
    ...(run.message_id != null ? { message_id: Number(run.message_id) } : {}),
    seq: Number(event.seq),
    type: event.type,
    ...(event.content ? { content: event.content } : {}),
    created_at: event.created_at,
  }
}

export const ACTIVE_RUN_STATUSES = ['queued', 'running', 'streaming'] as const
export const TERMINAL_RUN_STATUSES = ['succeeded', 'failed', 'cancelled'] as const
export const EXECUTING_RUN_STATUSES = ['running', 'streaming'] as const
export const STREAMABLE_RUN_STATUSES = ['queued', 'running', 'streaming', 'waiting_approval'] as const
export const CANCELLABLE_RUN_STATUSES = ['queued', 'running', 'streaming', 'waiting_approval'] as const

export function isTerminalRun(status: string): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)
}

/** Plain text for a preview/title, same rules as the backend's dataAgentPreview. */
export function plainText(content: string): string {
  return content.replace(/<mention\b[^>]*>(.*?)<\/mention>/gs, '@$1').trim().split(/\s+/).filter(Boolean).join(' ')
}

export function truncateRunes(value: string, max: number): string {
  const runes = [...value]
  return runes.length <= max ? value : runes.slice(0, max).join('')
}

export function previewOf(content: string): string {
  return truncateRunes(plainText(content), 280)
}

export function titleFromContent(content: string): string {
  return truncateRunes(plainText(content), 200)
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function findConversation(db: D1DatabaseLike, workspaceId: string, id: string): Promise<ConversationRow | null> {
  return await db.prepare('SELECT * FROM local_dashboard_conversations WHERE workspace_id = ? AND id = ?')
    .bind(workspaceId, id).first<ConversationRow>()
}

export async function findConversationForAgent(
  db: D1DatabaseLike, workspaceId: string, agentId: string, id: string,
): Promise<ConversationRow | null> {
  return await db.prepare('SELECT * FROM local_dashboard_conversations WHERE workspace_id = ? AND agent_id = ? AND id = ?')
    .bind(workspaceId, agentId, id).first<ConversationRow>()
}

export async function listConversationRows(
  db: D1DatabaseLike, workspaceId: string, agentId: string, limit: number, offset: number,
): Promise<ConversationRow[]> {
  const { results } = await db.prepare(`SELECT * FROM local_dashboard_conversations
    WHERE workspace_id = ? AND agent_id = ?
    ORDER BY (last_message_at IS NULL) ASC, last_message_at DESC, created_at DESC
    LIMIT ? OFFSET ?`).bind(workspaceId, agentId, limit, offset).all<ConversationRow>()
  return results
}

export async function findRun(db: D1DatabaseLike, workspaceId: string, runId: string): Promise<RunRow | null> {
  return await db.prepare('SELECT * FROM local_dashboard_runs WHERE workspace_id = ? AND id = ?')
    .bind(workspaceId, runId).first<RunRow>()
}

export async function findAgentRun(
  db: D1DatabaseLike, workspaceId: string, agentId: string, runId: string,
): Promise<RunRow | null> {
  return await db.prepare('SELECT * FROM local_dashboard_runs WHERE workspace_id = ? AND agent_id = ? AND id = ?')
    .bind(workspaceId, agentId, runId).first<RunRow>()
}

export async function findConversationRun(
  db: D1DatabaseLike, conversationId: string, runId: string,
): Promise<RunRow | null> {
  return await db.prepare('SELECT * FROM local_dashboard_runs WHERE conversation_id = ? AND id = ?')
    .bind(conversationId, runId).first<RunRow>()
}

export async function listRunRows(
  db: D1DatabaseLike, workspaceId: string, agentId: string, limit: number, offset: number,
): Promise<RunRow[]> {
  const { results } = await db.prepare(`SELECT * FROM local_dashboard_runs
    WHERE workspace_id = ? AND agent_id = ?
    ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .bind(workspaceId, agentId, limit, offset).all<RunRow>()
  return results
}

export async function latestActiveRun(db: D1DatabaseLike, workspaceId: string, conversationId: string): Promise<RunRow | null> {
  return await db.prepare(`SELECT * FROM local_dashboard_runs
    WHERE workspace_id = ? AND conversation_id = ? AND status IN ('queued','running','streaming','waiting_approval')
    ORDER BY CASE WHEN status IN ('running','streaming') THEN 0 ELSE 1 END ASC, message_id ASC
    LIMIT 1`).bind(workspaceId, conversationId).first<RunRow>()
}

export async function queuedHeadForConversation(
  db: D1DatabaseLike, workspaceId: string, conversationId: string,
): Promise<RunRow | null> {
  return await db.prepare(`SELECT * FROM local_dashboard_runs r
    WHERE r.workspace_id = ? AND r.conversation_id = ? AND r.status = 'queued'
      AND NOT EXISTS (SELECT 1 FROM local_dashboard_runs e
        WHERE e.conversation_id = r.conversation_id AND e.status IN ('running','streaming'))
    ORDER BY COALESCE(r.message_id, 0) ASC, r.created_at ASC LIMIT 1`)
    .bind(workspaceId, conversationId).first<RunRow>()
}

export async function nextQueuedRun(db: D1DatabaseLike): Promise<RunRow | null> {
  return await db.prepare(`SELECT * FROM local_dashboard_runs r
    WHERE r.status = 'queued'
      AND NOT EXISTS (SELECT 1 FROM local_dashboard_runs e
        WHERE e.conversation_id = r.conversation_id AND e.status IN ('running','streaming'))
    ORDER BY r.created_at ASC, COALESCE(r.message_id, 0) ASC LIMIT 1`).first<RunRow>()
}

export async function countExecutingRuns(db: D1DatabaseLike): Promise<number> {
  const row = await db.prepare("SELECT count(*) AS n FROM local_dashboard_runs WHERE status IN ('running','streaming')")
    .first<{ n: number }>()
  return Number(row?.n ?? 0)
}

export async function listRunEventRows(db: D1DatabaseLike, runId: string, afterSeq: number): Promise<RunEventRow[]> {
  const { results } = await db.prepare(`SELECT * FROM local_dashboard_run_events
    WHERE run_id = ? AND seq > ? ORDER BY seq ASC`).bind(runId, afterSeq).all<RunEventRow>()
  return results
}

export async function maxEventSeq(db: D1DatabaseLike, runId: string): Promise<number> {
  const row = await db.prepare('SELECT MAX(seq) AS seq FROM local_dashboard_run_events WHERE run_id = ?')
    .bind(runId).first<{ seq: number | null }>()
  return Number(row?.seq ?? 0) || 0
}

export async function findMessage(db: D1DatabaseLike, workspaceId: string, id: number): Promise<MessageRow | null> {
  return await db.prepare('SELECT * FROM local_dashboard_messages WHERE workspace_id = ? AND id = ?')
    .bind(workspaceId, id).first<MessageRow>()
}

export async function queueState(
  db: D1DatabaseLike, workspaceId: string, conversationId: string, messageId: number,
): Promise<{ position: number, ready: boolean }> {
  const queued = await db.prepare(`SELECT count(*) AS n FROM local_dashboard_runs
    WHERE workspace_id = ? AND conversation_id = ? AND status = 'queued' AND COALESCE(message_id, 0) <= ?`)
    .bind(workspaceId, conversationId, messageId).first<{ n: number }>()
  const executing = await db.prepare(`SELECT count(*) AS n FROM local_dashboard_runs
    WHERE workspace_id = ? AND conversation_id = ? AND status IN ('running','streaming')`)
    .bind(workspaceId, conversationId).first<{ n: number }>()
  const position = Math.max(1, Number(queued?.n ?? 0) + Number(executing?.n ?? 0))
  return { position, ready: position === 1 }
}

export async function queuedDepth(db: D1DatabaseLike, workspaceId: string, conversationId: string): Promise<number> {
  const row = await db.prepare(`SELECT count(*) AS n FROM local_dashboard_runs
    WHERE workspace_id = ? AND conversation_id = ? AND status = 'queued'`)
    .bind(workspaceId, conversationId).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

/** The page of messages before a turn bound, ascending in logical turn order. */
export async function messagePage(
  db: D1DatabaseLike, workspaceId: string, conversationId: string, beforeTurnId: number, limit: number,
): Promise<MessageRow[]> {
  const base = `SELECT m.*, COALESCE(r.message_id, m.id) AS turn_message_id
    FROM local_dashboard_messages m
    LEFT JOIN local_dashboard_runs r ON r.id = m.run_id
    WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.role <> 'system'`
  const rows = beforeTurnId > 0
    ? (await db.prepare(`${base} AND COALESCE(r.message_id, m.id) < ? ORDER BY COALESCE(r.message_id, m.id) DESC, m.id DESC LIMIT ?`)
      .bind(workspaceId, conversationId, beforeTurnId, limit).all<MessageRow>()).results
    : (await db.prepare(`${base} ORDER BY COALESCE(r.message_id, m.id) DESC, m.id DESC LIMIT ?`)
      .bind(workspaceId, conversationId, limit).all<MessageRow>()).results
  if (!rows.length) return []
  const oldest = Number(rows[rows.length - 1].turn_message_id)
  const same = (await db.prepare(`${base} AND COALESCE(r.message_id, m.id) = ?`)
    .bind(workspaceId, conversationId, oldest).all<MessageRow>()).results
  const byId = new Map<number, MessageRow>()
  for (const row of [...rows, ...same]) byId.set(Number(row.id), row)
  return [...byId.values()].sort((a, b) => {
    const turnDiff = Number(a.turn_message_id) - Number(b.turn_message_id)
    return turnDiff !== 0 ? turnDiff : Number(a.id) - Number(b.id)
  })
}

/** Completed history rows for one conversation before the given user turn, oldest first. */
export async function loadConversationHistory(
  db: D1DatabaseLike, workspaceId: string, agentId: string, conversationId: string,
  beforeTurnId: number, maxTurns: number,
): Promise<Array<{ role: string, content: string }>> {
  const { results } = await db.prepare(`SELECT m.id, m.role, m.content, COALESCE(r.message_id, m.id) AS turn_message_id
    FROM local_dashboard_messages m
    LEFT JOIN local_dashboard_runs r ON r.id = m.run_id
    WHERE m.workspace_id = ? AND m.agent_id = ? AND m.conversation_id = ?
      AND m.role IN ('user','assistant')
      AND COALESCE(r.message_id, m.id) IN (
        SELECT id FROM local_dashboard_messages
        WHERE workspace_id = ? AND agent_id = ? AND conversation_id = ?
          AND role = 'user' AND id < ? AND status NOT IN ('queued','running','streaming')
        ORDER BY id DESC LIMIT ?)
    ORDER BY COALESCE(r.message_id, m.id) ASC, m.id ASC`)
    .bind(workspaceId, agentId, conversationId, workspaceId, agentId, conversationId, beforeTurnId, maxTurns)
    .all<{ id: number, role: string, content: string }>()
  const history: Array<{ role: string, content: string }> = []
  for (const row of results) {
    if ((row.role === 'user' || row.role === 'assistant') && row.content.trim()) {
      history.push({ role: row.role, content: row.content })
    }
  }
  return history
}

export async function latestMessagesForRun(
  db: D1DatabaseLike, workspaceId: string, conversationId: string,
): Promise<MessageRow[]> {
  const { results } = await db.prepare(`SELECT m.*, COALESCE(r.message_id, m.id) AS turn_message_id
    FROM local_dashboard_messages m LEFT JOIN local_dashboard_runs r ON r.id = m.run_id
    WHERE m.workspace_id = ? AND m.conversation_id = ?
    ORDER BY COALESCE(r.message_id, m.id) ASC, m.id ASC`).bind(workspaceId, conversationId).all<MessageRow>()
  return results
}

// ---------------------------------------------------------------------------
// Writes (callers serialize through withWriteTransaction when atomicity matters)
// ---------------------------------------------------------------------------

export async function createConversation(
  db: D1DatabaseLike, input: { workspaceId: string, agentId: string, id: string, title: string, now: string },
): Promise<void> {
  await db.prepare(`INSERT INTO local_dashboard_conversations
    (workspace_id, agent_id, id, title, is_system, title_source, last_message_at, last_message_preview, message_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, '', NULL, '', 0, ?, ?)`)
    .bind(input.workspaceId, input.agentId, input.id, input.title, input.now, input.now).run()
}

export async function renameConversation(
  db: D1DatabaseLike, workspaceId: string, id: string, title: string, now: string,
): Promise<void> {
  await db.prepare(`UPDATE local_dashboard_conversations
    SET title = ?, title_source = 'user', pending_title_run_id = NULL, updated_at = ?
    WHERE workspace_id = ? AND id = ?`).bind(title, now, workspaceId, id).run()
}

export async function deleteConversation(
  db: D1DatabaseLike, workspaceId: string, agentId: string, id: string,
): Promise<void> {
  const { results } = await db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('chat_messages','local_delegations','local_findings','local_dashboard_run_events','local_dashboard_runs','local_dashboard_messages','local_dashboard_conversations')",
  ).all<{ name: string }>()
  const tables = new Set(results.map(row => row.name))
  const statements = []
  if (tables.has('local_dashboard_run_events')) {
    statements.push(db.prepare('DELETE FROM local_dashboard_run_events WHERE workspace_id = ? AND run_id IN (SELECT id FROM local_dashboard_runs WHERE workspace_id = ? AND conversation_id = ?)')
      .bind(workspaceId, workspaceId, id))
  }
  if (tables.has('local_dashboard_runs')) {
    statements.push(db.prepare('DELETE FROM local_dashboard_runs WHERE workspace_id = ? AND conversation_id = ?').bind(workspaceId, id))
  }
  if (tables.has('local_dashboard_messages')) {
    statements.push(db.prepare('DELETE FROM local_dashboard_messages WHERE workspace_id = ? AND conversation_id = ?').bind(workspaceId, id))
  }
  if (tables.has('chat_messages')) {
    statements.push(db.prepare('DELETE FROM chat_messages WHERE workspace_id = ? AND agent_id = ? AND conversation_id = ?').bind(workspaceId, agentId, id))
  }
  if (tables.has('local_delegations')) {
    statements.push(db.prepare('DELETE FROM local_delegations WHERE workspace = ? AND thread = ?').bind(workspaceId, id))
  }
  if (tables.has('local_findings')) {
    statements.push(db.prepare('DELETE FROM local_findings WHERE workspace_id = ? AND conversation_id = ?').bind(workspaceId, id))
  }
  if (tables.has('local_dashboard_conversations')) {
    statements.push(db.prepare('DELETE FROM local_dashboard_conversations WHERE workspace_id = ? AND id = ?').bind(workspaceId, id))
  }
  if (statements.length) await db.batch(statements)
}

export interface NewMessage {
  workspaceId: string
  agentId: string
  conversationId: string
  role: string
  source: string
  content: string
  status: string
  runId?: string | null
  seq?: number
  errorCode?: string | null
  errorMessage?: string | null
  toolTimeline?: unknown
  turnDetail?: unknown
  images?: unknown
  now: string
}

export async function insertMessage(db: D1DatabaseLike, input: NewMessage): Promise<number> {
  const result = await db.prepare(`INSERT INTO local_dashboard_messages
    (workspace_id, agent_id, conversation_id, run_id, role, source, content, content_format, status,
     error_code, error_message, tool_timeline, turn_detail, images, seq, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'markdown', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      input.workspaceId,
      input.agentId,
      input.conversationId,
      input.runId ?? null,
      input.role,
      input.source,
      input.content,
      input.status,
      input.errorCode ?? null,
      input.errorMessage ?? null,
      input.toolTimeline !== undefined ? JSON.stringify(input.toolTimeline) : null,
      input.turnDetail !== undefined ? JSON.stringify(input.turnDetail) : null,
      input.images !== undefined ? JSON.stringify(input.images) : null,
      Number(input.seq) || 0,
      input.now,
      input.now,
    ).run()
  return Number(result.meta.last_row_id)
}

export async function touchConversationAfterUser(
  db: D1DatabaseLike, workspaceId: string, conversationId: string, content: string, now: string,
  pendingRunId?: string,
): Promise<void> {
  const row = await db.prepare('SELECT title, pending_title_run_id, message_count FROM local_dashboard_conversations WHERE workspace_id = ? AND id = ?')
    .bind(workspaceId, conversationId).first<{ title: string, pending_title_run_id: string | null, message_count: number }>()
  if (!row) return
  const fallbackTitle = titleFromContent(content)
  const emptyTitle = !row.title.trim()
  const pending = emptyTitle && (Number(row.message_count) || 0) === 0 && pendingRunId
    ? pendingRunId
    : row.pending_title_run_id
  await db.prepare(`UPDATE local_dashboard_conversations
    SET last_message_at = ?, last_message_preview = ?, message_count = message_count + 1,
        title = CASE WHEN TRIM(title) = '' THEN ? ELSE title END,
        pending_title_run_id = ?, updated_at = ?
    WHERE workspace_id = ? AND id = ?`)
    .bind(now, previewOf(content), fallbackTitle, pending ?? null, now, workspaceId, conversationId).run()
}

/** True when the conversation row still exists (deleted conversations never reappear). */
export async function conversationExists(db: D1DatabaseLike, workspaceId: string, id: string): Promise<boolean> {
  const row = await db.prepare('SELECT id FROM local_dashboard_conversations WHERE workspace_id = ? AND id = ?').bind(workspaceId, id).first<{ id: string }>()
  return Boolean(row)
}

export async function touchConversationAfterAssistant(
  db: D1DatabaseLike, workspaceId: string, conversationId: string, content: string, now: string,
): Promise<void> {
  const preview = content.trim() ? previewOf(content) : ''
  await db.prepare(`UPDATE local_dashboard_conversations
    SET last_message_at = ?, last_message_preview = COALESCE(NULLIF(?, ''), last_message_preview),
        message_count = message_count + 1, updated_at = ?
    WHERE workspace_id = ? AND id = ?`)
    .bind(now, preview, now, workspaceId, conversationId).run()
}

export async function touchAgentMeta(
  db: D1DatabaseLike, workspaceId: string, agentId: string, patch: {
    createdAt?: string, updatedAt?: string, lastRunAt?: string, lastRunStatus?: string,
  },
): Promise<void> {
  const now = patch.updatedAt ?? new Date().toISOString()
  await db.prepare(`INSERT INTO local_agent_meta (workspace_id, agent_id, created_at, updated_at, last_run_at, last_run_status)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id, agent_id) DO UPDATE SET
      updated_at = excluded.updated_at,
      last_run_at = COALESCE(excluded.last_run_at, local_agent_meta.last_run_at),
      last_run_status = CASE WHEN excluded.last_run_status <> '' THEN excluded.last_run_status ELSE local_agent_meta.last_run_status END`)
    .bind(workspaceId, agentId, patch.createdAt ?? now, patch.updatedAt ?? now, patch.lastRunAt ?? null, patch.lastRunStatus ?? '').run()
}

export async function getAgentMeta(
  db: D1DatabaseLike, workspaceId: string, agentId: string,
): Promise<{ created_at: string, updated_at: string, last_run_at: string | null, last_run_status: string } | null> {
  return await db.prepare('SELECT created_at, updated_at, last_run_at, last_run_status FROM local_agent_meta WHERE workspace_id = ? AND agent_id = ?')
    .bind(workspaceId, agentId).first<{ created_at: string, updated_at: string, last_run_at: string | null, last_run_status: string }>()
}

export async function ensureAgentMeta(db: D1DatabaseLike, workspaceId: string, agentId: string, now: string): Promise<void> {
  await db.prepare(`INSERT OR IGNORE INTO local_agent_meta (workspace_id, agent_id, created_at, updated_at, last_run_at, last_run_status)
    VALUES (?, ?, ?, ?, NULL, '')`).bind(workspaceId, agentId, now, now).run()
}

/**
 * Stores one run event. Once a run has a terminal event (`message.final` or
 * `error`) no further event is accepted: a late executor write after a cancel
 * or another terminal cannot land after the one that closed the stream.
 */
export async function upsertRunEvent(
  db: D1DatabaseLike, workspaceId: string, runId: string, seq: number, type: string, content: string, createdAt: string,
): Promise<void> {
  const terminal = type === 'message.final' || type === 'error'
  if (terminal) {
    await db.prepare(`INSERT OR IGNORE INTO local_dashboard_run_events (run_id, workspace_id, seq, type, content, created_at)
      SELECT ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM local_dashboard_run_events WHERE run_id = ? AND type IN ('message.final','error'))`)
      .bind(runId, workspaceId, seq, type, content, createdAt, runId).run()
    return
  }
  await db.prepare(`INSERT OR IGNORE INTO local_dashboard_run_events (run_id, workspace_id, seq, type, content, created_at)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM local_dashboard_run_events WHERE run_id = ? AND type IN ('message.final','error'))`)
    .bind(runId, workspaceId, seq, type, content, createdAt, runId).run()
}

export async function updateMessageStatus(
  db: D1DatabaseLike, workspaceId: string, messageId: number, status: string, now: string,
): Promise<void> {
  await db.prepare('UPDATE local_dashboard_messages SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
    .bind(status, now, workspaceId, messageId).run()
}

/** Start a run: queued -> running (the executor's guarded claim). */
export async function claimRunRunning(db: D1DatabaseLike, workspaceId: string, runId: string, now: string): Promise<RunRow | null> {
  const existing = await findRun(db, workspaceId, runId)
  if (!existing || existing.status !== 'queued') return null
  const results = await db.batch([
    db.prepare(`UPDATE local_dashboard_runs
      SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
      WHERE workspace_id = ? AND id = ? AND status = 'queued'`).bind(now, now, workspaceId, runId),
    ...(existing.message_id != null
      ? [db.prepare(`UPDATE local_dashboard_messages SET status = 'running', updated_at = ?
        WHERE workspace_id = ? AND id = ? AND status = 'queued'`).bind(now, workspaceId, Number(existing.message_id))]
      : []),
  ])
  if (!Number(results[0]?.meta.changes)) return null
  return await findRun(db, workspaceId, runId)
}

export async function markRunWaitingApproval(
  db: D1DatabaseLike, workspaceId: string, runId: string, approval: {
    checkpointId: string, tool: string, args: unknown, created: string, expires: string,
  }, now: string,
): Promise<void> {
  await db.batch([
    db.prepare(`UPDATE local_dashboard_runs
      SET status = 'waiting_approval', approval_checkpoint = ?, approval_tool = ?, approval_tool_args = ?,
          approval_created = ?, approval_expires = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ? AND status IN ('running','streaming')`)
      .bind(approval.checkpointId, approval.tool, JSON.stringify(approval.args ?? {}), approval.created, approval.expires, now, workspaceId, runId),
  ])
}

export async function markRunTerminal(
  db: D1DatabaseLike, workspaceId: string, runId: string, patch: {
    status: string, output?: string, errorCode?: string, errorMessage?: string,
    completedAt: string, durationMs: number, updatedAt: string,
  },
): Promise<boolean> {
  const result = await db.prepare(`UPDATE local_dashboard_runs
    SET status = ?, output = ?, error_code = ?, error_message = ?, completed_at = ?, duration_ms = ?,
        updated_at = ?, approval_checkpoint = NULL, approval_tool = NULL, approval_tool_args = NULL,
        approval_created = NULL, approval_expires = NULL, approved_checkpoint = NULL
    WHERE workspace_id = ? AND id = ? AND status IN ('running','streaming')`)
    .bind(patch.status, patch.output ?? '', patch.errorCode ?? '', patch.errorMessage ?? '',
      patch.completedAt, patch.durationMs, patch.updatedAt, workspaceId, runId).run()
  return Number(result.meta.changes) > 0
}

export async function markRunCancelled(
  db: D1DatabaseLike, workspaceId: string, runId: string, partial: string, now: string,
): Promise<boolean> {
  const result = await db.prepare(`UPDATE local_dashboard_runs
    SET status = 'cancelled', completed_at = ?, output = ?, error_code = 'CANCELLED_BY_USER',
        error_message = 'The run was cancelled.', updated_at = ?,
        approval_checkpoint = NULL, approval_tool = NULL, approval_tool_args = NULL,
        approval_created = NULL, approval_expires = NULL, approved_checkpoint = NULL
    WHERE workspace_id = ? AND id = ? AND status IN ('queued','running','streaming','waiting_approval')`)
    .bind(now, partial, now, workspaceId, runId).run()
  return Number(result.meta.changes) > 0
}

export async function markRunStale(
  db: D1DatabaseLike, workspaceId: string, runId: string, now: string,
): Promise<boolean> {
  const result = await db.prepare(`UPDATE local_dashboard_runs
    SET status = 'failed', error_code = 'STALE_RUN', error_message = 'The run did not finish within its allowed time.',
        completed_at = ?, updated_at = ?, approval_checkpoint = NULL, approval_tool = NULL,
        approval_tool_args = NULL, approval_created = NULL, approval_expires = NULL, approved_checkpoint = NULL
    WHERE workspace_id = ? AND id = ? AND status IN ('running','streaming')`)
    .bind(now, now, workspaceId, runId).run()
  return Number(result.meta.changes) > 0
}

export async function failPendingApprovalRuns(
  db: D1DatabaseLike, workspaceId: string, runId: string, code: string, now: string,
): Promise<boolean> {
  const result = await db.prepare(`UPDATE local_dashboard_runs
    SET status = 'failed', error_code = ?, error_message = ?, completed_at = ?, updated_at = ?,
        approval_checkpoint = NULL, approval_tool = NULL, approval_tool_args = NULL,
        approval_created = NULL, approval_expires = NULL, approved_checkpoint = NULL
    WHERE workspace_id = ? AND id = ? AND status = 'waiting_approval'`)
    .bind(code, publicRunError(code).message, now, now, workspaceId, runId).run()
  return Number(result.meta.changes) > 0
}

export async function expirePendingApprovals(db: D1DatabaseLike, workspaceId: string, nowMs: number): Promise<string[]> {
  const now = new Date(nowMs).toISOString()
  const expired = (await db.prepare(`SELECT * FROM local_dashboard_runs
    WHERE workspace_id = ? AND status = 'waiting_approval' AND approval_expires IS NOT NULL AND CAST(approval_expires AS INTEGER) <= ?`)
    .bind(workspaceId, nowMs).all<RunRow>()).results
  for (const run of expired) {
    await failPendingApprovalRuns(db, workspaceId, run.id, 'APPROVAL_EXPIRED', now)
    if (run.message_id != null) await updateMessageStatus(db, workspaceId, Number(run.message_id), 'failed', now)
    await settleExpiredAssistant(db, run, now)
    const seq = await maxEventSeq(db, run.id)
    await upsertRunEvent(db, workspaceId, run.id, seq + 1, 'error', publicRunError('APPROVAL_EXPIRED').message, now)
  }
  return expired.map((run) => run.id)
}

/** Stores the failed reply row for an approval that expired before an answer. */
export async function settleExpiredAssistant(db: D1DatabaseLike, run: RunRow, now: string): Promise<void> {
  const existing = await db.prepare(`SELECT id FROM local_dashboard_messages WHERE workspace_id = ? AND run_id = ? AND role = 'assistant'`)
    .bind(run.workspace_id, run.id).first<{ id: number }>()
  if (existing) {
    await db.prepare(`UPDATE local_dashboard_messages SET status = 'failed', error_code = 'APPROVAL_EXPIRED', error_message = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?`)
      .bind(publicRunError('APPROVAL_EXPIRED').message, now, run.workspace_id, Number(existing.id)).run()
    return
  }
  await insertMessage(db, {
    workspaceId: run.workspace_id, agentId: run.agent_id, conversationId: run.conversation_id,
    runId: run.id, role: 'assistant', source: 'chat', content: '', status: 'failed',
    errorCode: 'APPROVAL_EXPIRED', errorMessage: publicRunError('APPROVAL_EXPIRED').message, now,
  })
}

export async function settleCancelledAssistant(
  db: D1DatabaseLike, run: RunRow, partial: string, seq: number, now: string,
  toolTimeline?: unknown, turnDetail?: unknown, images?: unknown,
): Promise<void> {
  if (run.message_id != null) {
    await db.prepare(`UPDATE local_dashboard_messages SET status = 'failed', updated_at = ?
      WHERE workspace_id = ? AND id = ? AND status IN ('queued','running','streaming')`)
      .bind(now, run.workspace_id, Number(run.message_id)).run()
  }
  const existing = await db.prepare(`SELECT id FROM local_dashboard_messages
    WHERE workspace_id = ? AND run_id = ? AND role = 'assistant'`)
    .bind(run.workspace_id, run.id).first<{ id: number }>()
  if (existing) {
    await db.prepare(`UPDATE local_dashboard_messages
      SET content = ?, status = 'failed', seq = ?, error_code = 'CANCELLED_BY_USER',
          error_message = 'The run was cancelled.', tool_timeline = ?, turn_detail = ?, images = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?`)
      .bind(partial, seq, toolTimeline !== undefined ? JSON.stringify(toolTimeline) : null,
        turnDetail !== undefined ? JSON.stringify(turnDetail) : null,
        images !== undefined ? JSON.stringify(images) : null, now, run.workspace_id, Number(existing.id)).run()
  } else {
    await insertMessage(db, {
      workspaceId: run.workspace_id, agentId: run.agent_id, conversationId: run.conversation_id,
      runId: run.id, role: 'assistant', source: 'chat', content: partial, status: 'failed',
      errorCode: 'CANCELLED_BY_USER', seq, now,
      ...(toolTimeline !== undefined ? { toolTimeline } : {}),
      ...(turnDetail !== undefined ? { turnDetail } : {}),
      ...(images !== undefined ? { images } : {}),
    })
  }
}

export async function setApprovalDecisionState(
  db: D1DatabaseLike, workspaceId: string, runId: string, approve: boolean, checkpointId: string,
): Promise<boolean> {
  const now = new Date().toISOString()
  if (approve) {
    const result = await db.prepare(`UPDATE local_dashboard_runs
      SET status = 'queued', error_code = '', error_message = '', completed_at = NULL,
          approved_checkpoint = approval_checkpoint, updated_at = ?,
          approval_checkpoint = NULL, approval_tool = NULL, approval_tool_args = NULL,
          approval_created = NULL, approval_expires = NULL
      WHERE workspace_id = ? AND id = ? AND status = 'waiting_approval'
        AND approval_checkpoint = ? AND approval_expires IS NOT NULL
        AND CAST(approval_expires AS INTEGER) > ?`)
      .bind(now, workspaceId, runId, checkpointId, Date.now()).run()
    return Number(result.meta.changes) > 0
  }
  const result = await db.prepare(`UPDATE local_dashboard_runs
    SET status = 'failed', error_code = 'APPROVAL_REJECTED', error_message = 'The requested action was rejected.',
        completed_at = ?, updated_at = ?,
        approval_checkpoint = NULL, approval_tool = NULL, approval_tool_args = NULL,
        approval_created = NULL, approval_expires = NULL, approved_checkpoint = NULL
    WHERE workspace_id = ? AND id = ? AND status = 'waiting_approval'
      AND approval_checkpoint = ? AND approval_expires IS NOT NULL
      AND CAST(approval_expires AS INTEGER) > ?`)
    .bind(now, now, workspaceId, runId, checkpointId, Date.now()).run()
  return Number(result.meta.changes) > 0
}

// ---------------------------------------------------------------------------
// Turn detail from stored events (subset of backend collectRunTurn)
// ---------------------------------------------------------------------------

interface RunEventView {
  seq: number
  type: string
  content: string
}

function parseObject(content: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(content)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

export function collectTurn(events: RunEventView[]): {
  toolTimeline: unknown[]
  turnDetail: Record<string, unknown>
  images: Array<{ file_id: string, media_type: string }>
} {
  const thinkings: Array<Record<string, unknown>> = []
  const steps: Array<Record<string, unknown>> = []
  const tools: Array<Record<string, unknown>> = []
  const timeline: Array<Record<string, unknown>> = []
  const images: Array<{ file_id: string, media_type: string }> = []
  const usage = { prompt_tokens: 0, completion_tokens: 0, duration_ms: 0 }
  let textLength = 0
  let currentStep = 0
  let openThinking = -1
  for (const event of events) {
    switch (event.type) {
      case 'message.start': textLength = 0; break
      case 'delta': textLength += event.content.length; break
      case 'thinking.start':
        thinkings.push({ id: `${event.seq}-think`, at: textLength, step: currentStep, seq: event.seq })
        openThinking = thinkings.length - 1
        break
      case 'thinking.stop': {
        const payload = parseObject(event.content)
        if (openThinking < 0) {
          if (!payload || typeof payload.content !== 'string' || !payload.content) break
          thinkings.push({ id: `${event.seq}-think`, content: payload.content, at: textLength, step: currentStep, seq: event.seq })
          openThinking = thinkings.length - 1
        }
        const block = thinkings[openThinking] as Record<string, unknown>
        if (payload && typeof payload.duration_ms === 'number') block.duration_ms = payload.duration_ms
        if (payload && typeof payload.content === 'string' && payload.content) block.content = payload.content
        openThinking = -1
        break
      }
      case 'step.start': {
        const payload = parseObject(event.content)
        const step = Number(payload?.step) > 0 ? Number(payload?.step) : currentStep + 1
        currentStep = step
        let entry = steps.find((row) => row.step === step)
        if (!entry) { entry = { step, max_steps: 0, tool_calls: 0, done: false }; steps.push(entry) }
        entry.done = false
        if (Number(payload?.max_steps) > 0) entry.max_steps = Number(payload?.max_steps)
        break
      }
      case 'step.end': {
        const payload = parseObject(event.content)
        const step = Number(payload?.step) > 0 ? Number(payload?.step) : currentStep
        if (step > 0) {
          let entry = steps.find((row) => row.step === step)
          if (!entry) { entry = { step, max_steps: 0, tool_calls: 0, done: true }; steps.push(entry) }
          entry.done = true
          if (payload && typeof payload.tool_calls === 'number') entry.tool_calls = payload.tool_calls
          if (currentStep === step) currentStep = 0
        }
        break
      }
      case 'tool.call': {
        const payload = parseObject(event.content)
        if (!payload) break
        const id = String(payload.id ?? '')
        const name = String(payload.name ?? '')
        const step = Number(payload.step) > 0 ? Number(payload.step) : currentStep
        const label = typeof payload.label === 'string' ? payload.label : undefined
        timeline.push({ ...(id ? { id } : {}), name, status: 'called', ...(label ? { label } : {}), at: textLength })
        const args = typeof payload.arguments === 'string'
          ? payload.arguments
          : payload.arguments !== undefined ? JSON.stringify(payload.arguments) : ''
        tools.push({ ...(id ? { id } : {}), name, status: 'called', ...(label ? { label } : {}), ...(args ? { arguments: args } : {}), at: textLength, ...(step ? { step } : {}), seq: event.seq })
        break
      }
      case 'tool.result': {
        const payload = parseObject(event.content)
        if (!payload) break
        const id = String(payload.id ?? '')
        const name = String(payload.name ?? '')
        const duration = Number(payload.duration_ms) || 0
        const label = typeof payload.label === 'string' ? payload.label : ''
        const errorText = typeof payload.error === 'string' ? payload.error : ''
        for (let i = timeline.length - 1; i >= 0; i -= 1) {
          const row = timeline[i]
          if (row.status !== 'called') continue
          if (id ? String(row.id ?? '') !== id : name && String(row.name ?? '') !== name) continue
          row.status = 'result'
          if (duration > 0) row.duration_ms = duration
          if (label) row.label = label
          break
        }
        for (let i = tools.length - 1; i >= 0; i -= 1) {
          const row = tools[i]
          if (row.status !== 'called') continue
          if (id ? String(row.id ?? '') !== id : name && String(row.name ?? '') !== name) continue
          row.status = 'result'
          if (duration > 0) row.duration_ms = duration
          if (label) row.label = label
          if (errorText) row.error = errorText.slice(0, 240)
          break
        }
        break
      }
      case 'usage': {
        const payload = parseObject(event.content)
        if (!payload) break
        usage.prompt_tokens += Number(payload.prompt_tokens) || 0
        usage.completion_tokens += Number(payload.completion_tokens) || 0
        usage.duration_ms += Number(payload.duration_ms) || 0
        break
      }
      case 'image': {
        const payload = parseObject(event.content)
        const fileId = typeof payload?.file_id === 'string' ? payload.file_id : ''
        if (fileId) images.push({ file_id: fileId, media_type: typeof payload?.media_type === 'string' ? payload.media_type : 'image/png' })
        break
      }
      default: break
    }
  }
  const used = usage.prompt_tokens > 0 || usage.completion_tokens > 0 || usage.duration_ms > 0
  return {
    toolTimeline: timeline,
    turnDetail: { v: 1, thinkings, steps, tools, ...(used ? { usage } : {}) },
    images,
  }
}

/** Streamed text of one run's events: the last message.final wins, else last call's deltas. */
export function streamedText(events: RunEventView[]): string {
  let finalContent = ''
  let deltas = ''
  for (const event of events) {
    if (event.type === 'message.start') deltas = ''
    else if (event.type === 'delta') deltas += event.content
    else if (event.type === 'message.final') finalContent = event.content
  }
  return finalContent.trim() ? finalContent : deltas
}

export function lastEventSeq(events: RunEventView[]): number {
  let last = 0
  for (const event of events) if (event.seq > last) last = event.seq
  return last
}


// ---------------------------------------------------------------------------
// Local findings: the latest report_findings call per conversation
// ---------------------------------------------------------------------------

/** The last valid, non-errored report_findings call of one collected turn. */
export function lastReportFindings(turnDetail: Record<string, unknown> | null | undefined): ReportFindings | null {
  const tools = Array.isArray(turnDetail?.tools) ? turnDetail.tools as unknown[] : []
  let last: ReportFindings | null = null
  for (const row of tools) {
    if (!row || typeof row !== 'object') continue
    const entry = row as Record<string, unknown>
    if (entry.name !== REPORT_FINDINGS_TOOL) continue
    if (entry.status !== 'result' || entry.error) continue
    let args: unknown
    try {
      args = typeof entry.arguments === 'string' ? JSON.parse(entry.arguments) : entry.arguments
    } catch {
      continue
    }
    try {
      last = parseFindings(args)
    } catch {
      continue
    }
  }
  return last
}

/**
 * Applies one conversation's report: every reported finding is upserted (this
 * run and conversation now own its key), and every row this conversation owned
 * that the new report does not list is deleted. Atomic and idempotent.
 */
export async function applyFindings(
  db: D1DatabaseLike,
  input: {
    workspaceId: string, agentId: string, conversationId: string, runId: string,
    report: ReportFindings, at: string,
  },
): Promise<void> {
  const statements = [
    db.prepare(FINDINGS_DDL),
    db.prepare('DELETE FROM local_findings WHERE workspace_id = ? AND agent_id = ? AND conversation_id = ?')
      .bind(input.workspaceId, input.agentId, input.conversationId),
  ]
  for (const finding of input.report.findings) {
    statements.push(db.prepare(`INSERT INTO local_findings
      (workspace_id, agent_id, finding_key, subject, context, state, conversation_id, run_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, agent_id, finding_key) DO UPDATE SET
        subject = excluded.subject, context = excluded.context, state = excluded.state,
        conversation_id = excluded.conversation_id, run_id = excluded.run_id, updated_at = excluded.updated_at`)
      .bind(
        input.workspaceId, input.agentId, findingKey(finding.subject, finding.context ?? ''),
        finding.subject, finding.context ?? '', finding.state,
        input.conversationId, input.runId, input.at,
      ))
  }
  await db.batch(statements)
}

export async function openFindingsCount(db: D1DatabaseLike, workspaceId: string, agentId: string): Promise<number> {
  const row = await db.prepare(`SELECT count(*) AS n FROM local_findings
    WHERE workspace_id = ? AND agent_id = ? AND state = 'open'`)
    .bind(workspaceId, agentId).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

export async function openFindingsCounts(db: D1DatabaseLike, workspaceId: string): Promise<Map<string, number>> {
  const { results } = await db.prepare(`SELECT agent_id, count(*) AS n FROM local_findings
    WHERE workspace_id = ? AND state = 'open' GROUP BY agent_id`)
    .bind(workspaceId).all<{ agent_id: string, n: number }>()
  return new Map(results.map((row) => [row.agent_id, Number(row.n ?? 0)]))
}
