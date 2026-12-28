/**
 * Local SQLite storage for direct chat-app conversations.
 *
 * History lives in the same `chat_messages` table (and JSON body shape) the
 * backend-written chat storage uses, so the `recall_thread` tool and the chat
 * UI read channel turns the same way. Two small tables beside it hold the
 * channel binding (`channel_conversations`) and inbound message dedupe
 * (`channel_seen`), all in the process's own `CHAT_DB`.
 */

import type { D1DatabaseLike, D1StatementLike } from '../sqlite.ts'

const encoder = new TextEncoder()

/** A stored value is split on the same boundary chat-storage.ts uses. */
const MAX_PART_CHARS = 500_000
/** Parts one history read may join, matching recall.ts's own bound. */
const MAX_HISTORY_PARTS = 4000
/** Dedupe rows older than a week are pruned best-effort. */
const SEEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** The exact chat_messages DDL packages/worker-cf/src/runtime/chat-storage.ts creates. */
const CHAT_MESSAGES_DDL = `CREATE TABLE IF NOT EXISTS chat_messages (
      workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      message_key TEXT NOT NULL, part INTEGER NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, agent_id, conversation_id, message_key, part)
    ) WITHOUT ROWID`

const CHANNEL_CONVERSATIONS_DDL = `CREATE TABLE IF NOT EXISTS channel_conversations (
      app TEXT NOT NULL, channel_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      agent_id TEXT NOT NULL, workspace_id TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (app, channel_id)
    )`

const CHANNEL_SEEN_DDL = `CREATE TABLE IF NOT EXISTS channel_seen (
      app TEXT NOT NULL, message_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (app, message_id)
    )`

export interface ChannelMessageScope {
  workspaceId: string
  agentId: string
  conversationId: string
}

export interface ChannelHistoryMessage {
  role: string
  content: string
}

export interface ChannelHistoryQuery extends ChannelMessageScope {
  /** How many newest messages to return. */
  limit: number
}

export interface ChannelStoredMessage {
  role: string
  content: string
  run_id?: string
}

