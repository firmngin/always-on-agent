/**
 * D1 doubles for the context-continuity contract.
 *
 * `fakeSummaryDb` models exactly the statements src/runtime/compaction.ts issues
 * — the lazy CREATE, the scoped SELECT, the guarded upsert (deletion +
 * observed-entry compare), the refresh UPDATE and the scoped DELETE — and throws
 * on anything else, so a renamed column or a new unscoped query fails a test
 * instead of passing silently. It also counts statements, which is how the tests
 * prove a scheduled turn reads nothing and a fresh summary costs no extra write.
 *
 * The upsert and the refresh are evaluated, not assumed: a write whose observed
 * entry is no longer the stored one is suppressed, a gone conversation is never
 * written, and a refresh never moves the clock back or revives an aged-out row.
 *
 * `fakeRecallDb` answers any SELECT with canned rows and records the SQL and
 * bind arguments, because for a read-only module the query *is* the contract.
 */

export interface FakeSummaryRow {
  workspace_id: string
  agent_id: string
  conversation_id: string
  summary: string
  anchor: string
  updated_at: number
}

type Scope = { workspace_id: string, agent_id: string, conversation_id: string }

type BoundStatement = {
  sql: string
  args: unknown[]
  all: () => Promise<{ results: unknown[] }>
  run: () => Promise<{ success: boolean, meta: { changes: number } }>
}

function rowKey(row: Scope): string {
  return `${row.workspace_id}\u0000${row.agent_id}\u0000${row.conversation_id}`
}

export function fakeSummaryDb(initial: FakeSummaryRow[] = []) {
  const rows = new Map<string, FakeSummaryRow>()
  const statements: Array<{ sql: string, args: unknown[] }> = []
  // Conversations whose messages are gone: both guarded writes must refuse them.
  const gone = new Set<string>()
  let tableMissing = false
  for (const row of initial) rows.set(rowKey(row), { ...row })

  function execute(sql: string, args: unknown[]): { rows: unknown[], changes: number } {
    // Every executed statement is recorded, whichever path ran it, so a test can
    // prove a read happened (or did not) as easily as a write.
    statements.push({ sql, args })
    if (tableMissing) throw new Error('D1_ERROR: no such table: chat_compaction')
    if (/^\s*CREATE TABLE IF NOT EXISTS chat_compaction\b/i.test(sql)) return { rows: [], changes: 0 }
    if (/^\s*SELECT summary, anchor, updated_at FROM chat_compaction\b/i.test(sql)) {
      const [workspaceId, agentId, conversationId] = args as string[]
      const row = rows.get(rowKey({ workspace_id: workspaceId, agent_id: agentId, conversation_id: conversationId }))
      return {
        rows: row ? [{ summary: row.summary, anchor: row.anchor, updated_at: row.updated_at }] : [],
        changes: 0,
      }
    }
    if (/^\s*INSERT INTO chat_compaction\b/i.test(sql)) {
      const [workspaceId, agentId, conversationId, summary, anchor, updatedAt] = args as string[]
      // The entry this pass observed, bound after the second scope: null = "there was none".
      const observedAnchor = (args[9] ?? null) as string | null
      const observedSummary = (args[10] ?? null) as string | null
      const scope = { workspace_id: workspaceId, agent_id: agentId, conversation_id: conversationId }
      // `WHERE EXISTS (SELECT 1 FROM chat_messages ...)`: no write for a deleted chat.
      if (gone.has(rowKey(scope))) return { rows: [], changes: 0 }
      const existing = rows.get(rowKey(scope))
      // `WHERE NOT EXISTS (... anchor IS NOT ?10 OR summary IS NOT ?11)`: a row the
      // pass never read blocks the insert, and a null observation means "no row".
      if (existing && (existing.anchor !== observedAnchor || existing.summary !== observedSummary)) {
        return { rows: [], changes: 0 }
      }
      // `ON CONFLICT ... DO UPDATE ... WHERE anchor IS ?10 AND summary IS ?11`.
      if (existing) {
        existing.summary = summary
        existing.anchor = anchor
        existing.updated_at = Math.max(existing.updated_at, Number(updatedAt))
        return { rows: [], changes: 1 }
      }
      rows.set(rowKey(scope), {
        ...scope,
        summary,
        anchor,
        updated_at: Number(updatedAt),
      })
      return { rows: [], changes: 1 }
    }
    if (/^\s*UPDATE chat_compaction\b/i.test(sql)) {
      const [workspaceId, agentId, conversationId, updatedAt, cutoff] = args as any[]
      const scope = { workspace_id: workspaceId, agent_id: agentId, conversation_id: conversationId }
      const existing = rows.get(rowKey(scope))
      // The refresh carries the same deletion guard, can never move the clock back
      // and never revives a row past the retention window.
      if (!existing || gone.has(rowKey(scope))) return { rows: [], changes: 0 }
      if (existing.updated_at >= Number(updatedAt) || existing.updated_at <= Number(cutoff)) return { rows: [], changes: 0 }
      existing.updated_at = Number(updatedAt)
      return { rows: [], changes: 1 }
    }
    if (/^\s*DELETE FROM chat_compaction\b/i.test(sql)) {
      const [workspaceId, agentId, conversationId] = args as string[]
      const removed = rows.delete(rowKey({ workspace_id: workspaceId, agent_id: agentId, conversation_id: conversationId }))
      return { rows: [], changes: removed ? 1 : 0 }
    }
    throw new Error(`fake D1: unhandled SQL: ${sql}`)
  }

  function statement(sql: string, args: unknown[]): BoundStatement {
    return {
      sql,
      args,
      all: async () => ({ results: execute(sql, args).rows }),
      run: async () => {
        const { changes } = execute(sql, args)
        return { success: true, meta: { changes } }
      },
    }
  }

  const db = {
    prepare(sql: string) {
      const base = statement(sql, [])
      return { ...base, bind: (...args: unknown[]) => statement(sql, args) }
    },
    async batch(list: BoundStatement[]) {
      return Promise.all(list.map(async (entry) => {
        const result = execute(entry.sql, entry.args)
        return { results: result.rows, success: true, meta: { changes: result.changes } }
      }))
    },
  }

  return {
    db: db as unknown as D1Database,
    statements,
    rows,
    /** Read one stored row for the scope (undefined = nothing stored). */
    get(scope: { workspaceId: string, agentId: string, conversationId: string }): FakeSummaryRow | undefined {
      return rows.get(rowKey({ workspace_id: scope.workspaceId, agent_id: scope.agentId, conversation_id: scope.conversationId }))
    },
    /** Simulate a deployment whose table was never created. */
    breakTable() {
      tableMissing = true
    },
    /**
     * Simulate the owner deleting a thread. `keepSummary` leaves the summary row
     * behind the way a delete that raced a summary call does, which is the state
     * the guards have to refuse.
     */
    dropConversation(scope: { workspaceId: string, agentId: string, conversationId: string }, options: { keepSummary?: boolean } = {}) {
      const key = rowKey({ workspace_id: scope.workspaceId, agent_id: scope.agentId, conversation_id: scope.conversationId })
      gone.add(key)
      if (!options.keepSummary) rows.delete(key)
    },
    /** Simulate the thread being written again (a message in the same id). */
    restoreConversation(scope: { workspaceId: string, agentId: string, conversationId: string }) {
      gone.delete(rowKey({ workspace_id: scope.workspaceId, agent_id: scope.agentId, conversation_id: scope.conversationId }))
    },
    /** Statements by kind, so a test can prove nothing was read or written. */
    count(kind: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CREATE'): number {
      return statements.filter((entry) => new RegExp(`^\\s*${kind}\\b`, 'i').test(entry.sql)).length
    },
  }
}

