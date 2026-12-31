/**
 * The attachment tools: `list_attachments`, `read_attachment` and
 * `search_attachment`, reading one conversation's uploaded files straight from
 * this workspace's own chat storage over `CHAT_FILES`.
 *
 * They exist because a long attachment is never cut silently: the inline prompt
 * carries a bounded prefix and these tools let the model continue on demand. A
 * follow-up question still reaches the earlier message's file because the names
 * live in the stored user messages (`chat_messages`, JSON `attachments`) and the
 * ids are listed from this conversation's own `file:` prefix — nothing outside
 * that prefix is ever addressable, and an argument never becomes a key: an id
 * must be a uuid, a name resolves only to an id already discovered here.
 *
 * Every read is bounded: the output fits the tool-result budget, a search is a
 * literal substring (no model-supplied regex, so no ReDoS), and a missing
 * `CHAT_DB` degrades to the bucket list instead of failing the turn.
 */
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import { clipToolResult, TOOL_RESULT_MAX_CHARS } from './context-budget'
import type { AgentChatStore } from './recall'
import {
  cutTextAt,
  decodeTextBytes,
  isAttachmentId,
  probeTextEncoding,
  safeAttachmentName,
  type ChatFileBucket,
  type ClaimAttachment,
  type TextEncoding,
} from './attachments'

export const LIST_ATTACHMENTS_TOOL = 'list_attachments'
export const READ_ATTACHMENT_TOOL = 'read_attachment'
export const SEARCH_ATTACHMENT_TOOL = 'search_attachment'
export const ATTACHMENT_TOOL_NAMES: readonly string[] = [
  LIST_ATTACHMENTS_TOOL,
  READ_ATTACHMENT_TOOL,
  SEARCH_ATTACHMENT_TOOL,
]

/**
 * Characters of JSON one page may carry, measured after escaping: the whole
 * answer, its continuation fields included, stays under the tool-result clip.
 */
export const ATTACHMENT_PAGE_CHARS = TOOL_RESULT_MAX_CHARS - 1_000
export const ATTACHMENT_READ_DEFAULT_LINES = 150
export const ATTACHMENT_READ_MAX_LINES = 500
export const ATTACHMENT_SEARCH_MAX_RESULTS = 20
export const ATTACHMENT_SEARCH_DEFAULT_RESULTS = 10
export const ATTACHMENT_SEARCH_MAX_CONTEXT = 3
export const ATTACHMENT_SEARCH_SNIPPET_CHARS = 300
/** Largest single attachment the tools will load; chat storage caps a file at 16 MiB. */
export const MAX_ATTACHMENT_FILE_BYTES = 16 * 1024 * 1024
/** Bytes one search call may scan across attachments, one file at a time. */
export const ATTACHMENT_SEARCH_MAX_SCAN_BYTES = 16 * 1024 * 1024
export const ATTACHMENT_LIST_MAX = 200
const SNIFF_BYTES = 64 * 1024
const SEARCH_OUTPUT_BUDGET = TOOL_RESULT_MAX_CHARS - 200

/** The bucket surface listing needs, when the binding has it (R2 and the file double both do). */
export interface ChatFileLister extends ChatFileBucket {
  list?(options?: { prefix?: string; limit?: number }): Promise<{ objects?: Array<{ key: string, size?: number }>, truncated?: boolean }>
}

/** Everything the attachment tools may read: one workspace/agent/conversation's prefix only. */
export interface AttachmentScope {
  bucket?: ChatFileLister | null
  /** `chat/<workspace>/<agent>/<conversation>/` */
  prefix: string
  /** The workspace's D1, for names of earlier messages' attachments. */
  store?: AgentChatStore
  /** The message being answered, whose attachment names arrived on the claim. */
  current?: ClaimAttachment[]
}

/** One attachment as the tools describe it. */
export interface AttachmentInfo {
  id: string
  name: string
  size?: number
  media_type?: string
  type: 'image' | 'text' | 'binary' | 'unknown'
}

function textResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text: clipToolResult(text) }], details: {} }
}

