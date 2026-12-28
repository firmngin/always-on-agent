/**
 * Sandboxed local file tools for self-hosted direct/standalone turns.
 *
 * Every path is validated relative to a single root directory (default
 * `<DATA_DIR>/workspace`): absolute paths, `..` traversal, NUL bytes,
 * backslashes, and symlinks pointing inside or outside the root are refused.
 *
 * `list_files` and `read_file` are classified read-only in `worker-cf`'s
 * `READ_ONLY_TOOLS`. `write_file` is classified as a sequential write so it
 * fails closed when the run journal is unavailable and never overlaps another
 * write in the same step.
 */

import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'

export const LIST_FILES_TOOL = 'list_files'
export const READ_FILE_TOOL = 'read_file'
export const WRITE_FILE_TOOL = 'write_file'

/** Safely below the run journal's 64 KiB argument limit (JSON escaping included). */
export const MAX_WRITE_BYTES = 48 * 1024
export const MAX_READ_BYTES = 256 * 1024
export const DEFAULT_READ_LINES = 400
export const MAX_READ_LINES = 1000
export const DEFAULT_LIST_DEPTH = 2
export const MAX_LIST_DEPTH = 5
export const MAX_LIST_ENTRIES = 200

function textResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text }], details: {} }
}

function ensureRoot(rootDir: string): string {
  mkdirSync(rootDir, { recursive: true })
  return realpathSync(rootDir)
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function assertNoTraversal(rawPath: string): string {
  if (typeof rawPath !== 'string') throw new Error('path must be a string')
  const trimmed = rawPath.trim()
  if (!trimmed) throw new Error('path must not be empty')
  if (trimmed.includes('\0')) throw new Error('path contains a NUL byte')
  if (trimmed.includes('\\')) throw new Error('path must use forward slashes (/)')
  if (isAbsolute(trimmed)) throw new Error('absolute paths are not allowed; use a path relative to the workspace')
  const segments = trimmed.split('/')
  if (segments.some((segment) => segment === '..')) {
    throw new Error('path traversal (..) is not allowed')
  }
  return trimmed
}

/**
 * Resolves a relative path strictly inside `rootDir`, refusing symlinks on the
 * target or any existing ancestor segment.
 */
export function resolveWorkspacePath(rootDir: string, rawPath: string): { realRoot: string, target: string, rel: string } {
  const realRoot = ensureRoot(rootDir)
  const clean = assertNoTraversal(rawPath)
  const target = resolve(realRoot, clean)
  if (!isInsideRoot(realRoot, target)) {
    throw new Error('path escapes the workspace directory')
  }
  const rel = relative(realRoot, target)
  if (rel) {
    // Walk each existing segment so no symlink in the path can redirect access.
    const parts = rel.split(sep).filter(Boolean)
    let cursor = realRoot
    for (const part of parts) {
      cursor = join(cursor, part)
      if (!existsSync(cursor)) break
      const stat = lstatSync(cursor)
      if (stat.isSymbolicLink()) {
        throw new Error('symlinks are not allowed inside the workspace')
      }
      if (!isInsideRoot(realRoot, realpathSync(cursor))) {
        throw new Error('path escapes the workspace directory')
      }
    }
  }
  return { realRoot, target, rel: rel ? rel.split(sep).join('/') : '.' }
}

function toPosixRelative(realRoot: string, fullPath: string): string {
  return relative(realRoot, fullPath).split(sep).join('/') || '.'
}

function collectEntries(
  realRoot: string,
  dir: string,
  remainingDepth: number,
  out: Array<{ path: string, type: 'file' | 'dir', size?: number }>,
): boolean {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (out.length >= MAX_LIST_ENTRIES) return true
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (!isInsideRoot(realRoot, full)) continue
    const rel = toPosixRelative(realRoot, full)
    if (entry.isDirectory()) {
      out.push({ path: `${rel}/`, type: 'dir' })
      if (remainingDepth > 1 && collectEntries(realRoot, full, remainingDepth - 1, out)) return true
    } else if (entry.isFile()) {
      const stat = statSync(full)
      out.push({ path: rel, type: 'file', size: stat.size })
    }
  }
  return false
}

