/**
 * A stand-in for the backend's runtime socket.
 *
 * The real backend (`services/data_agent_runtime_hub.go`) speaks this protocol;
 * this file is the same protocol from the runtime's side of the wire, so a test
 * or the parity harness can send a signed request and read what came back without
 * running the Go service. `ws` is already in the tree (it is a dependency of the
 * provider SDK) and is used here as the *server*; the runtime under test dials
 * with Node's own global WebSocket.
 */

import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'

interface Pending {
  chunks: Buffer[]
  /** What the runtime said before the stream ended, so a timeout names a cause. */
  seen: string[]
  /** The status line frame, once it arrives. */
  status: number
  settle(): void
  fail(error: Error): void
}

export interface FakeBackendRequest {
  status: number
  body: string
}

export interface FakeBackend {
  /** `http://127.0.0.1:<port>` — what `createConnector({ apiUrl })` dials. */
  url: string
  /** Sockets opened since start, so a reconnect is observable. */
  connections: number
  /** `Sec-WebSocket-Protocol` as offered on each connection. */
  offered: string[]
  /** Every frame the runtime sent, in order, across reconnects. */
  frames: Array<Record<string, unknown>>
  /** The pairing frame of the newest connection. */
  hello: Record<string, unknown> | null
  /** Waits until a runtime is connected and has said hello. */
  waitForRuntime(timeoutMs?: number): Promise<void>
  /**
   * Sends one request frame and resolves with the status and body the runtime
   * streamed back. Rejects when the runtime refuses or the stream is cut.
   */
  request(path: string, body: string, headers: Record<string, string>, timeoutMs?: number): Promise<FakeBackendRequest>
  /** Sends a control frame (a liveness ping) to the newest socket. */
  send(frame: Record<string, unknown>): void
  /** Drops the socket from the backend side, as a network failure would. */
  drop(): void
  close(): Promise<void>
}

export async function startFakeBackend(): Promise<FakeBackend> {
  const sockets: WebSocket[] = []
  const pending = new Map<string, Pending>()
  const frames: Array<Record<string, unknown>> = []
  const offered: string[] = []
  let helloed = false
  let hello: Record<string, unknown> | null = null

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  wss.on('connection', (socket, request) => {
    sockets.push(socket)
    offered.push(String(request.headers['sec-websocket-protocol'] || ''))
    socket.on('message', (raw: Buffer) => {
      let frame: any
      try {
        frame = JSON.parse(String(raw))
      } catch {
        return
      }
      frames.push(frame)
      if (frame?.type === 'hello') {
        helloed = true
        hello = frame
        // The real backend answers with its pairing result; the runtime only
        // needs the acknowledgement to consider itself ready.
        socket.send(JSON.stringify({ type: 'ready', deployment_id: 'parity', server_time: Date.now() }))
        return
      }
      if (frame?.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong' }))
        return
      }
      const entry = frame?.id ? pending.get(frame.id) : undefined
      if (!entry) return
      entry.seen.push(frame.type === 'response' ? `response ${frame.status}` : frame.type)
      if (frame.type === 'response') entry.status = Number(frame.status || 0)
      // The header frame opens the stream; only the terminator closes it. Anything
      // else keeping its entry is what lets the body arrive at all.
      if (frame.type === 'chunk') {
        entry.chunks.push(Buffer.from(String(frame.data || ''), 'base64'))
        return
      }
      if (frame.type === 'response') return
      pending.delete(frame.id)
      if (frame.type === 'end') entry.settle()
      else if (frame.type === 'failure') entry.fail(new Error(`runtime refused the request: ${frame.message}`))
    })
    socket.on('close', () => {
      helloed = false
      for (const [id, entry] of pending) {
        pending.delete(id)
        entry.fail(new Error('runtime connection closed'))
      }
    })
  })
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const backend: FakeBackend = {
    url: `http://127.0.0.1:${port}`,
    get connections() {
      return sockets.length
    },
    offered,
    frames,
    get hello() {
      return hello
    },
    async waitForRuntime(timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (helloed && sockets.at(-1)?.readyState === 1) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error('the runtime never connected to the fake backend')
    },
    request(path, body, headers, timeoutMs = 30_000) {
      const socket = sockets.at(-1)
      if (!socket || socket.readyState !== 1) return Promise.reject(new Error('the runtime is not connected'))
      const id = crypto.randomUUID()
      return new Promise<FakeBackendRequest>((resolve, reject) => {
        const seen: string[] = []
        const entry: Pending = {
          chunks: [],
          seen,
          status: 0,
          settle() {
            clearTimeout(timer)
            resolve({ status: entry.status, body: Buffer.concat(entry.chunks).toString('utf8') })
          },
          fail(error) {
            clearTimeout(timer)
            reject(error)
          },
        }
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`request ${path} did not end within ${timeoutMs}ms (frames: ${seen.join(', ') || 'none'})`))
        }, timeoutMs)
        pending.set(id, entry)
        socket.send(JSON.stringify({
          type: 'request', id, method: 'POST', path, headers,
          body: Buffer.from(body).toString('base64'),
        }))
      })
    },
    send(frame) {
      const socket = sockets.at(-1)
      if (socket && socket.readyState === 1) socket.send(JSON.stringify(frame))
    },
    drop() {
      sockets.at(-1)?.terminate()
    },
    async close() {
      for (const socket of sockets) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    },
  }
  return backend
}