function readClaimEntries(raw: unknown): Array<{ id: string, name?: string, media_type?: string, size?: number }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ id: string, name?: string, media_type?: string, size?: number }> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!isAttachmentId(id)) continue
    out.push({
      id,
      ...(typeof entry.name === 'string' ? { name: safeAttachmentName(entry.name) } : {}),
      ...(typeof entry.media_type === 'string' ? { media_type: entry.media_type } : {}),
      ...(typeof entry.size === 'number' && Number.isFinite(entry.size) ? { size: entry.size } : {}),
    })
  }
  return out
}

/**
 * Names of this conversation's attachments from stored user messages. Bounded:
 * at most 100 messages whose value mentions `attachments`, at most 2,000 parts.
 * A missing table or database degrades to no names, never an error.
 */
async function storedAttachmentEntries(store: AgentChatStore | undefined): Promise<Array<{ id: string, name?: string, media_type?: string, size?: number }>> {
  if (!store || typeof store.db?.prepare !== 'function') return []
  try {
    const { results } = await store.db.prepare(`
      WITH keys AS (
        SELECT DISTINCT message_key FROM chat_messages
          WHERE workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3
            AND value LIKE '%"attachments"%'
          ORDER BY message_key DESC LIMIT 100
      )
      SELECT m.message_key, m.part, m.value FROM chat_messages m
        JOIN keys ON keys.message_key = m.message_key
        WHERE m.workspace_id = ?1 AND m.agent_id = ?2 AND m.conversation_id = ?3
        ORDER BY m.message_key, m.part LIMIT 2000
    `).bind(store.workspaceId, store.agentId, store.conversationId).all<{ message_key: string, part: number, value: string }>()
    const grouped = new Map<string, string>()
    for (const row of results || []) {
      grouped.set(row.message_key, (grouped.get(row.message_key) || '') + String(row.value || ''))
    }
    const out: Array<{ id: string, name?: string, media_type?: string, size?: number }> = []
    for (const value of grouped.values()) {
      let parsed: unknown
      try {
        parsed = JSON.parse(value)
      } catch {
        continue
      }
      const body = parsed as { role?: unknown, attachments?: unknown }
      if (body?.role !== 'user') continue
      out.push(...readClaimEntries(body.attachments))
    }
    return out
  } catch {
    return []
  }
}

/** Byte prefix of one stored attachment, or null when absent in this conversation. */
async function readPrefix(scope: AttachmentScope | undefined, id: string, maxBytes: number): Promise<{ bytes: Uint8Array, size: number } | null> {
  if (!isAttachmentId(id) || !scope?.bucket) return null
  try {
    const object = await scope.bucket.get(`${scope.prefix}file:${id}`)
    if (!object) return null
    const all = new Uint8Array(await object.arrayBuffer())
    const size = typeof (object as { size?: unknown }).size === 'number' ? Number((object as { size?: unknown }).size) : all.length
    return { bytes: all.length > maxBytes ? all.subarray(0, maxBytes) : all, size: Math.max(size, all.length) }
  } catch {
    return null
  }
}

/**
 * Discovers this conversation's attachments: the bucket's own `file:` objects
 * plus the names the claim and stored user messages carry. A missing bucket list
 * still answers from the named entries. Never throws.
 */
