/**
 * Minimal D1 double for the attachment tool's one query: names of stored user
 * messages' attachments from `chat_messages`. Any other SQL answers "no such
 * table", the way an unbound/old deployment does, so a call degrades instead of
 * throwing.
 */
export interface StoredChatRow {
  workspace_id: string
  agent_id: string
  conversation_id: string
  message_key: string
  part: number
  value: string
}

export function fakeChatMessagesDb(rows: StoredChatRow[] = []) {
  const db = {
    prepare(sql: string) {
      const statement = {
        _args: [] as unknown[],
        bind(...args: unknown[]) {
          statement._args = args
          return statement
        },
        async all<T = Record<string, unknown>>() {
          if (!/FROM chat_messages/i.test(sql)) return { results: [] as T[] }
          const [workspaceId, agentId, conversationId] = statement._args as string[]
          const scoped = rows.filter((row) =>
            row.workspace_id === workspaceId && row.agent_id === agentId && row.conversation_id === conversationId)
          const keys = [...new Set(scoped
            .filter((row) => row.value.includes('"attachments"'))
            .map((row) => row.message_key))]
          const results = scoped
            .filter((row) => keys.includes(row.message_key))
            .sort((left, right) => left.message_key.localeCompare(right.message_key) || left.part - right.part)
            .map((row) => ({ message_key: row.message_key, part: row.part, value: row.value }))
          return { results: results as T[] }
        },
        async run() {
          return { success: true, meta: { changes: 0 } }
        },
        async first() {
          return null
        },
      }
      return statement
    },
    async batch() {
      return []
    },
  }
  return db as never
}

/** One stored user message whose body carries an attachment list. */
export function storedUserMessage(input: {
  workspaceId: string
  agentId: string
  conversationId: string
  key: string
  content: string
  attachments: Array<{ id: string, name?: string, media_type?: string, size?: number }>
  at?: string
}): StoredChatRow {
  return {
    workspace_id: input.workspaceId,
    agent_id: input.agentId,
    conversation_id: input.conversationId,
    message_key: input.key,
    part: 0,
    value: JSON.stringify({
      role: 'user',
      content: input.content,
      created_at: input.at ?? '2026-12-13T01:00:00.000Z',
      attachments: input.attachments,
    }),
  }
}
