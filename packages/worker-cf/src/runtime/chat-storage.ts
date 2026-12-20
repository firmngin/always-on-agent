import { readBoundedRequestBody, RequestBodyTooLargeError } from './bounded-body'
import { conversationSummaryStatements } from './compaction'
import { isUuid, verifyWakeSignature, WAKE_REPLAY_WINDOW_SECONDS, type WakeAuthBinding } from './wake-auth'

const MAX_BYTES = 16 * 1024 * 1024
const MAX_ITEMS = 200
const encoder = new TextEncoder()

/** The chat-storage key prefix of one conversation's message keys and file objects. */
export function chatStoragePrefix(workspaceId: string, agentId: string, conversationId: string): string {
  return `chat/${[workspaceId, agentId, conversationId].join('/')}/`
}
type Item = { key: string; value?: string }
type StorageRequest = {
  op: 'put' | 'get' | 'delete'
  workspace_id: string
  agent_id: string
  conversation_id: string
  items: Item[]
}

function fail(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status, headers: { 'Cache-Control': 'no-store' } })
}

function respond(items: Item[] = []): Response {
  const body = JSON.stringify({ items })
  if (encoder.encode(body).length > MAX_BYTES) return fail(413, 'BODY_TOO_LARGE')
  return new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
}

function validRequest(input: StorageRequest): boolean {
  if (!input || !['put', 'get', 'delete'].includes(input.op) ||
    ![input.workspace_id, input.agent_id, input.conversation_id].every(id => typeof id === 'string' && isUuid(id)) ||
    !Array.isArray(input.items) || input.items.length > MAX_ITEMS ||
    (!input.items.length && input.op !== 'delete')) return false
  const seen = new Set<string>()
  for (const item of input.items) {
    if (typeof item?.key !== 'string' || !/^(msg|file):/.test(item.key) ||
      !isUuid(item.key.slice(item.key.indexOf(':') + 1)) || seen.has(item.key) ||
      (item.key.startsWith('file:') && input.items.length !== 1) ||
      (input.op === 'put' && typeof item.value !== 'string')) return false
    seen.add(item.key)
  }
  return true
}

// The signing window spans isolates. A retry signs the same payload with a new
// nonce. Only create tables after both authentication and scope validation.
async function claimNonce(db: D1Database, binding: WakeAuthBinding): Promise<boolean> {
  const result = await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS chat_messages (
      workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      message_key TEXT NOT NULL, part INTEGER NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, agent_id, conversation_id, message_key, part)
    ) WITHOUT ROWID`),
    db.prepare('CREATE TABLE IF NOT EXISTS chat_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS chat_nonce_expiry ON chat_nonces(expires_at)'),
    db.prepare('DELETE FROM chat_nonces WHERE expires_at < ?').bind(Math.floor(Date.now() / 1000)),
    db.prepare('INSERT OR IGNORE INTO chat_nonces (nonce, expires_at) VALUES (?, ?)')
      .bind(`${binding.deploymentId}:${binding.nonce}`, binding.timestamp + WAKE_REPLAY_WINDOW_SECONDS),
  ])
  return result[result.length - 1].meta.changes === 1
}

async function messages(db: D1Database, input: StorageRequest, scope: string[]): Promise<Response> {
  const keys = JSON.stringify(input.items.map(item => item.key))
  if (input.op === 'get') {
    // Bound the complete result in SQL before D1 sends any large values. A
    // single snapshot avoids a race between sizing and reading the messages.
    const { results } = await db.prepare(`
      WITH size AS (SELECT SUM(bytes) AS total FROM chat_messages
        WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3
          AND message_key IN (SELECT value FROM json_each(?4)))
      SELECT message_key, value, part FROM chat_messages
        WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3
          AND message_key IN (SELECT value FROM json_each(?4))
        AND (SELECT total FROM size) <= ?5
      UNION ALL SELECT NULL, NULL, NULL FROM size WHERE total > ?5
      ORDER BY message_key, part
    `)
      .bind(...scope, keys, MAX_BYTES).all<{ message_key: string | null; value: string }>()
    const values = new Map<string, string>()
    for (const row of results) {
      if (row.message_key === null) return fail(413, 'BODY_TOO_LARGE')
      values.set(row.message_key, (values.get(row.message_key) ?? '') + row.value)
    }
    if (values.size !== input.items.length) return fail(404, 'CHAT_ITEM_NOT_FOUND')
    return respond(input.items.map(({ key }) => ({ key, value: values.get(key) })))
  }

  const statements = [db.prepare(`DELETE FROM chat_messages
    WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3
      AND message_key IN (SELECT value FROM json_each(?4))`).bind(...scope, keys)]
  if (input.op === 'put') {
    // Stay below D1's 2 MB row limit even with three-byte UTF-8 code units.
    // Replace all parts atomically so shorter retries cannot leave stale tails.
    for (const item of input.items) {
      const value = item.value!
      let start = 0
      let part = 0
      do {
        let end = Math.min(start + 500_000, value.length)
        if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--
        const chunk = value.slice(start, end)
        statements.push(db.prepare(`INSERT INTO chat_messages
          (workspace_id, agent_id, conversation_id, message_key, part, value, bytes)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(...scope, item.key, part++, chunk, encoder.encode(chunk).length))
        start = end
      } while (start < value.length)
    }
  }
  await db.batch(statements)
  return respond()
}

