/**
 * Sandboxed workspace file tools for the managed Worker: `list_files`,
 * `read_file`, `write_file` over the `CHAT_FILES` bucket.
 *
 * The self-hosted runner has the same three tools on disk
 * (`packages/agent-selfhost/src/channel/files-tools.ts`). A Worker has no disk,
 * so the agent's files live in R2 under `ws/<workspace_id>/` — one namespace per
 * workspace, disjoint from `chat/…` (message bodies and attachments), so a
 * thread deletion never deletes them and a file path can never read a chat key.
 *
 * Why: the turn's context is a few thousand tokens. A device log range or a
 * device+entity dump is megabytes; the model pages it with `read_file` (offset /
 * limit) and, once Code Mode lands, a script will process it in place instead of
 * pulling it into the conversation.
 *
 * Path rules are the self-host rules: relative, forward slashes only, no `..`,
 * no absolute path, no NUL. Every key is `<ws prefix><relative path>`, so a path
 * that passes the check cannot leave the namespace — there is no symlink or
 * filesystem to escape through in R2.
 *
 * Bounds are part of the contract, not an afterthought: one write is at most 48
 * KiB (the run journal hashes the whole call's arguments under a 64 KiB cap), one
 * read is at most 256 KiB of text, one listing is at most 200 entries, and one
 * file is at most 4 MiB.
 */

import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'

export const LIST_FILES_TOOL = 'list_files'
export const READ_FILE_TOOL = 'read_file'
export const WRITE_FILE_TOOL = 'write_file'

/** Safely below the run journal's 64 KiB argument limit (JSON escaping included). */
export const MAX_WRITE_BYTES = 48 * 1024
export const MAX_READ_BYTES = 256 * 1024
export const DEFAULT_READ_LINES = 400
export const MAX_READ_LINES = 1000
export const MAX_LIST_ENTRIES = 200
/**
 * Ceiling on one stored file. `write_file` refuses to grow past it instead of
 * silently truncating: a partial file the model believes is complete is worse
 * than a refusal it can react to.
 * shortcut: fixed 4 MiB; raise with a real workload's measurements (the read is
 * still paged by offset/limit, so a bigger ceiling is mostly an R2 write bound).
 */
export const MAX_FILE_BYTES = 4 * 1024 * 1024

const KEY_PREFIX = 'ws'

function textResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text }], details: {} }
}

function workspacePrefix(workspaceId: string): string {
  const id = String(workspaceId || '').trim()
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) throw new Error('workspace id is not usable as a file namespace')
  return `${KEY_PREFIX}/${id}/`
}

/** The relative path rules: no escape, no ambiguity, no NUL. */
export function normalizeWorkspacePath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') throw new Error('path must be a string')
  const trimmed = rawPath.trim()
  if (!trimmed) throw new Error('path must not be empty')
  if (trimmed.includes('\0')) throw new Error('path contains a NUL byte')
  if (trimmed.includes('\\')) throw new Error('path must use forward slashes (/)')
  if (trimmed.startsWith('/')) throw new Error('absolute paths are not allowed; use a path relative to the workspace')
  const segments: string[] = []
  for (const segment of trimmed.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') throw new Error('path traversal (..) is not allowed')
    segments.push(segment)
  }
  if (!segments.length) return '.'
  return segments.join('/')
}

function isNotFound(error: unknown): boolean {
  // R2 get() answers null for a missing key; a fake bucket in tests may throw.
  const code = (error as { code?: string } | null)?.code
  return code === 'ENOENT'
}

