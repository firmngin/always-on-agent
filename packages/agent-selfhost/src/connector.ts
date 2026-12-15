/**
 * Outbound transport: the runtime dials the backend and is called over that one
 * connection instead of over the internet.
 *
 * Inbound mode needs a public HTTPS URL, which is the biggest piece of setup a
 * self-hosted operator has to get right: a tunnel, a domain, a certificate, and
 * a proxy that does not buffer the wake stream. Here the process opens one
 * WebSocket to `URL_SERVICES` — the same origin it already calls — and the
 * backend sends the requests it would have POSTed as frames tagged with a
 * request id. Nothing else changes: the frame carries the same method, path,
 * headers and body (including the backend's HMAC signature), and it is fed into
 * the *same* `worker.fetch` handler this process already serves. Signature
 * verification, the run journal, steering and every lane rule stay in the
 * handler, where they were.
 *
 * Wire protocol (v1, JSON text frames, bodies base64 so bytes survive):
 *
 *   runtime → backend   {type:'hello',   protocol:1, runtime_version, wake_secret, nonce}
 *   backend → runtime   {type:'ready',   deployment_id, workspace_id, server_time}
 *   backend → runtime   {type:'ping'}                      | runtime → {type:'pong'}
 *   backend → runtime   {type:'request', id, method, path, headers, body}
 *   runtime → backend   {type:'response',id, status, headers}
 *                     | {type:'chunk',   id, data}
 *                     | {type:'end',     id}
 *                     | {type:'failure', id, message}
 *
 * A drop loses the frames in flight, which is exactly the inbound case of a
 * stream cut: the backend's dispatch outbox retries the run, and the run
 * journal's fence decides what may execute again. Reconnecting does not resume
 * a request, it resumes the *connection*.
 */

import { isPlaceholderToken } from '../../worker-cf/src/runtime/endpoints.ts'
import { deriveWakeSigningKey } from '../../worker-cf/src/runtime/wake-auth.ts'
import { WORKER_VERSION } from '../../worker-cf/src/index.ts'
import type { ExecutionContextLike, WorkerLike } from './server.ts'

/** Where the backend accepts runtime sockets, beside the rest of the worker surface. */
export const CONNECT_PATH = '/api/v1/agent-runtime/worker/connect'
export const PROTOCOL_VERSION = 1
/**
 * The client's token travels as a WebSocket subprotocol, not a header: the
 * WHATWG WebSocket API has no way to set `Authorization`, and a token in the URL
 * would land in every access log. The backend selects the first entry and reads
 * the credential from the second, which is never echoed back.
 */
export const CONNECTOR_SUBPROTOCOL = 'firmngin-worker-v1'
export const TOKEN_SUBPROTOCOL_PREFIX = 'token.'

/**
 * The only paths a frame may carry. The socket is authenticated, but it is not a
 * general-purpose proxy into this process: the inbound surface is these four
 * routes and nothing else.
 */
const SERVED_PATHS = new Set(['/v1/wake', '/v1/steer', '/v1/schedules', '/v1/chat-storage'])

/** Signed frames are local: the origin never leaves this process. */
const FRAME_ORIGIN = 'http://localhost'

const RECONNECT_BASE_MS = 500
const RECONNECT_MAX_MS = 30_000