export async function listConversationAttachments(scope: AttachmentScope | undefined): Promise<AttachmentInfo[]> {
  if (!scope) return []
  const byId = new Map<string, AttachmentInfo>()
  const named = new Map<string, { name?: string, media_type?: string, size?: number }>()
  for (const entry of [...(scope.current ? readClaimEntries(scope.current) : []), ...(await storedAttachmentEntries(scope.store))]) {
    const previous = named.get(entry.id)
    named.set(entry.id, {
      name: entry.name || previous?.name,
      media_type: entry.media_type || previous?.media_type,
      size: entry.size ?? previous?.size,
    })
  }
  const listed = new Map<string, number>()
  if (scope.bucket && typeof scope.bucket.list === 'function') {
    try {
      const page = await scope.bucket.list({ prefix: `${scope.prefix}file:`, limit: 1000 })
      for (const object of page?.objects || []) {
        const key = String(object?.key || '')
        const prefix = `${scope.prefix}file:`
        if (!key.startsWith(prefix)) continue
        const id = key.slice(prefix.length)
        if (!isAttachmentId(id)) continue
        listed.set(id, typeof object.size === 'number' ? object.size : 0)
      }
      const extra = new Set([...named.keys()].filter((id) => !listed.has(id)))
      if (listed.size > ATTACHMENT_LIST_MAX) {
        // Keep the newest-named entries first: stable and bounded.
        const keep = [...listed.entries()].slice(-ATTACHMENT_LIST_MAX)
        listed.clear()
        for (const [id, size] of keep) listed.set(id, size)
      }
      for (const id of extra) listed.set(id, named.get(id)?.size ?? 0)
    } catch {
      for (const [id, entry] of named) listed.set(id, entry.size ?? 0)
    }
  } else {
    for (const [id, entry] of named) listed.set(id, entry.size ?? 0)
  }
  for (const [id, size] of listed) {
    const meta = named.get(id)
    const declared = String(meta?.media_type || '').trim().toLowerCase()
    let type: AttachmentInfo['type'] = 'unknown'
    if (declared.startsWith('image/')) type = 'image'
    else if (declared.startsWith('text/') || declared === 'application/json' || declared === 'application/csv' || declared === 'application/xml' || declared === 'application/yaml' || declared === 'application/x-yaml') type = 'text'
    byId.set(id, {
      id,
      name: meta?.name || id,
      ...(size ? { size } : meta?.size ? { size: meta.size } : {}),
      ...(declared ? { media_type: declared } : {}),
      type,
    })
  }
  return [...byId.values()].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
}

/** True when this conversation has any attachment (current, stored, or in the bucket). */
export async function conversationHasAttachments(scope: AttachmentScope | undefined): Promise<boolean> {
  if (!scope) return false
  if (scope.current?.some((entry) => isAttachmentId(String(entry?.id || '')))) return true
  return (await listConversationAttachments(scope)).length > 0
}

/** Resolves an id or an exact name to one of this conversation's attachments. */
export async function resolveAttachmentTarget(scope: AttachmentScope | undefined, argument: unknown): Promise<AttachmentInfo> {
  if (!scope) throw new Error('This turn cannot read attachments: chat storage is unavailable')
  const raw = typeof argument === 'string' ? argument.trim() : ''
  if (!raw) throw new Error('attachment must be an attachment id or an exact file name from list_attachments')
  const all = await listConversationAttachments(scope)
  if (isAttachmentId(raw)) {
    const found = all.find((entry) => entry.id.toLowerCase() === raw.toLowerCase())
    if (!found) throw new Error(`No attachment ${raw} exists in this conversation`)
    return found
  }
  const matches = all.filter((entry) => entry.name === raw || safeAttachmentName(entry.name) === safeAttachmentName(raw))
  if (!matches.length) throw new Error(`No attachment named "${safeAttachmentName(raw)}" exists in this conversation`)
  if (matches.length > 1) {
    throw new Error(`Several attachments are named "${safeAttachmentName(raw)}": call with one of these ids instead: ${matches.map((entry) => entry.id).join(', ')}`)
  }
  return matches[0]
}

export interface AttachmentText {
  info: AttachmentInfo
  encoding: TextEncoding
  text: string
  size: number
}

/** Loads one attachment's text, refusing a binary with a clear sentence. */
export async function loadAttachmentText(scope: AttachmentScope | undefined, target: AttachmentInfo): Promise<AttachmentText> {
  if (!scope?.bucket) throw new Error('This turn cannot read attachments: chat storage is unavailable')
  if (!isAttachmentId(target.id)) throw new Error('Invalid attachment id')
  const loaded = await readPrefix(scope, target.id, MAX_ATTACHMENT_FILE_BYTES + 1)
  if (!loaded) throw new Error(`Attachment "${target.name}" (${target.id}) was not found in this conversation`)
  if (loaded.bytes.length > MAX_ATTACHMENT_FILE_BYTES) {
    throw new Error(`Attachment "${target.name}" is larger than the ${MAX_ATTACHMENT_FILE_BYTES}-byte attachment limit`)
  }
  const sample = loaded.bytes.length > SNIFF_BYTES ? loaded.bytes.subarray(0, SNIFF_BYTES) : loaded.bytes
  const encoding = probeTextEncoding(sample, target.media_type || '', loaded.bytes.length > SNIFF_BYTES)
  if (!encoding) {
    throw new Error(`Attachment "${target.name}" (${target.media_type || 'unknown type'}, ${loaded.size} bytes) is not a readable text file; only text attachments can be read this way`)
  }
  return {
    info: { ...target, size: loaded.size, type: 'text' },
    encoding,
    text: decodeTextBytes(loaded.bytes, encoding, false),
    size: loaded.size,
  }
}

