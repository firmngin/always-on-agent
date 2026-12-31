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
const SERVED_PATHS = new Set(['/v1/wake', '/v1/steer', '/v1/schedules', '/v1/chat-storage', '/v1/enhance'])

/** Signed frames are local: the origin never leaves this process. */
const FRAME_ORIGIN = 'http://localhost'

const RECONNECT_BASE_MS = 500
const RECONNECT_MAX_MS = 30_000

/**
 * The backend pings every 25s and closes a socket that misses three pongs. The
 * runtime mirrors it from the other side: a socket that has heard nothing for
 * this long is a dead link — a laptop that slept, a NAT binding that expired —
 * and no `error` or `close` will ever arrive for it. Close it and dial again.
 */
export const SILENCE_TIMEOUT_MS = 90_000

/**
 * Backpressure on the socket: above HIGH_WATER the reader stops pulling from the
 * response stream, so a slow backend link pushes back on the turn itself, and it
 * resumes only after the socket drains to LOW_WATER — the gap keeps a full buffer
 * from flapping one frame at a time. `bufferedAmount` is bytes queued by the
 * socket implementation but not yet on the wire; a missing property counts as 0.
 */
export const SOCKET_HIGH_WATER_BYTES = 1024 * 1024
export const SOCKET_LOW_WATER_BYTES = 256 * 1024
const BACKPRESSURE_POLL_MS = 10

/**
 * Stream parts are coalesced for a short window so a turn's many tiny ndjson
 * events do not become one WebSocket frame each, and every frame carries at most
 * 64 KiB of raw bytes so one large tool result cannot monopolise the socket.
 */
export const COALESCE_FLUSH_BYTES = 16 * 1024
export const COALESCE_FLUSH_MS = 15
export const CHUNK_FRAME_MAX_BYTES = 64 * 1024

/** In-flight turns get this long to finish when the process stops. */
export const DRAIN_GRACE_MS = 30_000

/** The structural half of `WebSocket` this file uses, so a test can supply its own. */
export interface SocketLike {
  readonly readyState: number
  /** Bytes queued for the network, not yet sent (WHATWG WebSocket). */
  readonly bufferedAmount?: number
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
  /** Called on every `ready` frame with the backend's pairing payload. */
  onReady?: (frame: { deployment_id?: string, workspace_id?: string, server_time?: number }) => void
  /** Test seams: the socket factory, the reconnect jitter and the silence window. */
  connect?: (url: string, protocols: string[]) => SocketLike
  random?: () => number
  silenceTimeoutMs?: number
}

export interface Connector {
  /** Dials, and keeps dialing until `stop()`. */
  start(): void
  /**
   * Stops reconnecting and refuses new wakes, drains in-flight requests for up
   * to `graceMs`, then aborts what is left and closes the socket.
   */
  stop(graceMs?: number): Promise<void>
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
  let draining = false
  let attempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let silenceTimer: ReturnType<typeof setTimeout> | undefined
  /** Detaches the live socket (once) so a watchdog close does not reconnect twice. */
  let detach: (() => boolean) | null = null
  const inFlight = new Map<string, AbortController>()
  let drainWaiters: Array<() => void> = []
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

  /** One response stream's coalescing buffer and its serialized send chain. */

  interface OutboundStream {
    id: string
    signal: AbortSignal
    pending: Buffer[]
    pendingBytes: number
    timer: ReturnType<typeof setTimeout> | undefined
    /**
     * Flushes chain onto this so a timer flush and a size flush never overlap or
     * reorder bytes; the chain callback captures whatever is pending when it runs.
     */
    chain: Promise<void>
    discarded: boolean
  }

