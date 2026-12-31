/**
 * The cloud workspace this runtime is paired with, kept apart from the local
 * storage scope (`channel-agents.json`'s `workspace_id`).
 *
 * The bundled UI always sends the owner's real Firmngin workspace UUID as
 * `X-Workspace-ID`, while local rows keep the fixed local scope so existing
 * local bots and threads stay addressable. The cloud id is learned only from
 * the authenticated outbound connector's `ready` frame — never from a browser
 * request — and is persisted owner-only under DATA_DIR so it survives an
 * offline restart.
 *
 * The file carries the SHA-256 of WORKER_TOKEN: a runtime paired with a new
 * workspace token ignores an old file instead of answering with someone else's
 * workspace. A later `ready` frame with a different valid id replaces it and
 * tells listeners (the dashboard auth drops its verified-token cache).
 */

import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WORKSPACE_FILE = 'local-workspace.json'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface WorkspaceIdentity {
  /** The cloud workspace UUID, or undefined until a ready frame named one. */
  get(): string | undefined
  /**
   * Learns a candidate id. Returns `changed` when a different valid id replaced
   * the stored one (so callers can drop cached verification); false when invalid.
   */
  learn(value: unknown): Promise<boolean>
  onWorkspaceChanged(listener: () => void): void
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function isWorkspaceUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim())
}

export function createWorkspaceIdentity(options: { dataDir: string; workerToken: string }): WorkspaceIdentity {
  const file = join(options.dataDir, WORKSPACE_FILE)
  const tokenDigest = sha256(String(options.workerToken || ''))
  const listeners: Array<() => void> = []
  let current: string | undefined

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { workspace_id?: unknown, token_sha256?: unknown }
    if (parsed?.token_sha256 === tokenDigest && isWorkspaceUuid(parsed.workspace_id)) {
      current = String(parsed.workspace_id).trim()
    }
  } catch {
    // Absent or unreadable: the id is simply unknown until a ready frame names one.
  }

  async function persist(workspaceId: string): Promise<void> {
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temporary, JSON.stringify({ workspace_id: workspaceId, token_sha256: tokenDigest }), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, file)
  }

  return {
    get: () => current,
    async learn(value) {
      if (!isWorkspaceUuid(value)) return false
      const id = value.trim()
      if (id === current) return false
      const changed = current !== undefined
      current = id
      try {
        await persist(id)
      } catch {
        // A failed persist must not lose the learned id for this process; the
        // next ready frame retries the write.
      }
      if (changed) for (const listener of listeners) listener()
      return true
    },
    onWorkspaceChanged(listener) {
      listeners.push(listener)
    },
  }
}