/** One attachment's bytes, bounded; null when absent from this conversation. */
export async function loadAttachmentBytes(scope: AttachmentScope | undefined, id: string, maxBytes: number): Promise<{ bytes: Uint8Array, size: number } | null> {
  return readPrefix(scope, id, maxBytes)
}

function numeric(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Math.floor(Number(value))
  if (!Number.isFinite(parsed) || parsed < min) return fallback
  return Math.min(parsed, max)
}

function literalHits(lines: string[], query: string, caseSensitive: boolean, limit: number): Array<{ line: number, start: number }> {
  const needle = caseSensitive ? query : query.toLowerCase()
  const hits: Array<{ line: number, start: number }> = []
  for (let index = 0; index < lines.length && hits.length < limit; index++) {
    const haystack = caseSensitive ? lines[index] : lines[index].toLowerCase()
    let from = 0
    while (hits.length < limit) {
      const at = haystack.indexOf(needle, from)
      if (at < 0) break
      hits.push({ line: index, start: at })
      from = at + Math.max(1, needle.length)
    }
  }
  return hits
}

function snippetAround(line: string, start: number, length: number): string {
  const width = ATTACHMENT_SEARCH_SNIPPET_CHARS
  if (line.length <= width) return line
  const half = Math.max(0, Math.floor((width - length) / 2))
  const from = Math.max(0, start - half)
  const to = Math.min(line.length, from + width)
  return `${from > 0 ? '…' : ''}${line.slice(from, to)}${to < line.length ? '…' : ''}`
}

/** Characters a string costs inside the JSON answer, quotes excluded. */
function jsonCost(text: string): number {
  return JSON.stringify(text).length - 2
}

/** The longest head of `text` whose escaped form fits `room`, never half a surrogate pair. */
function headWithin(text: string, room: number): string {
  let low = 0
  let high = Math.min(text.length, room)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (jsonCost(text.slice(0, middle)) <= room) low = middle
    else high = middle - 1
  }
  return cutTextAt(text, low)
}

/**
 * One page of a text attachment. Whole lines while they fit; a line too long for
 * a page is cut, and `next_offset` then stays on it with `next_line_offset` (a
 * 1-indexed character) so nothing is skipped and null only ever means the end.
 */
export function pageAttachmentText(lines: string[], input: { offset?: unknown, limit?: unknown, line_offset?: unknown }): Record<string, unknown> {
  const offset = numeric(input.offset, 1, 1, Number.MAX_SAFE_INTEGER)
  const limit = numeric(input.limit, ATTACHMENT_READ_DEFAULT_LINES, 1, ATTACHMENT_READ_MAX_LINES)
  const lineOffset = numeric(input.line_offset, 1, 1, Number.MAX_SAFE_INTEGER)
  const start = offset - 1
  const shown: string[] = []
  let used = 0
  for (let index = start; index < lines.length && shown.length < limit; index++) {
    const line = index === start ? lines[index].slice(lineOffset - 1) : lines[index]
    const room = ATTACHMENT_PAGE_CHARS - used - (shown.length ? 2 : 0)
    // The length check first: a line of megabytes is never escaped just to be measured.
    if (line.length > room || jsonCost(line) > room) {
      if (shown.length) break
      const head = headWithin(line, room)
      return {
        offset,
        content: head,
        returned_lines: 1,
        truncated: true,
        line_truncated: true,
        next_offset: offset,
        next_line_offset: lineOffset + head.length,
      }
    }
    used += jsonCost(line) + (shown.length ? 2 : 0)
    shown.push(line)
  }
  const next = start + shown.length
  const more = next < lines.length
  return {
    offset,
    content: shown.join('\n'),
    returned_lines: shown.length,
    truncated: more,
    next_offset: more ? next + 1 : null,
  }
}

