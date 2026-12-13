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
 * Three consequences decide every read below:
 *
 *  - a message's chronology is its own `created_at`, never `message_key`: a key is
 *    a random uuid, so ordering by it returns an arbitrary slice of a long thread
 *    (and `LIMIT` over that order silently drops the newest turns). The newest
 *    page is therefore chosen by the stored timestamp, and only then are its
 *    parts joined;
 *  - a chunk of a longer value is not valid JSON, so every `json_extract` here is
 *    guarded: one such row would otherwise fail the whole read instead of being
 *    skipped, and a single long message would make recall unusable;
 *  - the work is bounded on purpose: a thread read parses the newest
 *    RECALL_MAX_MESSAGES messages and at most RECALL_MAX_PARTS rows, a search
 *    only looks at values smaller than RECALL_SEARCH_MAX_BYTES across the newest
 *    RECALL_SEARCH_ROWS matches. Recall is a pointer into recent work, not a
 *    transcript.
 *
 * `shortcut:` a thread read joins only the newest page, so a thread past
 * RECALL_MAX_MESSAGES messages loses its oldest turns; and a message split into
 * chunks is searchable only when its head is under RECALL_SEARCH_MAX_BYTES.
 * Upgrade to an indexed `created_at` column (a migration on both sides) if either
 * bound ever costs a real answer.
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
/** Messages one thread read parses: the newest page, never the whole thread. */
export const RECALL_MAX_MESSAGES = 200
/** Matching rows one search considers, newest first. */
export const RECALL_SEARCH_ROWS = 2000
/** A value larger than a chat turn is not a message this tool can quote. */
export const RECALL_SEARCH_MAX_BYTES = 64_000
/** Keywords one search may use. */
export const RECALL_MAX_TERMS = 5
/** JSON chunks share this ceiling (src/runtime/chat-storage.ts). */
const MAX_PART_CHARS = 500_000

/**
 * The chronological key of a stored message. `created_at` lives inside the JSON
 * body, and a message split across `part`s only starts with JSON at `part = 0`,
 * so the value is guarded: `json_extract` on a chunk that is not JSON raises and
 * fails the whole query. A head that cannot be read sorts as the newest row (`~`
 * sorts after every ISO timestamp, and NULL would sort as the oldest), so a long
 * message is kept by the newest page instead of being silently dropped from it.
 */
const MESSAGE_CREATED_AT = `COALESCE(CASE WHEN json_valid(value) THEN json_extract(value, '$.created_at') END, '~')`
const MESSAGE_ROLE = `CASE WHEN json_valid(value) THEN json_extract(value, '$.role') END`
const MESSAGE_CONTENT = `CASE WHEN json_valid(value) THEN json_extract(value, '$.content') END`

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
function recallHits(rows: Row[], limit: number, excludeConversation = ''): RecallHit[] {
  const grouped = new Map<string, Row[]>()
  for (const row of rows) {
    // The current thread is already in the prompt; SQL excludes it, this keeps a
    // scope mistake from handing it back as "other context".
    if (excludeConversation && row.conversation_id === excludeConversation) continue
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
    } catch (error) {
      // Skipped, not fatal. One line names the row (never its body) so a thread
      // that recalls less than expected is explainable.
      console.warn({
        event: 'run.stage', stage: 'recall_row_unparsable',
        conversation_id: parts[0].conversation_id, message_key: parts[0].message_key,
        parts: parts.length,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
      })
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
  // The page is chosen by the message's own timestamp, so the rows that survive
  // the bound are the newest turns — not a random slice of the thread. Only that
  // page's parts are joined, which is what bounds the read.
  const { results } = await store.db.prepare(`
    WITH page AS (
      SELECT message_key, ${MESSAGE_CREATED_AT} AS created_at FROM chat_messages
        WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3 AND part = 0
        ORDER BY created_at DESC, message_key DESC LIMIT ?4
    )
    SELECT m.conversation_id, m.message_key, m.part, m.value FROM chat_messages m
      JOIN page ON page.message_key = m.message_key
      WHERE m.workspace_id = ?1 AND m.agent_id = ?2 AND m.conversation_id = ?3
      ORDER BY page.created_at, page.message_key, m.part LIMIT ?5
  `).bind(store.workspaceId, store.agentId, threadId, RECALL_MAX_MESSAGES, RECALL_MAX_PARTS).all<Row>()
  return recallHits(results || [], limit)
}

/** A word is a literal, not a pattern: `%` and `_` in it must match themselves. */
function likeEscape(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/**
 * Match words against stored bodies of the agent's *other* threads, newest first.
 * Without words the same read answers "what did my other threads say recently".
 * The bounds (value size, matching rows) keep one call from reading the whole
 * database: recall is a pointer to recent work, not a full-text index.
 */
async function recallByWords(store: AgentChatStore, words: string, limit: number): Promise<RecallHit[]> {
  const terms = words.toLowerCase().split(/\s+/).filter(Boolean).slice(0, RECALL_MAX_TERMS)
  const params: unknown[] = [store.workspaceId, store.agentId, store.conversationId]
  let filters = ''
  for (const term of terms) {
    params.push(`%${likeEscape(term)}%`)
    filters += ` AND ${MESSAGE_CONTENT} LIKE ?${params.length} ESCAPE '\\'`
  }
  params.push(RECALL_SEARCH_MAX_BYTES)
  const bytesParam = params.length
  params.push(RECALL_SEARCH_ROWS)

  const { results } = await store.db.prepare(`
    SELECT conversation_id, message_key, part, value FROM (
      SELECT conversation_id, message_key, part, value, ${MESSAGE_CREATED_AT} AS created_at
        FROM chat_messages
        WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id <> ?3 AND part = 0
          AND bytes <= ?${bytesParam} AND ${MESSAGE_ROLE} IN ('user', 'assistant')${filters}
        ORDER BY created_at DESC LIMIT ?${params.length}
    ) ORDER BY created_at, message_key
  `).bind(...params).all<Row>()
  return recallHits(results || [], limit, store.conversationId)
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