/** The structural half of `WebSocket` this file uses, so a test can supply its own. */
export interface SocketLike {
  readonly readyState: number
  addEventListener(type: string, listener: (event: any) => void): void
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface ConnectorOptions {
  /** The backend origin the process already talks to (`URL_SERVICES`). */
  apiUrl: string
  workerToken: string
  /** The Worker's `env` bindings, exactly what `worker.fetch` receives. */
  env: Record<string, unknown>
  worker: WorkerLike
  log: (line: string) => void
  /** Test seams: the socket factory and the reconnect jitter. */
  connect?: (url: string, protocols: string[]) => SocketLike
  random?: () => number
}

export interface Connector {
  /** Dials, and keeps dialing until `stop()`. */
  start(): void
  /** Stops reconnecting, aborts in-flight requests and closes the socket. */
  stop(): Promise<void>
  /** A socket is open and the backend has acknowledged this runtime. */
  readonly ready: boolean
}

/** `https://api.example.com` -> `wss://api.example.com/api/v1/agent-runtime/worker/connect`. */
export function connectorUrl(apiUrl: string): string {
  const url = new URL(apiUrl)
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${CONNECT_PATH}`
  url.search = ''
  url.hash = ''
  return url.toString()
}

/**
 * The key the backend signs with — the Worker's own rule, split out so the
 * connector cannot drift from the verifier: an explicit WAKE_SECRET wins,
 * otherwise the key is derived from WORKER_TOKEN.
 */
export async function connectorWakeSecret(env: Record<string, unknown>): Promise<string> {
  const explicit = String(env.WAKE_SECRET || '').trim()
  if (explicit && !isPlaceholderToken(explicit)) return explicit
  const token = String(env.WORKER_TOKEN || '').trim()
  return isPlaceholderToken(token) ? '' : deriveWakeSigningKey(token)
}

export function createConnector(options: ConnectorOptions): Connector {
  const random = options.random ?? Math.random
  // SAFETY: Node's global WebSocket is undici's, which implements exactly the
  // members SocketLike declares (readyState, addEventListener, send, close).
  const connect = options.connect ?? ((url: string, protocols: string[]) =>
    new WebSocket(url, protocols) as unknown as SocketLike)

  let socket: SocketLike | null = null
  let ready = false
  let stopped = false
  let attempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  const inFlight = new Map<string, AbortController>()
  // Requests are handled concurrently, exactly as the inbound listener handles
  // them: a wake streams for its whole turn, and the steer for that same run (or a
  // schedule push, or another agent's wake) must be answered meanwhile. Frames of
  // different requests interleave safely — every frame carries its request id and
  // `send` writes one whole frame at a time.

  const ctx: ExecutionContextLike = {
    waitUntil(promise) {
      void Promise.resolve(promise).catch((error) => {
        options.log(`waitUntil task failed: ${message(error)}`)
      })
    },
    passThroughOnException() {},
  }

  function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  function send(frame: Record<string, unknown>): void {
    if (!socket || socket.readyState !== 1) return
    try {
      socket.send(JSON.stringify(frame))
    } catch (error) {
      options.log(`socket send failed: ${message(error)}`)
    }
  }

  function sendFailure(id: string, text: string): void {
    send({ type: 'failure', id, message: text.slice(0, 300) })
  }

  async function handleRequest(frame: any): Promise<void> {
    const id = String(frame?.id || '')
    if (!id) return
    const path = String(frame?.path || '')
    if (!SERVED_PATHS.has(path)) return sendFailure(id, 'unsupported path')
    const method = String(frame?.method || 'POST').toUpperCase()
    const controller = new AbortController()
    inFlight.set(id, controller)
    try {
      const headers = new Headers()
      for (const [name, value] of Object.entries(frame?.headers || {})) {
        if (typeof value === 'string') headers.set(name, value)
      }
      const body = typeof frame?.body === 'string' && frame.body ? Buffer.from(frame.body, 'base64') : undefined
      const init: RequestInit = { method, headers, signal: controller.signal }
      // undici refuses a body on GET/HEAD; the inbound routes are all POST, so a
      // bodiless GET can only be a health probe.
      if (method !== 'GET' && method !== 'HEAD') init.body = body ?? new Uint8Array(0)
      const response = await options.worker.fetch(new Request(new URL(path, FRAME_ORIGIN), init), options.env, ctx)
      send({
        type: 'response',
        id,
        status: response.status,
        // Only the content type is needed downstream: everything else the
        // backend reads comes from the stream framing it already validates.
        headers: { 'content-type': response.headers.get('content-type') || '' },
      })
      if (response.body) {
        const reader = response.body.getReader()
        try {
          while (true) {
            const part = await reader.read()
            if (part.done) break
            if (controller.signal.aborted) break
            send({ type: 'chunk', id, data: Buffer.from(part.value).toString('base64') })
          }
        } finally {
          reader.releaseLock()
        }
      }
      if (controller.signal.aborted) return
      send({ type: 'end', id })
    } catch (error) {
      sendFailure(id, message(error))
    } finally {
      inFlight.delete(id)
    }
  }

  function queueRequest(frame: any): void {
    void handleRequest(frame).catch((error) => {
      options.log(`request handling failed: ${message(error)}`)
    })
  }

  function abortInFlight(): void {
    for (const controller of inFlight.values()) controller.abort(new Error('runtime socket closed'))
    inFlight.clear()
  }

  function scheduleReconnect(): void {
    if (stopped) return
    const backoff = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempt, 6))
    // Jitter keeps a backend restart from bringing every runtime back at once.
    const delay = Math.max(RECONNECT_BASE_MS, Math.round(backoff * (0.5 + random() * 0.5)))
    attempt += 1
    options.log(`runtime connection closed, reconnecting in ${delay}ms`)
    reconnectTimer = setTimeout(dial, delay)
    reconnectTimer.unref?.()
  }

  function dial(): void {
    if (stopped) return
    let url: string
    try {
      url = connectorUrl(options.apiUrl)
    } catch {
      options.log(`cannot dial: URL_SERVICES is not a URL`)
      return
    }
    let opened: SocketLike
    try {
      opened = connect(url, [CONNECTOR_SUBPROTOCOL, TOKEN_SUBPROTOCOL_PREFIX + options.workerToken])
    } catch (error) {
      options.log(`connect failed: ${message(error)}`)
      scheduleReconnect()
      return
    }
    socket = opened
    opened.addEventListener('open', () => {
      void (async () => {
        send({
          type: 'hello',
          protocol: PROTOCOL_VERSION,
          runtime_version: WORKER_VERSION,
          wake_secret: await connectorWakeSecret(options.env),
          nonce: crypto.randomUUID(),
        })
        options.log('runtime connected to backend (outbound)')
      })().catch((error) => options.log(`hello failed: ${message(error)}`))
    })
    opened.addEventListener('message', (event: any) => {
      let frame: any
      try {
        frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        return
      }
      if (frame?.type === 'ready') {
        ready = true
        attempt = 0
        options.log(`runtime paired over the socket (deployment ${String(frame.deployment_id || '')})`)
        return
      }
      if (frame?.type === 'ping') return send({ type: 'pong' })
      if (frame?.type === 'request') return queueRequest(frame)
    })
    opened.addEventListener('error', () => {
      // A close event always follows; the reason is logged there.
    })
    opened.addEventListener('close', () => {
      const wasReady = ready
      ready = false
      socket = null
      abortInFlight()
      if (wasReady) options.log('runtime connection to backend dropped')
      scheduleReconnect()
    })
  }

  return {
    start() {
      if (stopped) return
      dial()
    },
    async stop() {
      stopped = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      abortInFlight()
      const closing = socket
      socket = null
      ready = false
      if (!closing) return
      await new Promise<void>((resolve) => {
        const done = () => resolve()
        closing.addEventListener('close', done)
        try {
          closing.close(1000, 'runtime shutting down')
        } catch {
          resolve()
        }
        const timer = setTimeout(resolve, 1_000)
        timer.unref?.()
      })
    },
    get ready() {
      return ready
    },
  }
}