  /** A short timer tick that the request's signal can cut short. */
  function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve()
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      signal.addEventListener('abort', done, { once: true })
    })
  }

  /**
   * Waits for the socket's send buffer to drain: over HIGH_WATER, poll until it
   * reaches LOW_WATER. Returns false when the request was aborted or the socket
   * is gone, so the caller stops producing instead of spinning.
   */
  async function waitForBackpressure(signal: AbortSignal): Promise<boolean> {
    if (!signal.aborted && socket && socket.readyState === 1
      && (socket.bufferedAmount ?? 0) > SOCKET_HIGH_WATER_BYTES) {
      while (!signal.aborted && socket && socket.readyState === 1
        && (socket.bufferedAmount ?? 0) > SOCKET_LOW_WATER_BYTES) {
        await pause(BACKPRESSURE_POLL_MS, signal)
      }
    }
    return !signal.aborted && !!socket && socket.readyState === 1
  }

  function clearFlushTimer(state: OutboundStream): void {
    if (state.timer) clearTimeout(state.timer)
    state.timer = undefined
  }

  function discardStream(state: OutboundStream): void {
    state.discarded = true
    clearFlushTimer(state)
    state.pending = []
    state.pendingBytes = 0
  }

  function flushStream(state: OutboundStream): Promise<void> {
    clearFlushTimer(state)
    state.chain = state.chain.then(async () => {
      if (state.discarded || state.pendingBytes === 0) return
      // Capture now: bytes that arrive while this flush awaits backpressure stay
      // pending for the next flush in the chain, after these bytes are on the wire.
      const data = Buffer.concat(state.pending)
      state.pending = []
      state.pendingBytes = 0
      for (let offset = 0; offset < data.length; offset += CHUNK_FRAME_MAX_BYTES) {
        if (!(await waitForBackpressure(state.signal))) return
        if (state.discarded || state.signal.aborted) return
        send({
          type: 'chunk',
          id: state.id,
          data: data.subarray(offset, offset + CHUNK_FRAME_MAX_BYTES).toString('base64'),
        })
      }
    })
    return state.chain
  }

  /**
   * Buffers one part. A full buffer returns its flush for the read loop to await:
   * that flush may be waiting for the socket to drain, and reading on meanwhile
   * would only move the backlog from the socket into `pending`.
   */
  function pushStreamPart(state: OutboundStream, value: Uint8Array): Promise<void> | undefined {
    if (state.discarded || value.byteLength === 0) return
    state.pending.push(Buffer.from(value))
    state.pendingBytes += value.byteLength
    if (state.pendingBytes >= COALESCE_FLUSH_BYTES) return flushStream(state)
    if (!state.timer) {
      // The timer flush can send while `reader.read()` is still pending: it goes
      // through the same chain, so it cannot overtake any queued size flush.
      state.timer = setTimeout(() => {
        state.timer = undefined
        void flushStream(state)
      }, COALESCE_FLUSH_MS)
      state.timer.unref?.()
    }
  }

  function notifyDrainWaiters(): void {
    if (inFlight.size > 0) return
    const waiters = drainWaiters
    drainWaiters = []
    for (const wake of waiters) wake()
  }

  async function handleRequest(frame: any): Promise<void> {
    const id = String(frame?.id || '')
    if (!id) return
    const path = String(frame?.path || '')
    // A draining process refuses new turns but keeps steer, schedule pushes and
    // chat-storage answered: a turn still finishing may need its steer.
    if (draining && path === '/v1/wake') return sendFailure(id, 'runtime draining')
    if (!SERVED_PATHS.has(path)) return sendFailure(id, 'unsupported path')
    const method = String(frame?.method || 'POST').toUpperCase()
    const controller = new AbortController()
    inFlight.set(id, controller)
    const state: OutboundStream = {
      id,
      signal: controller.signal,
      pending: [],
      pendingBytes: 0,
      timer: undefined,
      chain: Promise.resolve(),
      discarded: false,
    }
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
        // An aborted request cancels the body so a pending read resolves instead
        // of hanging the handler on a stream that will never end.
        const cancel = () => { void reader.cancel().catch(() => {}) }
        if (controller.signal.aborted) cancel()
        else controller.signal.addEventListener('abort', cancel, { once: true })
        try {
          while (true) {
            // Pull the next part only when the socket can take it: the stream's
            // producer is what must slow down, not this process's memory.
            if (!(await waitForBackpressure(controller.signal))) break
            const part = await reader.read()
            if (part.done) break
            if (controller.signal.aborted) break
            await pushStreamPart(state, part.value)
          }
        } finally {
          controller.signal.removeEventListener('abort', cancel)
          reader.releaseLock()
        }
        if (controller.signal.aborted) {
          discardStream(state)
          await state.chain
          return
        }
        // Every pending byte leaves before `end`, in order.
        await flushStream(state)
      }
      if (controller.signal.aborted) return
      send({ type: 'end', id })
    } catch (error) {
      if (controller.signal.aborted) {
        discardStream(state)
        await state.chain
        return
      }
      await flushStream(state)
      sendFailure(id, message(error))
    } finally {
      clearFlushTimer(state)
      inFlight.delete(id)
      notifyDrainWaiters()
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
    notifyDrainWaiters()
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

  /**
   * The watchdog: any frame from the backend, including the ping it sends every
   * 25s, proves the link is alive. A silent socket is closed so its `close`
   * handler reconnects — an `error` event is not guaranteed on a half-open link.
   */
  function armSilenceWatchdog(): void {
    if (silenceTimer) clearTimeout(silenceTimer)
    silenceTimer = setTimeout(() => {
      silenceTimer = undefined
      const dead = socket
      detach?.()
      socket = null
      ready = false
      abortInFlight()
      try {
        dead?.close(4000, 'silent for too long')
      } catch {
        // Already gone: the reconnect path still runs below.
      }
      scheduleReconnect()
    }, options.silenceTimeoutMs ?? SILENCE_TIMEOUT_MS)
    silenceTimer.unref?.()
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
    // undici's WebSocket (Node 22 global) emits `error` and NO `close` when the
    // handshake itself fails — a refused dial, a DNS hiccup, TLS before the
    // network is up after a sleep. Reconnect from `error` too, guarded so an
    // `error` followed by `close` dials once. This socket is the connection the
    // backend marks `connected`, so missing it leaves the runtime unreachable
    // until the process is restarted.
    let finished = false
    detach = () => {
      if (finished) return false
      finished = true
      if (silenceTimer) clearTimeout(silenceTimer)
      silenceTimer = undefined
      if (socket === opened) socket = null
      ready = false
      abortInFlight()
      return true
    }
    opened.addEventListener('open', () => {
      ready = false
      armSilenceWatchdog()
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
      armSilenceWatchdog()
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
        try {
          options.onReady?.({ deployment_id: frame.deployment_id, workspace_id: frame.workspace_id, server_time: frame.server_time })
        } catch {
          // A pairing observer must never break the socket.
        }
        return
      }
      if (frame?.type === 'ping') return send({ type: 'pong' })
      if (frame?.type === 'request') return queueRequest(frame)
    })
    opened.addEventListener('error', () => {
      if (!detach?.()) return
      scheduleReconnect()
    })
    opened.addEventListener('close', () => {
      const wasReady = ready
      if (!detach?.()) return
      if (wasReady) options.log('runtime connection to backend dropped')
      scheduleReconnect()
    })
  }

  return {
    start() {
      if (stopped) return
      dial()
    },
    async stop(graceMs = DRAIN_GRACE_MS) {
      // `stopped` is set before the drain so a drop during it never dials again.
      stopped = true
      draining = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      if (silenceTimer) clearTimeout(silenceTimer)
      silenceTimer = undefined
      const deadline = Date.now() + Math.max(0, graceMs)
      while (inFlight.size > 0) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await new Promise<void>((resolve) => {
          const waiter = () => {
            clearTimeout(timer)
            resolve()
          }
          drainWaiters.push(waiter)
          // Ref'd on purpose: stop() promised to wait the grace window, and the
          // deadline timer may be the only thing holding the process open.
          const timer = setTimeout(() => {
            drainWaiters = drainWaiters.filter((entry) => entry !== waiter)
            resolve()
          }, remaining)
        })
      }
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
