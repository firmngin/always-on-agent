/**
 * Long-term agent memory: a small namespaced key/value store in `CHAT_DB`.
 *
 * The model writes facts on purpose (`memory` tool, `./pi/agent-tools.ts`) and
 * reads them back in a later thread, where the prompt carries only the current
 * conversation. One table, scoped by workspace + agent, with an optional
 * namespace so an agent can keep separate buckets (default `agent`). Nothing is
 * embedded or indexed: this is the durable foundation a semantic search can be
 * built over later, not the index itself.
 *
 * Bounds are part of the contract, not an afterthought: a value is at most
 * `MEMORY_MAX_VALUE_BYTES` (8 KiB, checked in UTF-8 bytes), keys and namespaces
 * are short, a search matches every word (max 5) with `LIKE` and returns at most
 * `MEMORY_SEARCH_MAX_LIMIT` newest notes, each as a short excerpt. `get` is the
 * only way to read a whole note.
 *
 * The table is created lazily by every operation (`CREATE TABLE IF NOT EXISTS`),
 * so a deployment that never calls the tool never creates it, and an existing
 * `CHAT_DB` (D1 on the Worker, `node:sqlite` on the self-hosted runner) needs no
 * migration step.
 */

/** The scope one agent's memory lives in: the workspace chat DB and its owner. */
export interface MemoryStore {
  db: D1Database
  workspaceId: string
  agentId: string
}

export const MEMORY_DEFAULT_NAMESPACE = 'agent'
/** Maximum UTF-8 bytes of one stored value. */
export const MEMORY_MAX_VALUE_BYTES = 8 * 1024
export const MEMORY_MAX_KEY_CHARS = 128
export const MEMORY_MAX_NAMESPACE_CHARS = 64
export const MEMORY_SEARCH_DEFAULT_LIMIT = 5
export const MEMORY_SEARCH_MAX_LIMIT = 20
/** Words one search may match (AND, like recall). */
export const MEMORY_MAX_SEARCH_TERMS = 5
/** A search hit is a pointer, not a note: read it with `get`. */
export const MEMORY_SEARCH_EXCERPT_CHARS = 300

export interface MemoryEntry {
  namespace: string
  key: string
  value: string
  updated_at: string
}

export interface SaveMemoryInput {
  namespace?: unknown
  key: unknown
  content: unknown
}

export interface MemoryKeyInput {
  namespace?: unknown
  key: unknown
}

export interface SearchMemoryInput {
  namespace?: unknown
  query: unknown
  limit?: unknown
}

type MemoryRow = {
  namespace: string
  key: string
  value: string
  updated_at: string
}

const MEMORY_TABLE_DDL = `CREATE TABLE IF NOT EXISTS agent_memory (
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id, namespace, key)
)`

/**
 * One fixed search statement: slot N is NULL for an unused word, otherwise the
 * escaped LIKE pattern. Keeping the SQL static means no word ever becomes part
 * of a statement.
 */
const MEMORY_SEARCH_SQL = `SELECT namespace, key, value, updated_at FROM agent_memory
  WHERE workspace_id = ?1 AND agent_id = ?2 AND namespace = ?3
    AND (?4 IS NULL OR value LIKE ?4 ESCAPE '\\')
    AND (?5 IS NULL OR value LIKE ?5 ESCAPE '\\')
    AND (?6 IS NULL OR value LIKE ?6 ESCAPE '\\')
    AND (?7 IS NULL OR value LIKE ?7 ESCAPE '\\')
    AND (?8 IS NULL OR value LIKE ?8 ESCAPE '\\')
  ORDER BY updated_at DESC, key ASC LIMIT ?9`

/** The namespace a call addresses: trimmed, or `agent` when omitted/blank. */
export function memoryNamespace(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return MEMORY_DEFAULT_NAMESPACE
  if ([...text].length > MEMORY_MAX_NAMESPACE_CHARS) {
    throw new Error(
      `The memory namespace is ${[...text].length} characters; at most ${MEMORY_MAX_NAMESPACE_CHARS} fit. Use a shorter name.`,
    )
  }
  return text
}

function memoryKey(raw: unknown): string {
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!key) throw new Error('The "key" argument is required: give this note a short name.')
  if ([...key].length > MEMORY_MAX_KEY_CHARS) {
    throw new Error(
      `The memory key is ${[...key].length} characters; at most ${MEMORY_MAX_KEY_CHARS} fit. Use a shorter key.`,
    )
  }
  return key
}