function searchOne(text: string, query: string, caseSensitive: boolean, contextLines: number, remaining: number): {
  hits: Array<{ line: number, start: number }>
  lines: string[]
} {
  const lines = text.split(/\r?\n/)
  return { hits: literalHits(lines, query, caseSensitive, remaining), lines }
}

/** The three read-only tools, bound to one conversation's attachment scope. */
export function createAttachmentTools(scope: AttachmentScope): AgentTool[] {
  const listAttachments: AgentTool = {
    name: LIST_ATTACHMENTS_TOOL,
    label: LIST_ATTACHMENTS_TOOL,
    description:
      'List the files the owner attached in this conversation, including files from earlier messages. ' +
      'Returns each attachment\'s id, name, size, media type and whether it is text, binary or an image. ' +
      'Use the id with read_attachment or search_attachment.',
    parameters: {
      type: 'object',
      properties: { offset: { type: 'integer', minimum: 1, description: 'First entry to return (1-indexed, default 1); use the previous next_offset.' } },
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { offset?: unknown }
      const all = await listConversationAttachments(scope)
      const offset = numeric(input.offset, 1, 1, ATTACHMENT_LIST_MAX)
      const page: AttachmentInfo[] = []
      let used = 0
      for (const entry of all.slice(offset - 1)) {
        const cost = JSON.stringify(entry).length + 1
        if (used + cost > ATTACHMENT_PAGE_CHARS) break
        used += cost
        page.push(entry)
      }
      const next = offset - 1 + page.length
      return textResult(JSON.stringify({
        total: all.length,
        attachments: page,
        next_offset: next < all.length && page.length ? next + 1 : null,
      }))
    },
  }

  const readAttachment: AgentTool = {
    name: READ_ATTACHMENT_TOOL,
    label: READ_ATTACHMENT_TOOL,
    description:
      'Read a UTF-8 or UTF-16 text attachment from this conversation by id or exact name, one window at a time. ' +
      `Returns whole lines up to about ${ATTACHMENT_PAGE_CHARS} characters (default ${ATTACHMENT_READ_DEFAULT_LINES} lines, max ${ATTACHMENT_READ_MAX_LINES}); ` +
      'continue with the returned `next_offset` as the next `offset`, plus the returned `next_line_offset` as `line_offset` when a very long line was cut. ' +
      '`next_offset: null` means end of file. Binary attachments (PDF, zip, images) cannot be read this way.',
    parameters: {
      type: 'object',
      properties: {
        attachment: { type: 'string', description: 'An attachment id or its exact name from list_attachments.' },
        offset: { type: 'integer', minimum: 1, description: 'First line to return (1-indexed, default 1).' },
        limit: { type: 'integer', minimum: 1, maximum: ATTACHMENT_READ_MAX_LINES, description: `Maximum lines to return (1-${ATTACHMENT_READ_MAX_LINES}, default ${ATTACHMENT_READ_DEFAULT_LINES}).` },
        line_offset: { type: 'integer', minimum: 1, description: 'For a very long line: the character position (1-indexed) to continue from; use the previous answer\'s next_line_offset.' },
      },
      required: ['attachment'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { attachment?: unknown, offset?: unknown, limit?: unknown, line_offset?: unknown }
      const target = await resolveAttachmentTarget(scope, input.attachment)
      const loaded = await loadAttachmentText(scope, target)
      const lines = loaded.text.split(/\r?\n/)
      const window = pageAttachmentText(lines, input)
      return textResult(JSON.stringify({
        attachment: { id: loaded.info.id, name: loaded.info.name },
        size: loaded.size,
        total_lines: lines.length,
        ...window,
      }))
    },
  }

  const searchAttachment: AgentTool = {
    name: SEARCH_ATTACHMENT_TOOL,
    label: SEARCH_ATTACHMENT_TOOL,
    description:
      'Search the text of one attachment or of every text attachment in this conversation for a LITERAL string ' +
      '(no regular expressions), case-insensitive unless `case_sensitive` is true. ' +
      'Returns matching line numbers (1-indexed) with bounded snippets and optional context lines; use read_attachment for the full window around a hit.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The literal text to find.' },
        attachment: { type: 'string', description: 'Optional id or exact name; omit to search all text attachments.' },
        case_sensitive: { type: 'boolean', description: 'Match case exactly (default false).' },
        context_lines: { type: 'integer', minimum: 0, maximum: ATTACHMENT_SEARCH_MAX_CONTEXT, description: `Lines of context around each hit (0-${ATTACHMENT_SEARCH_MAX_CONTEXT}, default 1).` },
        max_results: { type: 'integer', minimum: 1, maximum: ATTACHMENT_SEARCH_MAX_RESULTS, description: `Maximum hits to return (1-${ATTACHMENT_SEARCH_MAX_RESULTS}, default ${ATTACHMENT_SEARCH_DEFAULT_RESULTS}).` },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { query?: unknown, attachment?: unknown, case_sensitive?: unknown, context_lines?: unknown, max_results?: unknown }
      const query = typeof input.query === 'string' ? input.query : ''
      if (!query.trim()) throw new Error('query must be a non-empty literal string')
      if (query.length > 500) throw new Error('query is longer than 500 characters; search for a shorter literal string')
      const maxResults = numeric(input.max_results, ATTACHMENT_SEARCH_DEFAULT_RESULTS, 1, ATTACHMENT_SEARCH_MAX_RESULTS)
      const contextLines = numeric(input.context_lines, 1, 0, ATTACHMENT_SEARCH_MAX_CONTEXT)
      const caseSensitive = input.case_sensitive === true
      const targets = input.attachment !== undefined && input.attachment !== ''
        ? [await resolveAttachmentTarget(scope, input.attachment)]
        : (await listConversationAttachments(scope)).filter((entry) => entry.type !== 'image')
      const results: Array<Record<string, unknown>> = []
      const skipped: string[] = []
      let scanned = 0
      let remaining = maxResults
      let budget = SEARCH_OUTPUT_BUDGET - 1_000
      let truncated = false
      for (const target of targets) {
        if (truncated || remaining <= 0) {
          truncated = true
          break
        }
        if (scanned > ATTACHMENT_SEARCH_MAX_SCAN_BYTES) {
          truncated = true
          skipped.push(target.name)
          continue
        }
        let loaded: AttachmentText
        try {
          loaded = await loadAttachmentText(scope, target)
        } catch {
          skipped.push(target.name)
          continue
        }
        scanned += loaded.size
        const { hits, lines } = searchOne(loaded.text, query, caseSensitive, contextLines, remaining)
        for (const hit of hits) {
          const entry = {
            attachment_id: loaded.info.id,
            attachment: loaded.info.name,
            line: hit.line + 1,
            snippet: snippetAround(lines[hit.line], hit.start, query.length),
            ...(contextLines > 0
              ? {
                  context: lines
                    .slice(Math.max(0, hit.line - contextLines), Math.min(lines.length, hit.line + contextLines + 1))
                    .map((line, index) => ({ line: Math.max(0, hit.line - contextLines) + index + 1, text: line.slice(0, ATTACHMENT_SEARCH_SNIPPET_CHARS) })),
                }
              : {}),
          }
          const cost = JSON.stringify(entry).length + 1
          if (cost > budget) {
            truncated = true
            break
          }
          budget -= cost
          results.push(entry)
          remaining--
        }
      }
      return textResult(JSON.stringify({
        query,
        results,
        // True when more may match than is listed: the hit, output or scan bound was reached.
        truncated: truncated || remaining <= 0,
        ...(skipped.length ? { not_searched: skipped.slice(0, 10).map((name) => name.slice(0, 60)), not_searched_total: skipped.length } : {}),
      }))
    },
  }

  return [listAttachments, readAttachment, searchAttachment]
}