export function createLocalFileTools(rootDir: string): AgentTool[] {
  const listFiles: AgentTool = {
    name: LIST_FILES_TOOL,
    label: LIST_FILES_TOOL,
    description:
      'List files and directories inside your local workspace directory. ' +
      'Paths are relative to the workspace root (default "."). Symlinks are skipped.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative directory path inside the workspace (default ".").' },
        max_depth: { type: 'integer', minimum: 1, maximum: MAX_LIST_DEPTH, description: `Directory recursion depth (1-${MAX_LIST_DEPTH}, default ${DEFAULT_LIST_DEPTH}).` },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { path?: unknown, max_depth?: unknown }
      const requested = typeof input.path === 'string' && input.path.trim() ? input.path : '.'
      const rawDepth = typeof input.max_depth === 'number' && Number.isInteger(input.max_depth) ? input.max_depth : DEFAULT_LIST_DEPTH
      const maxDepth = Math.min(Math.max(rawDepth, 1), MAX_LIST_DEPTH)
      const { realRoot, target, rel } = resolveWorkspacePath(rootDir, requested)
      if (!existsSync(target)) throw new Error(`Directory not found: ${rel}`)
      if (!statSync(target).isDirectory()) throw new Error(`Not a directory: ${rel}`)
      const entries: Array<{ path: string, type: 'file' | 'dir', size?: number }> = []
      const truncated = collectEntries(realRoot, target, maxDepth, entries)
      return textResult(JSON.stringify({ root: rel, entries, truncated }, null, 2))
    },
  }

  const readFile: AgentTool = {
    name: READ_FILE_TOOL,
    label: READ_FILE_TOOL,
    description:
      'Read a UTF-8 text file inside your local workspace directory. ' +
      'Paths must be relative to the workspace root. Supports optional 1-indexed line offset and limit.',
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
      const { target, rel } = resolveWorkspacePath(rootDir, String(input.path ?? ''))
      if (!existsSync(target)) throw new Error(`File not found: ${rel}`)
      const stat = statSync(target)
      if (!stat.isFile()) throw new Error(`Not a regular file: ${rel}`)
      if (stat.size > MAX_READ_BYTES * 4) {
        throw new Error(`File is too large (${stat.size} bytes) to read safely in one call`)
      }
      const bytes = readFileSync(target)
      if (bytes.includes(0)) {
        throw new Error(`Binary files cannot be read as text: ${rel}`)
      }
      const allLines = bytes.toString('utf8').split(/\r?\n/)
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
      if (Buffer.byteLength(content, 'utf8') > MAX_READ_BYTES) {
        let end = Math.min(content.length, MAX_READ_BYTES)
        while (end > 0 && Buffer.byteLength(content.slice(0, end), 'utf8') > MAX_READ_BYTES) end -= 1
        content = content.slice(0, end)
        truncated = true
      }
      return textResult(JSON.stringify({
        path: rel,
        size: stat.size,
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
      'Create, overwrite, or append to a UTF-8 text file inside your local workspace directory. ' +
      'Parent directories are created automatically. Maximum 48 KiB per call; use append: true to add more.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside the workspace.' },
        content: { type: 'string', description: 'UTF-8 text content to write (max 48 KiB per call).' },
        append: { type: 'boolean', description: 'Append instead of overwriting (default false).' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { path?: unknown, content?: unknown, append?: unknown }
      if (typeof input.content !== 'string') throw new Error('content must be a string')
      const bytes = Buffer.byteLength(input.content, 'utf8')
      if (bytes > MAX_WRITE_BYTES) {
        throw new Error(`content exceeds ${MAX_WRITE_BYTES} bytes (${bytes}); split it with append: true`)
      }
      const append = input.append === true
      const { realRoot, target, rel } = resolveWorkspacePath(rootDir, String(input.path ?? ''))
      if (rel === '.') throw new Error('path must name a file, not the workspace root')
      if (existsSync(target) && statSync(target).isDirectory()) {
        throw new Error(`Cannot overwrite directory: ${rel}`)
      }
      const parent = dirname(target)
      if (!isInsideRoot(realRoot, parent)) throw new Error('path escapes the workspace directory')
      mkdirSync(parent, { recursive: true })
      // Re-check after mkdir in case an ancestor changed concurrently.
      if (!isInsideRoot(realRoot, realpathSync(parent))) {
        throw new Error('path escapes the workspace directory')
      }
      if (append) {
        appendFileSync(target, input.content, { encoding: 'utf8', mode: 0o644 })
      } else {
        const temporary = join(parent, `.write-${randomUUID()}.tmp`)
        writeFileSync(temporary, input.content, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
        renameSync(temporary, target)
      }
      const size = statSync(target).size
      return textResult(JSON.stringify({ path: rel, bytes_written: bytes, size, mode: append ? 'append' : 'write' }))
    },
  }

  return [listFiles, readFile, writeFile]
}
