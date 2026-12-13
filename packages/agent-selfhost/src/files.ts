/**
 * The R2 surface this Worker uses, over a directory on disk.
 *
 * Read from `src/runtime/chat-storage.ts`, the only R2 consumer:
 *
 *   bucket.put(path, bytes)                    chat-storage.ts:124
 *   bucket.get(path) -> { size, arrayBuffer, body.cancel }   :127-135
 *   bucket.delete(path)                        :112  (one key)
 *   bucket.delete(page.objects.map(o => o.key)) :176 (array of keys)
 *   bucket.list({ prefix, limit }) -> { objects, truncated }  :175
 *
 * `path` is the Worker's own object key, `chat/<workspace>/<agent>/<conversation>/<msg|file>:<uuid>`
 * (chat-storage.ts:169), so bytes land at:
 *
 *   <dataDir>/files/chat/<workspace>/<agent>/<conversation>/<key>
 *
 * i.e. the scoped `<workspace>/<conversation>` layout the Worker already builds,
 * with the agent segment it also scopes by. Keys are never interpreted: every
 * segment must match the allowlist below, so `..`, an absolute path, a backslash
 * or a control character is refused instead of resolved.
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface R2StoredObject {
  key: string
  size: number
  uploaded: string
}

export interface R2ObjectBody extends R2StoredObject {
  arrayBuffer(): Promise<ArrayBuffer>
  /** R2-shaped reader handle; the Worker only ever cancels it (chat-storage.ts:132). */
  body: ReadableStream<Uint8Array>
}

export interface R2ListPage {
  objects: R2StoredObject[]
  truncated: boolean
}

export interface R2BucketLike {
  put(key: string, value: Uint8Array | ArrayBuffer): Promise<R2StoredObject>
  get(key: string): Promise<R2ObjectBody | null>
  delete(key: string | string[]): Promise<void>
  list(options?: { prefix?: string; limit?: number }): Promise<R2ListPage>
}

/** Keys and their segments are `[A-Za-z0-9._:-]`; the Worker's own keys fit. */
const SEGMENT = /^[A-Za-z0-9._:-]{1,200}$/
const DEFAULT_LIST_LIMIT = 1000

function reject(key: string, reason: string): never {
  throw new Error(`files: refusing key ${JSON.stringify(key)}: ${reason}`)
}

/** Every stored key, segment by segment. Anything unexpected fails closed. */
export function safeObjectKey(key: unknown): string {
  if (typeof key !== 'string' || key.length === 0) reject(String(key), 'not a non-empty string')
  const segments = key.split('/')
  for (const segment of segments) {
    if (segment === '.' || segment === '..') reject(key, 'path traversal')
    if (!SEGMENT.test(segment)) reject(key, `segment ${JSON.stringify(segment)} is not [A-Za-z0-9._:-]`)
  }
  return segments.join('/')
}

/** A list prefix is the directory path of a key: its trailing `/` is allowed. */
function safePrefix(prefix: unknown): string {
  if (typeof prefix !== 'string' || prefix.length === 0 || prefix === '/') reject(String(prefix), 'not a non-empty prefix')
  const trimmed = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  safeObjectKey(trimmed)
  return prefix
}

export function createFilesBucket(root: string): R2BucketLike {
  const filesRoot = join(root, 'files')

  function absolute(key: string): string {
    return join(filesRoot, ...safeObjectKey(key).split('/'))
  }

  return {
    async put(key, value) {
      const target = absolute(key)
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
      const stat = statSync(target)
      return { key, size: stat.size, uploaded: stat.mtime.toISOString() }
    },

    async get(key) {
      const target = absolute(key)
      let bytes: Buffer
      let stat
      try {
        stat = statSync(target)
        if (stat.isDirectory()) return null
        bytes = readFileSync(target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
      return {
        key,
        size: stat.size,
        uploaded: stat.mtime.toISOString(),
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
        },
        body: new Response(bytes).body as ReadableStream<Uint8Array>,
      }
    },

    async delete(key) {
      for (const one of Array.isArray(key) ? key : [key]) {
        rmSync(absolute(one), { force: true })
      }
    },

    async list(options = {}) {
      const prefix = options.prefix ? safePrefix(options.prefix) : ''
      const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || DEFAULT_LIST_LIMIT), 1), DEFAULT_LIST_LIMIT)
      const keys: string[] = []
      const start = prefix ? join(filesRoot, ...prefix.replace(/\/$/, '').split('/')) : filesRoot
      const pending = [start]
      while (pending.length) {
        const directory = pending.pop()!
        let entries
        try {
          entries = readdirSync(directory, { withFileTypes: true })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        for (const entry of entries) {
          const path = join(directory, entry.name)
          if (entry.isDirectory()) {
            pending.push(path)
            continue
          }
          const key = path.slice(filesRoot.length + 1).split('\\').join('/')
          if (key.startsWith(prefix)) keys.push(key)
        }
      }
      keys.sort()
      return {
        objects: keys.slice(0, limit).map((key) => {
          const stat = statSync(join(filesRoot, ...key.split('/')))
          return { key, size: stat.size, uploaded: stat.mtime.toISOString() }
        }),
        truncated: keys.length > limit,
      }
    },
  }
}