export interface FakeRecallRow {
  conversation_id: string
  message_key: string
  part: number
  value: string
}

/**
 * Records every recall query and answers it the way the SQL would: a search
 * (`ESCAPE`, one `LIKE` per word) reads `part = 0` rows only, keeps the ones whose
 * stored JSON says `user`/`assistant`, and matches every word against its
 * `$.content` — so a value that is not JSON (`json_valid` false) never matches. A
 * thread read answers with every part, because the query joins the parts of the
 * page it selected.
 */
export function fakeRecallDb(rows: FakeRecallRow[]) {
  const queries: Array<{ sql: string, args: unknown[] }> = []
  const db = {
    prepare(sql: string) {
      return {
        bind: (...args: unknown[]) => ({
          all: async () => {
            queries.push({ sql, args })
            return { results: searched(sql) ? rows.filter((row) => matches(row, args)) : rows }
          },
        }),
      }
    },
  }
  return {
    db: db as unknown as D1Database,
    queries,
    sql: () => queries.map((entry) => entry.sql).join('\n'),
    args: () => queries.flatMap((entry) => entry.args),
  }
}

function searched(sql: string): boolean {
  return sql.includes('ESCAPE')
}

/** One row the search's own filters would keep. */
function matches(row: FakeRecallRow, args: unknown[]): boolean {
  if (row.part !== 0) return false
  let body: { role?: unknown, content?: unknown }
  try {
    body = JSON.parse(row.value)
  } catch {
    return false
  }
  if (body?.role !== 'user' && body?.role !== 'assistant') return false
  const content = String(body?.content || '').toLowerCase()
  const terms = args.filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('%'))
  return terms.every((term) => content.includes(term.slice(1, -1).replace(/\\(.)/g, '$1').toLowerCase()))
}