function memoryContent(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('The "content" argument is required for action "save": it is the note to store.')
  }
  const bytes = new TextEncoder().encode(raw).length
  if (bytes > MEMORY_MAX_VALUE_BYTES) {
    throw new Error(
      `The memory note is ${bytes} bytes; at most ${MEMORY_MAX_VALUE_BYTES} bytes fit in one note. ` +
        'Save a shorter note, or split it across keys.',
    )
  }
  return raw
}

/** Clamped search limit: never the whole table. */
export function memorySearchLimit(limit?: unknown): number {
  const parsed = Math.trunc(Number(limit) || 0)
  if (parsed <= 0) return MEMORY_SEARCH_DEFAULT_LIMIT
  return Math.min(parsed, MEMORY_SEARCH_MAX_LIMIT)
}

/** One line, capped: a search hit is a pointer, `get` reads the whole note. */
export function memoryExcerpt(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > MEMORY_SEARCH_EXCERPT_CHARS ? `${text.slice(0, MEMORY_SEARCH_EXCERPT_CHARS)}…` : text
}

/** A word is a literal, not a pattern: `%` and `_` in it must match themselves. */
function likeEscape(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`)
}

async function ensureMemoryTable(store: MemoryStore): Promise<void> {
  await store.db.prepare(MEMORY_TABLE_DDL).run()
}

/** Store (or replace) one note. `nowMs` is a test seam for `updated_at`. */
export async function saveMemory(store: MemoryStore, input: SaveMemoryInput, nowMs: number = Date.now()): Promise<MemoryEntry> {
  const namespace = memoryNamespace(input.namespace)
  const key = memoryKey(input.key)
  const value = memoryContent(input.content)
  const updatedAt = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString()
  await ensureMemoryTable(store)
  await store.db.prepare(
    `INSERT INTO agent_memory (workspace_id, agent_id, namespace, key, value, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(workspace_id, agent_id, namespace, key)
     DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(store.workspaceId, store.agentId, namespace, key, value, updatedAt).run()
  return { namespace, key, value, updated_at: updatedAt }
}

/** One note, or null when this agent has none under that namespace/key. */
export async function getMemory(store: MemoryStore, input: MemoryKeyInput): Promise<MemoryEntry | null> {
  const namespace = memoryNamespace(input.namespace)
  const key = memoryKey(input.key)
  await ensureMemoryTable(store)
  const { results } = await store.db.prepare(
    `SELECT namespace, key, value, updated_at FROM agent_memory
     WHERE workspace_id = ?1 AND agent_id = ?2 AND namespace = ?3 AND key = ?4 LIMIT 1`,
  ).bind(store.workspaceId, store.agentId, namespace, key).all<MemoryRow>()
  const row = results?.[0]
  return row ? { namespace: row.namespace, key: row.key, value: row.value, updated_at: row.updated_at } : null
}

/**
 * Notes whose value contains every word of `query`, newest first, up to the
 * clamped limit. Values are excerpts; each hit names the key for `get`.
 */
export async function searchMemory(store: MemoryStore, input: SearchMemoryInput): Promise<MemoryEntry[]> {
  const namespace = memoryNamespace(input.namespace)
  const terms = (typeof input.query === 'string' ? input.query : '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MEMORY_MAX_SEARCH_TERMS)
  if (!terms.length) throw new Error('The "query" argument is required for action "search": give at least one word to look for.')
  const limit = memorySearchLimit(input.limit)
  // Pad to MEMORY_MAX_SEARCH_TERMS slots: null means "no word in this slot".
  const patterns = Array.from({ length: MEMORY_MAX_SEARCH_TERMS }, (_, index) => {
    const term = terms[index]
    return term === undefined ? null : `%${likeEscape(term)}%`
  })
  await ensureMemoryTable(store)
  const { results } = await store.db.prepare(MEMORY_SEARCH_SQL).bind(
    store.workspaceId,
    store.agentId,
    namespace,
    ...patterns,
    limit,
  ).all<MemoryRow>()
  return (results || []).map((row) => ({
    namespace: row.namespace,
    key: row.key,
    value: memoryExcerpt(row.value),
    updated_at: row.updated_at,
  }))
}

/** Remove one note; true when a row existed. */
export async function deleteMemory(store: MemoryStore, input: MemoryKeyInput): Promise<boolean> {
  const namespace = memoryNamespace(input.namespace)
  const key = memoryKey(input.key)
  await ensureMemoryTable(store)
  const result = await store.db.prepare(
    `DELETE FROM agent_memory WHERE workspace_id = ?1 AND agent_id = ?2 AND namespace = ?3 AND key = ?4`,
  ).bind(store.workspaceId, store.agentId, namespace, key).run()
  return Number((result as { meta?: { changes?: number } })?.meta?.changes || 0) > 0
}
