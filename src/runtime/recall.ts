/**
 * Cross-thread recall, read straight from this workspace's D1.
 *
 * Claim history is scoped to one conversation, so a run reaches another thread of
 * the same agent only by asking for it. The bodies are already here, in
 * `chat_messages` — asking the Firmngin runtime would be one signed request per
 * thread and a second copy of what this database holds, so this tool never leaves
 * the Worker: no backend call, no MCP, no extra scope.
 *
 * A row's `value` is JSON (`{content, role, created_at, run_id?, tool_timeline?}`,
 * see the backend's chatBody) split into `part` chunks of at most 500k characters.
 * A message is therefore only parseable after its parts are joined, which is why
 * the word search reads `part = 0` rows alone: a chunk of a longer value is not
 * valid JSON, so longer messages are simply not searchable by word. Every
 * realistic chat turn is a single part.
 *
 * `shortcut:` a thread read joins at most RECALL_MAX_PARTS rows and returns its
 * newest page; a thread longer than that loses its oldest turns. Upgrade to an
 * indexed created_at column if threads ever reach that size.
 */

/** The storage scope of one run: the body table and the thread it belongs to. */
export interface AgentChatStore {
  db: D1Database
  workspaceId: string
  agentId: string
  conversationId: string
}

export interface RecallHit {
  conversation_id: string
  role: string
  content: string
  created_at: string
}

export interface RecallQuery extends AgentChatStore {
  /** Read one known thread instead of searching. */
  threadId?: string
  /** Words matched against stored bodies (AND, at most RECALL_MAX_TERMS). */
  words?: string
  limit?: number
}

/** Default and maximum number of messages one call answers with. */
export const RECALL_DEFAULT_LIMIT = 5
export const RECALL_MAX_LIMIT = 20
/** A recalled message is a pointer, not a transcript. */
export const RECALL_CHARS = 300
/** Rows one thread read may join. */
export const RECALL_MAX_PARTS = 4000
/** Keywords one search may use. */
export const RECALL_MAX_TERMS = 5
/** JSON chunks share this ceiling (src/runtime/chat-storage.ts). */
const MAX_PART_CHARS = 500_000

type Row = {
  conversation_id: string
  message_key: string
  part: number
  value: string
}

export function recallLimit(limit?: number): number {
  const parsed = Math.trunc(Number(limit) || 0)
  if (parsed <= 0) return RECALL_DEFAULT_LIMIT
  return Math.min(parsed, RECALL_MAX_LIMIT)
}

/** One line, capped: the model needs the substance, not the formatting. */
export function recallExcerpt(content: string): string {
  const text = content.replace(/\s+/g, ' ').trim()
  return text.length > RECALL_CHARS ? `${text.slice(0, RECALL_CHARS)}…` : text
}

/**
 * Join parts, drop anything that is not a stored user/assistant turn, and answer
 * oldest-first: a tool result reads like a conversation, newest last.
 */
function recallHits(rows: Row[], limit: number): RecallHit[] {
  const grouped = new Map<string, Row[]>()
  for (const row of rows) {
    const id = `${row.conversation_id}\u0000${row.message_key}`
    const parts = grouped.get(id)
    if (parts) parts.push(row)
    else grouped.set(id, [row])
  }

  const hits: RecallHit[] = []
  for (const parts of grouped.values()) {
    parts.sort((left, right) => left.part - right.part)
    let body: { content?: unknown, role?: unknown, created_at?: unknown }
    try {
      body = JSON.parse(parts.map((part) => part.value).join(''))
    } catch {
      continue
    }
    const role = typeof body.role === 'string' ? body.role : ''
    // A tool row is machine output; recall answers with what a human or the agent said.
    if (role !== 'user' && role !== 'assistant') continue
    const content = typeof body.content === 'string' ? body.content : ''
    if (!content.trim()) continue
    hits.push({
      conversation_id: parts[0].conversation_id,
      role,
      content: recallExcerpt(content),
      created_at: typeof body.created_at === 'string' ? body.created_at : '',
    })
  }

  hits.sort((left, right) => left.created_at.localeCompare(right.created_at))
  return hits.slice(Math.max(0, hits.length - limit))
}

async function recallOneThread(store: AgentChatStore, threadId: string, limit: number): Promise<RecallHit[]> {
  const { results } = await store.db.prepare(`
    SELECT conversation_id, message_key, part, value FROM chat_messages
      WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3
      ORDER BY message_key, part LIMIT ?4
  `).bind(store.workspaceId, store.agentId, threadId, RECALL_MAX_PARTS).all<Row>()
  return recallHits(results || [], limit)
}

/**
 * Match words against stored bodies of the agent's *other* threads, newest first.
 * Without words the same read answers "what did my other threads say recently".
 */
async function recallByWords(store: AgentChatStore, words: string, limit: number): Promise<RecallHit[]> {
  const terms = words.toLowerCase().split(/\s+/).filter(Boolean).slice(0, RECALL_MAX_TERMS)
  const params: unknown[] = [store.workspaceId, store.agentId, store.conversationId]
  let filters = ''
  for (const term of terms) {
    params.push(`%${term}%`)
    filters += ` AND json_extract(value, '$.content') LIKE ?${params.length}`
  }
  params.push(limit)

  const { results } = await store.db.prepare(`
    SELECT conversation_id, message_key, part, value FROM chat_messages
      WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id <> ?3 AND part = 0
        AND json_extract(value, '$.role') IN ('user', 'assistant')${filters}
      ORDER BY json_extract(value, '$.created_at') DESC LIMIT ?${params.length}
  `).bind(...params).all<Row>()
  return recallHits(results || [], limit)
}

/**
 * The recall_thread tool's read. A `threadId` reads exactly that thread; words
 * search the agent's other threads; neither answers with the newest messages of
 * those other threads.
 */
export async function recallThreads(query: RecallQuery): Promise<RecallHit[]> {
  const limit = recallLimit(query.limit)
  const threadId = String(query.threadId || '').trim()
  if (threadId) return recallOneThread(query, threadId, limit)
  return recallByWords(query, String(query.words || ''), limit)
}

/** Whether a value would arrive as one part; multi-part values cannot be searched. */
export function recallSearchable(value: string): boolean {
  return value.length <= MAX_PART_CHARS
}