async function readObjectBytes(bucket: R2Bucket, key: string): Promise<Uint8Array | null> {
  let object: R2ObjectBody | null
  try {
    object = await bucket.get(key)
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
  if (!object) return null
  return new Uint8Array(await object.arrayBuffer())
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/** The file's own text, or null when the key does not exist. */
async function readText(bucket: R2Bucket, key: string, label: string): Promise<string | null> {
  const bytes = await readObjectBytes(bucket, key)
  if (!bytes) return null
  if (bytes.includes(0)) throw new Error(`Binary files cannot be read as text: ${label}`)
  return new TextDecoder('utf-8').decode(bytes)
}

export function createWorkspaceFileTools(bucket: R2Bucket, workspaceId: string): AgentTool[] {
  const prefix = workspacePrefix(workspaceId)

  const listFiles: AgentTool = {
    name: LIST_FILES_TOOL,
    label: LIST_FILES_TOOL,
    description:
      'List files in this agent\'s workspace storage (device logs, exports, notes written by earlier turns). ' +
      'Returns every file under the directory, as paths relative to the workspace root (default "."). ' +
      'Use a directory path to narrow a large workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative directory path inside the workspace (default ".").' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { path?: unknown }
      const dir = normalizeWorkspacePath(typeof input.path === 'string' && input.path.trim() ? input.path : '.')
      const search = prefix + (dir === '.' ? '' : `${dir}/`)
      const listed = await bucket.list({ prefix: search, limit: 1000 })
      const entries = (listed.objects || [])
        .map((object) => ({
          path: object.key.slice(prefix.length),
          type: 'file' as const,
          size: object.size,
        }))
        .filter((entry) => entry.path)
        .sort((a, b) => a.path.localeCompare(b.path))
      const truncated = entries.length > MAX_LIST_ENTRIES || listed.truncated === true
      return textResult(JSON.stringify({
        root: dir,
        entries: entries.slice(0, MAX_LIST_ENTRIES),
        truncated,
      }, null, 2))
    },
  }

  const readFile: AgentTool = {
    name: READ_FILE_TOOL,
    label: READ_FILE_TOOL,
    description:
      'Read a UTF-8 text file from this agent\'s workspace storage, optionally one window of lines. ' +
      'Use offset/limit to page through a large file (for example a device log): read the window you need instead of the whole file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside the workspace.' },
        offset: { type: 'integer', minimum: 1, description: 'First line to return (1-indexed, default 1).' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LINES, description: `Maximum lines to return (1-${MAX_READ_LINES}, default ${DEFAULT_READ_LINES}).` },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { path?: unknown, offset?: unknown, limit?: unknown }
      const rel = normalizeWorkspacePath(input.path)
      if (rel === '.') throw new Error('path must name a file, not the workspace root')
      const text = await readText(bucket, prefix + rel, rel)
      if (text === null) throw new Error(`File not found: ${rel}`)
      const size = byteLength(text)
      if (size > MAX_FILE_BYTES * 4) {
        throw new Error(`File is too large (${size} bytes) to read safely in one call`)
      }
      const allLines = text.split(/\r?\n/)
      const offset = typeof input.offset === 'number' && Number.isInteger(input.offset) && input.offset >= 1
        ? input.offset
        : 1
      const rawLimit = typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit >= 1
        ? input.limit
        : DEFAULT_READ_LINES
      const limit = Math.min(rawLimit, MAX_READ_LINES)
      const slice = allLines.slice(offset - 1, offset - 1 + limit)
      let content = slice.join('\n')
      let truncated = offset - 1 + slice.length < allLines.length
      if (byteLength(content) > MAX_READ_BYTES) {
        let end = Math.min(content.length, MAX_READ_BYTES)
        while (end > 0 && byteLength(content.slice(0, end)) > MAX_READ_BYTES) end -= 1
        content = content.slice(0, end)
        truncated = true
      }
      return textResult(JSON.stringify({
        path: rel,
        size,
        total_lines: allLines.length,
        offset,
        returned_lines: slice.length,
        truncated,
        content,
      }, null, 2))
    },
  }

  const writeFile: AgentTool = {
    name: WRITE_FILE_TOOL,
    label: WRITE_FILE_TOOL,
    executionMode: 'sequential',
    description:
      'Create, overwrite, or append to a UTF-8 text file in this agent\'s workspace storage. ' +
      `Maximum ${MAX_WRITE_BYTES / 1024} KiB per call; use append: true to add more across calls. ` +
      `A file is capped at ${MAX_FILE_BYTES / (1024 * 1024)} MiB.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside the workspace.' },
        content: { type: 'string', description: `UTF-8 text content to write (max ${MAX_WRITE_BYTES / 1024} KiB per call).` },
        append: { type: 'boolean', description: 'Append instead of overwriting (default false).' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { path?: unknown, content?: unknown, append?: unknown }
      if (typeof input.content !== 'string') throw new Error('content must be a string')
      const bytes = byteLength(input.content)
      if (bytes > MAX_WRITE_BYTES) {
        throw new Error(`content exceeds ${MAX_WRITE_BYTES} bytes (${bytes}); split it with append: true`)
      }
      const rel = normalizeWorkspacePath(input.path)
      if (rel === '.') throw new Error('path must name a file, not the workspace root')
      const append = input.append === true
      const key = prefix + rel
      let value = input.content
      if (append) {
        const existing = await readText(bucket, key, rel)
        if (existing !== null) value = existing + input.content
      }
      const total = byteLength(value)
      if (total > MAX_FILE_BYTES) {
        throw new Error(`file would exceed ${MAX_FILE_BYTES} bytes (${total}); write a new file or reduce the content`)
      }
      await bucket.put(key, new TextEncoder().encode(value))
      return textResult(JSON.stringify({
        path: rel,
        bytes_written: bytes,
        size: total,
        mode: append ? 'append' : 'write',
      }))
    },
  }

  return [listFiles, readFile, writeFile]
}