/** Creates the local channel tables (chat_messages plus the two channel tables). Idempotent. */
export async function ensureChannelSchema(db: D1DatabaseLike): Promise<void> {
  await db.batch([
    db.prepare(CHAT_MESSAGES_DDL),
    db.prepare(CHANNEL_CONVERSATIONS_DDL),
    db.prepare(CHANNEL_SEEN_DDL),
    db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS local_http_conversation
      ON channel_conversations (workspace_id, agent_id, conversation_id) WHERE app = 'local-http'`),
  ])
}

/**
 * The conversation id bound to one chat channel, creating a fresh uuid on first
 * contact. `INSERT OR IGNORE` makes two concurrent first messages converge on
 * the same conversation.
 */
export async function resolveConversation(
  db: D1DatabaseLike,
  input: { app: string; channelId: string; agentId: string; workspaceId: string },
): Promise<string> {
  const select = db.prepare('SELECT conversation_id FROM channel_conversations WHERE app = ?1 AND channel_id = ?2')
  const existing = await select.bind(input.app, input.channelId).first<{ conversation_id: string }>()
  if (existing?.conversation_id) return existing.conversation_id

  const fresh = crypto.randomUUID()
  await db.prepare(
    `INSERT OR IGNORE INTO channel_conversations (app, channel_id, conversation_id, agent_id, workspace_id, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
  ).bind(input.app, input.channelId, fresh, input.agentId, input.workspaceId, new Date().toISOString()).run()
  const stored = await select.bind(input.app, input.channelId).first<{ conversation_id: string }>()
  return stored?.conversation_id || fresh
}

/** Bind a standalone thread to history already stored on this runtime. */
export async function importConversation(
  db: D1DatabaseLike,
  scope: ChannelMessageScope,
  app: string,
  channelId: string,
): Promise<'imported' | 'conflict' | 'missing'> {
  await ensureChannelSchema(db)
  await db.prepare(`INSERT OR IGNORE INTO channel_conversations
    (app, channel_id, conversation_id, agent_id, workspace_id, created_at)
    SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
      SELECT 1 FROM chat_messages WHERE workspace_id = ? AND agent_id = ? AND conversation_id = ?
    )`).bind(
    app, channelId, scope.conversationId, scope.agentId, scope.workspaceId,
    new Date().toISOString(), scope.workspaceId, scope.agentId, scope.conversationId,
  ).run()
  const row = await db.prepare(`SELECT conversation_id FROM channel_conversations
    WHERE app = ? AND channel_id = ? AND workspace_id = ? AND agent_id = ?`)
    .bind(app, channelId, scope.workspaceId, scope.agentId).first<{ conversation_id: string }>()
  if (!row) {
    const bound = await db.prepare(`SELECT 1 FROM channel_conversations
      WHERE app = ? AND workspace_id = ? AND agent_id = ? AND conversation_id = ?`)
      .bind(app, scope.workspaceId, scope.agentId, scope.conversationId).first()
    return bound ? 'conflict' : 'missing'
  }
  return row.conversation_id === scope.conversationId ? 'imported' : 'conflict'
}

/**
 * Claims one inbound message id for its app. True when this call is the first
 * to see it, false when it is a duplicate (no second turn may run). Rows older
 * than a week are pruned best-effort on first sight of each new message.
 */
export async function markSeen(db: D1DatabaseLike, app: string, messageId: string): Promise<boolean> {
  const now = Date.now()
  const result = await db.prepare(
    'INSERT OR IGNORE INTO channel_seen (app, message_id, created_at) VALUES (?1, ?2, ?3)',
  ).bind(app, messageId, now).run()
  const inserted = Number(result?.meta?.changes || 0) > 0
  if (inserted) {
    await db.prepare('DELETE FROM channel_seen WHERE created_at < ?1')
      .bind(now - SEEN_RETENTION_MS).run().catch(() => {
        // Best effort: a failed prune must never cost a message its reply.
      })
  }
  return inserted
}

/** The chronological key of a stored message (same rules as runtime/recall.ts). */
const MESSAGE_CREATED_AT = `COALESCE(CASE WHEN json_valid(value) THEN json_extract(value, '$.created_at') END, '~')`

type HistoryRow = { message_key: string; part: number; value: string }

/**
 * The newest `limit` messages of one channel conversation, oldest-first, with
 * only user/assistant turns joined from their parts. Reads the exact JSON body
 * shape `chat-storage.ts` writes, so rows from either writer interleave by
 * their own `created_at`.
 */
export async function loadHistory(db: D1DatabaseLike, query: ChannelHistoryQuery): Promise<ChannelHistoryMessage[]> {
  const limit = Math.max(1, Math.floor(Number(query.limit) || 1))
  const { results } = await db.prepare(`
    WITH page AS (
      SELECT message_key, ${MESSAGE_CREATED_AT} AS created_at FROM chat_messages
        WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3 AND part = 0
        ORDER BY created_at DESC, message_key DESC LIMIT ?4
    )
    SELECT m.message_key, m.part, m.value FROM chat_messages m
      JOIN page ON page.message_key = m.message_key
      WHERE m.workspace_id = ?1 AND m.agent_id = ?2 AND m.conversation_id = ?3
      ORDER BY page.created_at, page.message_key, m.part LIMIT ?5
  `).bind(
    query.workspaceId,
    query.agentId,
    query.conversationId,
    limit,
    MAX_HISTORY_PARTS,
  ).all<HistoryRow>()

  // Rows arrive oldest-first; group each message's parts in order.
  const grouped = new Map<string, HistoryRow[]>()
  for (const row of (results || [])) {
    const parts = grouped.get(row.message_key)
    if (parts) parts.push(row)
    else grouped.set(row.message_key, [row])
  }

  const history: ChannelHistoryMessage[] = []
  for (const parts of grouped.values()) {
    parts.sort((left, right) => left.part - right.part)
    let body: { content?: unknown; role?: unknown }
    try {
      body = JSON.parse(parts.map((part) => part.value).join(''))
    } catch {
      continue
    }
    const role = typeof body.role === 'string' ? body.role : ''
    if (role !== 'user' && role !== 'assistant') continue
    const content = typeof body.content === 'string' ? body.content : ''
    if (!content.trim()) continue
    history.push({ role, content })
  }
  return history
}

export interface ChannelThreadSummary {
  thread: string
  conversation_id: string
  created_at: string
  updated_at: string
  message_count: number
}

/** Lists all conversations bound to an app for one agent, newest activity first. */
export async function listConversations(
  db: D1DatabaseLike,
  scope: { workspaceId: string; agentId: string },
  app: string,
): Promise<ChannelThreadSummary[]> {
  await ensureChannelSchema(db)
  const { results } = await db.prepare(`
    SELECT c.channel_id, c.conversation_id, c.created_at,
      COUNT(m.message_key) AS message_count,
      COALESCE(MAX(CASE WHEN json_valid(m.value) THEN json_extract(m.value, '$.created_at') END), c.created_at) AS updated_at
    FROM channel_conversations c
    LEFT JOIN chat_messages m
      ON m.workspace_id = c.workspace_id AND m.agent_id = c.agent_id
      AND m.conversation_id = c.conversation_id AND m.part = 0
    WHERE c.app = ?1 AND c.workspace_id = ?2 AND c.agent_id = ?3
    GROUP BY c.channel_id, c.conversation_id, c.created_at
    ORDER BY updated_at DESC, c.created_at DESC
    LIMIT 100
  `).bind(app, scope.workspaceId, scope.agentId).all<{
    channel_id: string
    conversation_id: string
    created_at: string
    message_count: number
    updated_at: string
  }>()
  const threads: ChannelThreadSummary[] = []
  for (const row of (results || [])) {
    let thread = row.conversation_id
    try {
      const parsed = JSON.parse(row.channel_id)
      if (Array.isArray(parsed) && typeof parsed[2] === 'string') thread = parsed[2]
    } catch {
      continue
    }
    threads.push({
      thread,
      conversation_id: row.conversation_id,
      created_at: row.created_at,
      updated_at: row.updated_at || row.created_at,
      message_count: Number(row.message_count) || 0,
    })
  }
  return threads
}

/**
 * The wall clock of the next stored message, strictly increasing inside one
 * process: two appends in the same millisecond (a fast user/assistant pair)
 * still order the way they were written.
 */
let lastCreatedAtMs = 0
function nextCreatedAt(): string {
  const now = Date.now()
  lastCreatedAtMs = now > lastCreatedAtMs ? now : lastCreatedAtMs + 1
  return new Date(lastCreatedAtMs).toISOString()
}

/**
 * Appends one message to a channel conversation as `msg:<uuid>`, using the
 * chat-storage JSON body shape (`{content, role, created_at}`) and splitting a
 * long value into parts on the same boundary chat-storage.ts uses.
 */
export async function appendMessage(
  db: D1DatabaseLike,
  scope: ChannelMessageScope,
  message: ChannelStoredMessage,
): Promise<void> {
  const key = `msg:${crypto.randomUUID()}`
  const body = {
    content: message.content,
    role: message.role,
    created_at: nextCreatedAt(),
    ...(message.run_id ? { run_id: message.run_id } : {}),
  }
  const value = JSON.stringify(body)
  const statements: D1StatementLike[] = []
  let start = 0
  let part = 0
  do {
    let end = Math.min(start + MAX_PART_CHARS, value.length)
    if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--
    const chunk = value.slice(start, end)
    statements.push(db.prepare(`INSERT INTO chat_messages
      (workspace_id, agent_id, conversation_id, message_key, part, value, bytes)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
      .bind(
        scope.workspaceId,
        scope.agentId,
        scope.conversationId,
        key,
        part++,
        chunk,
        encoder.encode(chunk).length,
      ))
    start = end
  } while (start < value.length)
  await db.batch(statements)
}
