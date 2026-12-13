/**
 * Minimal D1 double for the chat-compaction table.
 *
 * Only the statements src/runtime/compaction.ts issues are answered: the lazy
 * CREATE, the scoped SELECT, the guarded upsert and the scoped DELETE. Every
 * other SQL throws, so a renamed column or an unscoped query fails the test
 * instead of silently passing. Rows are keyed by the full
 * (workspace, agent, conversation) tuple exactly like the D1 primary key, which
 * is what makes the isolation assertions real.
 *
 * The upsert is conditional: it only writes while the conversation still has
 * messages in `chat_messages`. The double keeps that as a per-conversation flag
 * (present by default) so a test can delete a thread mid-run — the same state
 * the real delete leaves behind.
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
      // The guarded insert binds its scope twice: values first, guarded EXISTS last.
      const guarded = /WHERE EXISTS/i.test(sql)
      if (guarded && goneConversations.has(`${workspaceId}\u0000${agentId}\u0000${conversationId}`)) {
        return { rows: [], changes: 0 }
      }
      const row: SummaryRow = {
        workspace_id: workspaceId,
        agent_id: agentId,
        conversation_id: conversationId,
        summary,
        anchor,
        updated_at: Number(updatedAt),
      }
      rows.set(rowKey(row), row)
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
      // D1 batch is atomic; the double records and applies every statement once.
      return Promise.all(list.map(async (entry) => {
        statements.push({ sql: entry.sql, args: entry.args })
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
  }
}