async function fileOperation(bucket: R2Bucket, op: StorageRequest['op'], prefix: string, item: Item): Promise<Response> {
  const path = prefix + item.key
  if (op === 'delete') {
    await bucket.delete(path)
    return respond()
  }
  if (op === 'put') {
    let binary: string
    try {
      binary = atob(item.value!)
    } catch {
      return fail(400, 'INVALID_CHAT_FILE')
    }
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    await bucket.put(path, bytes)
    return respond()
  }
  const file = await bucket.get(path)
  if (!file) return fail(404, 'CHAT_ITEM_NOT_FOUND')
  if (file.size > MAX_BYTES * 3 / 4) {
    await file.body.cancel()
    return fail(413, 'BODY_TOO_LARGE')
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  // Use blocks divisible by three so padding appears only at the end.
  const encoded: string[] = []
  for (let i = 0; i < bytes.length; i += 12_288) {
    encoded.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 12_288))))
  }
  return respond([{ key: item.key, value: encoded.join('') }])
}

export async function handleChatStorage(
  request: Request, secret: string, db: D1Database, bucket: R2Bucket,
): Promise<Response> {
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return fail(413, 'BODY_TOO_LARGE')
  let raw: Uint8Array
  try {
    raw = await readBoundedRequestBody(request, MAX_BYTES)
  } catch (error) {
    return error instanceof RequestBodyTooLargeError ? fail(413, 'BODY_TOO_LARGE') : fail(400, 'INVALID_CHAT_BODY')
  }
  let binding: WakeAuthBinding
  try {
    binding = await verifyWakeSignature(request, raw, secret)
  } catch {
    return fail(401, 'INVALID_WAKE_SIGNATURE')
  }
  let input: StorageRequest
  try {
    // `ignoreBOM: false` matches the platform default; the Workers type requires it.
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw))
  } catch {
    return fail(400, 'INVALID_CHAT_BODY')
  }
  if (!validRequest(input)) return fail(400, 'INVALID_CHAT_BODY')
  if (input.workspace_id !== binding.workspaceId) return fail(403, 'WORKSPACE_MISMATCH')
  const scope = [input.workspace_id, input.agent_id, input.conversation_id]
  const prefix = chatStoragePrefix(input.workspace_id, input.agent_id, input.conversation_id)
  try {
    if (!(await claimNonce(db, binding))) return fail(409, 'NONCE_REUSED')
    if (input.op === 'delete' && !input.items.length) {
      // Keep D1 readable until file cleanup succeeds. Repeating this operation
      // after an interrupted response is safe with a freshly signed nonce.
      for (;;) {
        const page = await bucket.list({ prefix, limit: 1000 })
        if (page.objects.length) await bucket.delete(page.objects.map(object => object.key))
        if (!page.truncated) break
      }
      // The thread's compaction summary goes with it: a deleted chat must not
      // survive as context the next run could read back.
      await db.batch([
        ...conversationSummaryStatements(db, {
          workspaceId: input.workspace_id,
          agentId: input.agent_id,
          conversationId: input.conversation_id,
        }),
        db.prepare(`DELETE FROM chat_messages
          WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3`).bind(...scope),
      ])
      return respond()
    }
    if (input.items[0].key.startsWith('file:')) {
      return await fileOperation(bucket, input.op, prefix, input.items[0])
    }
    return await messages(db, input, scope)
  } catch {
    // Never log message contents, SQL values, binding errors, or provider IDs.
    return fail(503, 'CHAT_STORAGE_UNAVAILABLE')
  }
}
