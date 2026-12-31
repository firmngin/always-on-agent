/**
 * node:http <-> Request/Response bridge around the Worker's `fetch`.
 *
 * The Worker never knows it is not on Cloudflare: this file builds a real
 * `Request` from the node request (a streaming body, so `readBoundedRequestBody`
 * still bounds what it reads), calls the Worker's default export as
 * `worker.fetch(request, env, ctx)` with a fake `ExecutionContext` whose
 * `waitUntil` is a tracked-task set, and writes the returned `Response` back as
 * the node response.
 *
 * Responses are piped chunk by chunk on one path for every content type — there
 * is deliberately no buffered variant, because the wake route streams
 * `application/x-ndjson` events while the turn runs (src/index.ts:1628) and an
 * SSE or event-stream response must reach the client at enqueue time.
 * `flushHeaders()` runs before the first read, so headers (including the stream's
 * content type) are on the wire before the body starts.
 */

import { once } from 'node:events'
import { createServer as createNodeServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { UiHandler } from './ui.ts'

/** The Worker's default export, structurally. */
export interface WorkerLike {
  fetch(request: Request, env: unknown, ctx: ExecutionContextLike): Promise<Response>
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException(): void
}

export interface SelfHostServer {
  readonly server: Server
  /** Binds and resolves with the port actually used (so 0 picks a free one). */
  listen(port: number, host?: string): Promise<number>
  /** Pending `ctx.waitUntil` tasks. */
  pendingTasks(): number
  /**
   * Stops accepting, drains tracked tasks and in-flight responses for at most
   * `timeoutMs`, then closes whatever is left. Resolves; the caller exits.
   */
  shutdown(timeoutMs?: number): Promise<void>
}

export const SHUTDOWN_TIMEOUT_MS = 30_000
/** Hop-by-hop headers belong to node's own framing, not to the Worker's response. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding'])

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

export function createServer(input: {
  worker: WorkerLike
  env: unknown
  log?: (line: string) => void
  /** Optional front-of-Worker handler (the bundled chat UI). */
  ui?: UiHandler
}): SelfHostServer {
  const log = input.log ?? (() => {})
  const tasks = new Set<Promise<unknown>>()

  const ctx: ExecutionContextLike = {
    waitUntil(promise) {
      const task = Promise.resolve(promise)
      tasks.add(task)
      void task
        .catch((error) => {
          log(`waitUntil task failed: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          tasks.delete(task)
        })
    },
    // Nothing to pass through to: node has no fallback fetch handler.
    passThroughOnException() {},
  }

  const server = createNodeServer((request, response) => {
    void handle(request, response)
  })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (input.ui) {
      try {
        if (await input.ui(request, response)) return
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        log(`ui request failed: ${request.method} ${request.url} ${reason}`)
        if (!response.headersSent) {
          response.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ error: 'INTERNAL_ERROR', message: 'Internal server error' }))
        } else if (!response.writableEnded) {
          response.destroy()
        }
        return
      }
    }
    const controller = new AbortController()
    // `writableEnded` is true once *we* ended it, so this only aborts a client
    // that vanished mid-stream (which the wake route uses to stop the turn).
    response.on('close', () => {
      if (!response.writableEnded) controller.abort(new Error('client disconnected'))
    })
    try {
      const bridged = toRequest(request, controller.signal)
      const workerResponse = await input.worker.fetch(bridged, input.env, ctx)
      await writeResponse(workerResponse, response)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      log(`request failed: ${request.method} ${request.url} ${reason}`)
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: false, error: 'INTERNAL_ERROR' }))
      } else {
        response.destroy()
      }
    }
  }

  async function shutdown(timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs
    const stopped = new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
    // Idle keep-alive sockets would otherwise hold `close()` for the full timeout.
    server.closeIdleConnections()
    while (tasks.size) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        log(`shutdown: ${tasks.size} tracked task(s) unfinished at the deadline`)
        break
      }
      await Promise.race([Promise.allSettled([...tasks]), delay(remaining)])
    }
    await Promise.race([stopped, delay(Math.max(0, deadline - Date.now()))])
    // Streaming responses hold their socket; after the drain window they end here.
    server.closeAllConnections()
  }

  return {
    server,
    listen(port, host = '127.0.0.1') {
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          const address = server.address()
          resolve(typeof address === 'object' && address ? address.port : port)
        })
      })
    },
    pendingTasks() {
      return tasks.size
    },
    shutdown,
  }
}

/**
 * A real global `Request`: streaming body, real Headers, and an abort signal
 * wired to a client disconnect. Bodies are only attached to methods that can
 * carry one — undici rejects a GET with a body.
 */
export function toRequest(request: IncomingMessage, signal: AbortSignal): Request {
  const method = (request.method || 'GET').toUpperCase()
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const entry of value) headers.append(name, entry)
    else headers.set(name, value)
  }
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    signal,
    ...(method === 'GET' || method === 'HEAD'
      ? {}
      : { body: Readable.toWeb(request) as ReadableStream<Uint8Array>, duplex: 'half' }),
  }
  return new Request(new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`), init)
}

/** Writes one Response to the node response, chunk by chunk, never buffered. */
export async function writeResponse(workerResponse: Response, response: ServerResponse): Promise<void> {
  const headers: Record<string, string | string[]> = {}
  for (const [name, value] of workerResponse.headers) {
    if (HOP_BY_HOP.has(name)) continue
    headers[name] = value
  }
  const cookies = workerResponse.headers.getSetCookie()
  if (cookies.length) headers['set-cookie'] = cookies

  response.writeHead(workerResponse.status, headers)
  // Nothing below may sit in a buffer: the first event chunk has to be on the
  // socket while the turn is still running.
  response.flushHeaders()
  if (String(workerResponse.headers.get('content-type') || '').includes('text/event-stream')) {
    response.socket?.setNoDelay(true)
  }

  const body = workerResponse.body
  if (!body) {
    response.end()
    return
  }
  const reader = body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!response.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
        await Promise.race([once(response, 'drain'), once(response, 'close')])
        if (response.destroyed) break
      }
    }
  } finally {
    reader.releaseLock()
  }
  response.end()
}
