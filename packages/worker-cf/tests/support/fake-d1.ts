/**
 * Minimal D1 double for the chat-compaction table.
 *
 * Only the statements src/runtime/compaction.ts issues are answered: the lazy
 * CREATE, the scoped SELECT, the guarded upsert, the guarded refresh UPDATE and
 * the scoped DELETE. Every other SQL throws, so a renamed column or an unscoped
 * query fails the test instead of silently passing. Rows are keyed by the full
 * (workspace, agent, conversation) tuple exactly like the D1 primary key, which
 * is what makes the isolation assertions real.
 *
 * The upsert is evaluated, not assumed: it writes only while the conversation
 * still has messages in `chat_messages` AND the stored row is still the entry the
 * pass observed (a row a pass never read blocks the write). The double keeps the
 * first as a per-conversation flag (present by default) so a test can delete a
 * thread mid-run — the same state the real delete leaves behind. Without the
 * observed-entry compare the double would accept two blind writes where D1 keeps
 * the first, which is exactly the race the write guards against.
 *
 * The refresh carries the same deletion guard plus both clock guards: it never
 * moves `updated_at` backwards and never revives a row that already aged out, so
 * a test can tell a real refresh from a resurrection.
 */

export interface SummaryRow {
  workspace_id: string
  agent_id: string
  conversation_id: string
  summary: string
  anchor: string
  updated_at: number
}

type BoundStatement = {
  sql: string
  args: unknown[]
  all: () => Promise<{ results: unknown[] }>
  run: () => Promise<{ success: boolean, meta: { changes: number } }>
}

function rowKey(row: { workspace_id: string, agent_id: string, conversation_id: string }): string {
  return `${row.workspace_id}\u0000${row.agent_id}\u0000${row.conversation_id}`
}

export function fakeCompactionDb(initial: SummaryRow[] = []) {
  const rows = new Map<string, SummaryRow>()
  const statements: Array<{ sql: string, args: unknown[] }> = []
  // Conversations whose messages are gone: the upsert's EXISTS check fails.
  const goneConversations = new Set<string>()
  let tableMissing = false
  for (const row of initial) rows.set(rowKey(row), { ...row })

  function execute(sql: string, args: unknown[]): { rows: unknown[], changes: number } {
    // Every statement is recorded, whichever path ran it, so a test can prove a
    // read happened (or did not) as easily as a write.
    statements.push({ sql, args })
    if (tableMissing) throw new Error('D1_ERROR: no such table: chat_compaction')
    if (/^\s*CREATE TABLE IF NOT EXISTS chat_compaction\b/i.test(sql)) return { rows: [], changes: 0 }
    if (/^\s*SELECT summary, anchor, updated_at FROM chat_compaction\b/i.test(sql)) {
      const [workspaceId, agentId, conversationId] = args as string[]
      const row = rows.get(`${workspaceId}\u0000${agentId}\u0000${conversationId}`)
      return {
        rows: row ? [{ summary: row.summary, anchor: row.anchor, updated_at: row.updated_at }] : [],
        changes: 0,
      }
    }
    if (/^\s*INSERT INTO chat_compaction\b/i.test(sql)) {
      const [workspaceId, agentId, conversationId, summary, anchor, updatedAt] = args as string[]
      const key = `${workspaceId}\u0000${agentId}\u0000${conversationId}`
      // The guarded insert binds its scope twice: values first, guards last.
      const guarded = /WHERE EXISTS/i.test(sql)
      // `WHERE EXISTS (SELECT 1 FROM chat_messages ...)`: a deleted chat stays deleted.
      if (guarded && goneConversations.has(key)) return { rows: [], changes: 0 }
      // `NOT EXISTS (... anchor IS NOT ?10 OR summary IS NOT ?11)`: the entry this
      // pass observed, and null = "there was no row". A row it never read blocks
      // the insert; the matching row is then replaced by the same statement.
      const observedAnchor = guarded ? ((args[9] ?? null) as string | null) : null
      const observedSummary = guarded ? ((args[10] ?? null) as string | null) : null
      const existing = rows.get(key)
      if (existing && (existing.anchor !== observedAnchor || existing.summary !== observedSummary)) {
        return { rows: [], changes: 0 }
      }
      rows.set(key, {
        workspace_id: workspaceId,
        agent_id: agentId,
        conversation_id: conversationId,
        summary,
        anchor,
        // `max(excluded.updated_at, chat_compaction.updated_at)`: never rewind the clock.
        updated_at: existing ? Math.max(existing.updated_at, Number(updatedAt)) : Number(updatedAt),
      })
      return { rows: [], changes: 1 }
    }
    if (/^\s*UPDATE chat_compaction\b/i.test(sql)) {
      const [workspaceId, agentId, conversationId, updatedAt, cutoff] = args as any[]
      const key = `${workspaceId}\u0000${agentId}\u0000${conversationId}`
      const row = rows.get(key)
      // Same deletion guard as the write, and `updated_at > ?5`: a row that already
      // aged out is retired, never pulled back inside the retention window.
      if (!row || goneConversations.has(key)) return { rows: [], changes: 0 }
      if (row.updated_at >= Number(updatedAt) || row.updated_at <= Number(cutoff)) return { rows: [], changes: 0 }
      row.updated_at = Number(updatedAt)
      return { rows: [], changes: 1 }
    }
    if (/^\s*DELETE FROM chat_compaction\b/i.test(sql)) {
      const [workspaceId, agentId, conversationId] = args as string[]
      const key = `${workspaceId}\u0000${agentId}\u0000${conversationId}`
      const existed = rows.delete(key)
      return { rows: [], changes: existed ? 1 : 0 }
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
      // D1 batch is atomic; the double applies every statement once (execute records it).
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
    /** Read one stored row for the given scope (undefined = nothing stored). */
    get(workspaceId: string, agentId: string, conversationId: string): SummaryRow | undefined {
      return rows.get(`${workspaceId}\u0000${agentId}\u0000${conversationId}`)
    },
    /** Simulate a deployment whose table was never created. */
    breakTable() {
      tableMissing = true
    },
    /** Simulate the owner deleting a thread: its messages and its summary are gone. */
    dropConversation(scope: { workspaceId: string, agentId: string, conversationId: string }) {
      goneConversations.add(`${scope.workspaceId}\u0000${scope.agentId}\u0000${scope.conversationId}`)
      rows.delete(`${scope.workspaceId}\u0000${scope.agentId}\u0000${scope.conversationId}`)
    },
    /** Simulate the thread being written again (a new message in the same id). */
    restoreConversation(scope: { workspaceId: string, agentId: string, conversationId: string }) {
      goneConversations.delete(`${scope.workspaceId}\u0000${scope.agentId}\u0000${scope.conversationId}`)
    },
    /** Statements by kind, so a test can prove nothing was read or refreshed. */
    count(kind: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CREATE'): number {
      return statements.filter((entry) => new RegExp(`^\\s*${kind}\\b`, 'i').test(entry.sql)).length
    },
  }
}
