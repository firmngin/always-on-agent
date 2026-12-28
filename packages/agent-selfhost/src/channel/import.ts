import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { D1DatabaseLike } from '../sqlite.ts'
import { ensureChannelSchema } from './store.ts'
import { loadChannelConfig } from './config.ts'
import { convertSnapshot } from './convert.ts'

type Snapshot = {
  format: string
  agent: { id: string; workspace_id: string }
  threads: { id: string; agent_id: string; workspace_id: string }[] | null
  messages: { id: string; conversation_id: string; storage_key: string; content: string; role: string; created_at: string }[] | null
}

export async function importWorkspace(db: D1DatabaseLike, dataDir: string, integrated: boolean) {
  const config = loadChannelConfig(dataDir)
  if (!config) throw new Error('Workspace import requires a local agent configuration')
  const raw = readFileSync(join(dataDir, 'workspace-export.json'), 'utf8')
  const hash = createHash('sha256').update(raw).digest('hex')
  const snapshot = JSON.parse(raw) as Snapshot
  const { id: agent, workspace_id: workspace } = config
  if (snapshot.format !== 'firmngin-selfhost-1' || snapshot.agent.id !== agent ||
    snapshot.agent.workspace_id !== workspace || !Object.hasOwn(snapshot, 'threads') ||
    !Object.hasOwn(snapshot, 'messages')) throw new Error('Workspace export does not match local agent')
  await ensureChannelSchema(db)
  await db.prepare(`CREATE TABLE IF NOT EXISTS workspace_imports (
    workspace_id TEXT, agent_id TEXT, digest TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(workspace_id, agent_id))`).run()
  const previous = await db.prepare('SELECT digest FROM workspace_imports WHERE workspace_id=? AND agent_id=?')
    .bind(workspace, agent).first<{ digest: string }>()
  if (previous?.digest === hash) return convertSnapshot(db, config, dataDir, raw, integrated)
  if (previous) throw new Error('A different snapshot was already imported for this agent')
  const threads = new Set<string>()
  const statements = []
  for (const thread of snapshot.threads ?? []) {
    if (thread.agent_id !== agent || thread.workspace_id !== workspace || !thread.id) throw new Error('Invalid thread ownership')
    threads.add(thread.id)
    const channel = JSON.stringify([workspace, agent, thread.id])
    const existing = await db.prepare(`SELECT conversation_id FROM channel_conversations WHERE app='local-http' AND channel_id=?`)
      .bind(channel).first<{ conversation_id: string }>()
    if (existing?.conversation_id === thread.id) continue
    statements.push(db.prepare(`INSERT INTO channel_conversations
      (app, channel_id, conversation_id, agent_id, workspace_id, created_at)
      VALUES ('local-http', ?, ?, ?, ?, ?)`).bind(channel, thread.id, agent, workspace, new Date().toISOString()))
  }
  for (const message of snapshot.messages ?? []) {
    if (!threads.has(message.conversation_id) || !/^\d+$/.test(message.id)) throw new Error('Invalid message reference')
    if (message.storage_key) {
      const parts = await db.prepare(`SELECT part, value FROM chat_messages
        WHERE workspace_id=? AND agent_id=? AND conversation_id=? AND message_key=? ORDER BY part`)
        .bind(workspace, agent, message.conversation_id, message.storage_key).all<{ part: number; value: string }>()
      if (!parts.results.length || parts.results.some((part, index) => part.part !== index)) {
        throw new Error('Incomplete local chat storage. Restore the original data volume before importing')
      }
      JSON.parse(parts.results.map(part => part.value).join(''))
      continue
    }
    const value = JSON.stringify({ content: message.content, role: message.role, created_at: new Date(message.created_at).toISOString() })
    statements.push(db.prepare(`INSERT INTO chat_messages
      (workspace_id, agent_id, conversation_id, message_key, part, value, bytes)
      VALUES (?, ?, ?, ?, 0, ?, ?)`).bind(workspace, agent, message.conversation_id, 'legacy:' + message.id, value, Buffer.byteLength(value)))
  }
  statements.push(db.prepare('INSERT INTO workspace_imports VALUES (?, ?, ?, ?)').bind(workspace, agent, hash, raw))
  await db.batch(statements)
  await convertSnapshot(db, config, dataDir, raw, integrated)
}
