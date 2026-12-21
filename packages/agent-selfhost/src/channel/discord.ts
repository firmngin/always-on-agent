/**
 * Discord gateway adapter: the first direct chat-app transport.
 *
 * Outbound only — the bot opens the Discord gateway WebSocket (no public URL),
 * receives MESSAGE_CREATE dispatches and answers through Discord's REST API.
 * Everything the adapter needs (socket factory, fetch, gateway URL) is
 * injectable so the gateway protocol is testable without Discord.
 */

import type { ChannelInbound, ChannelIntakeResult } from './intake.ts'

/** GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT. */
export const GATEWAY_INTENTS = 1 | 512 | 4096 | 32768
export const DEFAULT_API_BASE = 'https://discord.com/api/v10'
export const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json'
export const DISCORD_MESSAGE_LIMIT = 2000

const RECONNECT_MIN_MS = 500
const RECONNECT_MAX_MS = 30_000

/** The subset of the WHATWG WebSocket this adapter uses. */
export interface WebSocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  onmessage?: ((event: { data: unknown }) => void) | null
  onclose?: ((event: unknown) => void) | null
  onerror?: ((event: unknown) => void) | null
}

export type ChannelMessageHandler = (
  inbound: ChannelInbound,
) => Promise<ChannelIntakeResult | { text: string } | void>

export interface DiscordAdapterOptions {
  token: string
  onMessage: ChannelMessageHandler
  allowedChannelIds?: string[]
  apiBase?: string
  gatewayUrl?: string
  createSocket?: (url: string) => WebSocketLike
  fetchImpl?: typeof fetch
  log?: (line: string) => void
}

export interface DiscordAdapter {
  name: 'discord'
  start(): void
  stop(): void
}

/** Splits a reply into Discord-sized chunks (≤2000 chars), never cutting a surrogate pair. */
export function splitDiscordMessage(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    let end = limit
    if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end -= 1
    chunks.push(rest.slice(0, end))
    rest = rest.slice(end)
  }
  if (rest.length) chunks.push(rest)
  return chunks
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export function createDiscordAdapter(options: DiscordAdapterOptions): DiscordAdapter {
  const token = String(options.token || '').trim()
  const apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '')
  const gatewayUrl = options.gatewayUrl || DEFAULT_GATEWAY_URL
  const allowedChannelIds = options.allowedChannelIds?.length ? new Set(options.allowedChannelIds) : null
  const fetchImpl = options.fetchImpl ?? fetch
  const log = options.log
  // SAFETY: Node 22 ships a global WHATWG WebSocket; WebSocketLike only names the
  // members this adapter uses, so the cast narrows the runtime global to them.
  const createSocket = options.createSocket
    ?? ((url: string) => new (globalThis as unknown as { WebSocket: new (url: string) => WebSocketLike }).WebSocket(url))

  let stopped = false
  let socket: WebSocketLike | null = null
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let awaitingAck = false
  let seq: number | null = null
  let sessionId = ''
  let resumeGatewayUrl = ''
  let botId = ''
  let reconnectAttempt = 0

  function clearHeartbeat(): void {
    if (heartbeatTimer !== null) {
      clearTimeout(heartbeatTimer)
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    awaitingAck = false
  }

  function connectUrl(): string {
    const base = (resumeGatewayUrl || gatewayUrl).trim()
    if (base.includes('?')) return base
    return `${base.replace(/\/+$/, '')}/?v=10&encoding=json`
  }

  function sendFrame(frame: Record<string, unknown>): void {
    if (!socket) return
    try {
      socket.send(JSON.stringify(frame))
    } catch (error) {
      log?.(`discord: gateway send failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer) return
    const exponent = Math.min(reconnectAttempt, 6)
    const waitMs = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** exponent)
    reconnectAttempt += 1
    log?.(`discord: reconnecting in ${waitMs}ms`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, waitMs)
    reconnectTimer.unref?.()
  }

  function dropSocketAndReconnect(): void {
    const current = socket
    socket = null
    clearHeartbeat()
    if (current) {
      try {
        current.close(4000, 'reconnect')
      } catch {
        // Already closed.
      }
    }
    if (!stopped) scheduleReconnect()
  }

  function startHeartbeat(intervalMs: number): void {
    clearHeartbeat()
    const interval = Math.max(1, Math.floor(intervalMs))
    const beat = () => {
      if (stopped || !socket) return
      if (awaitingAck) {
        log?.('discord: heartbeat ACK missed, reconnecting')
        dropSocketAndReconnect()
        return
      }
      awaitingAck = true
      sendFrame({ op: 1, d: seq })
    }
    const jitter = Math.floor(interval * Math.random())
    heartbeatTimer = setTimeout(() => {
      beat()
      if (stopped || !socket) return
      heartbeatTimer = setInterval(beat, interval)
      heartbeatTimer.unref?.()
    }, jitter)
    heartbeatTimer.unref?.()
  }

  function identify(): void {
    sendFrame({
      op: 2,
      d: {
        token,
        intents: GATEWAY_INTENTS,
        properties: { os: 'node', browser: 'always-on-agent', device: 'always-on-agent' },
      },
    })
  }

  function resume(): void {
    sendFrame({ op: 6, d: { token, session_id: sessionId, seq } })
  }

  function handleDispatch(type: string, data: any): void {
    if (type === 'READY') {
      sessionId = String(data?.session_id || '')
      resumeGatewayUrl = String(data?.resume_gateway_url || '')
      botId = String(data?.user?.id || '')
      reconnectAttempt = 0
      log?.(`discord: ready as ${data?.user?.username || botId || 'bot'}`)
      return
    }
    if (type === 'RESUMED') {
      reconnectAttempt = 0
      log?.('discord: session resumed')
      return
    }
    if (type === 'MESSAGE_CREATE') {
      void handleMessage(data)
    }
  }

  function handleFrame(raw: string): void {
    let frame: any
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!frame || typeof frame !== 'object') return
    if (typeof frame.s === 'number') seq = frame.s
    switch (frame.op) {
      case 10: { // HELLO
        startHeartbeat(Number(frame.d?.heartbeat_interval) || 41_250)
        if (sessionId && resumeGatewayUrl) {
          resume()
        } else {
          sessionId = ''
          resumeGatewayUrl = ''
          identify()
        }
        return
      }
      case 11: // HEARTBEAT_ACK
        awaitingAck = false
        return
      case 1: // server-requested heartbeat
        awaitingAck = true
        sendFrame({ op: 1, d: seq })
        return
      case 7: // RECONNECT
        dropSocketAndReconnect()
        return
      case 9: // INVALID_SESSION: a fresh IDENTIFY, never a stale RESUME
        sessionId = ''
        resumeGatewayUrl = ''
        dropSocketAndReconnect()
        return
      case 0: // DISPATCH
        handleDispatch(String(frame.t || ''), frame.d)
        return
      default:
        return
    }
  }

  function connect(): void {
    if (stopped) return
    clearHeartbeat()
    let ws: WebSocketLike
    try {
      ws = createSocket(connectUrl())
    } catch (error) {
      log?.(`discord: gateway connect failed: ${error instanceof Error ? error.message : String(error)}`)
      scheduleReconnect()
      return
    }
    socket = ws
    ws.onmessage = (event) => {
      if (socket !== ws) return
      const data = typeof event?.data === 'string' ? event.data : String(event?.data ?? '')
      handleFrame(data)
    }
    ws.onclose = () => {
      if (socket !== ws) return
      socket = null
      clearHeartbeat()
      if (!stopped) scheduleReconnect()
    }
    ws.onerror = () => {
      // A real socket follows an error with close; onclose owns the reconnect.
    }
  }

  function authHeaders(): Record<string, string> {
    return {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
    }
  }

  function postTyping(channelId: string): void {
    void fetchImpl(`${apiBase}/channels/${channelId}/typing`, {
      method: 'POST',
      headers: authHeaders(),
    }).then(() => {}, () => {})
  }

  async function postChunk(channelId: string, messageId: string, content: string): Promise<void> {
    const url = `${apiBase}/channels/${channelId}/messages`
    const body = JSON.stringify({
      content,
      message_reference: { message_id: messageId, fail_if_not_exists: false },
    })
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response
      try {
        response = await fetchImpl(url, { method: 'POST', headers: authHeaders(), body })
      } catch (error) {
        log?.(`discord: send failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      if (response.status === 429 && attempt === 0) {
        const payload = await response.json().catch(() => ({})) as { retry_after?: number }
        const retryAfter = Number(payload?.retry_after)
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60_000) : 1000
        await delay(waitMs)
        continue
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        log?.(`discord: message send failed (${response.status})${text ? `: ${text.slice(0, 120)}` : ''}`)
      }
      return
    }
  }

  async function sendReply(channelId: string, messageId: string, text: string): Promise<void> {
    for (const chunk of splitDiscordMessage(text)) {
      await postChunk(channelId, messageId, chunk)
    }
  }

  async function handleMessage(message: any): Promise<void> {
    try {
      if (!message || typeof message !== 'object') return
      const author = message.author || {}
      if (author.bot === true) return
      if (botId && String(author.id || '') === botId) return
      const channelId = String(message.channel_id || '')
      const messageId = String(message.id || '')
      if (!channelId || !messageId) return
      const rawContent = typeof message.content === 'string' ? message.content : ''
      const isDirect = message.guild_id === undefined || message.guild_id === null || message.guild_id === ''
      const mentionsBot = botId !== '' && (
        (Array.isArray(message.mentions) && message.mentions.some((entry: any) => String(entry?.id || '') === botId)) ||
        rawContent.includes(`<@${botId}>`) ||
        rawContent.includes(`<@!${botId}>`)
      )
      const allowlisted = allowedChannelIds?.has(channelId) === true
      if (!isDirect && !mentionsBot && !allowlisted) return

      let text = rawContent
      if (botId) text = text.replace(new RegExp(`<@!?${botId}>`, 'g'), ' ')
      text = text.trim()
      if (!text) return

      // Best effort: show "typing…" while the model works.
      postTyping(channelId)
      const result = await options.onMessage({
        app: 'discord',
        channelId,
        messageId,
        ...(author.id !== undefined ? { userId: String(author.id) } : {}),
        ...(typeof author.username === 'string' ? { userName: author.username } : {}),
        text,
      })
      const reply = result && typeof result === 'object' && typeof (result as { text?: unknown }).text === 'string'
        ? (result as { text: string }).text
        : ''
      if (!reply.trim()) return
      await sendReply(channelId, messageId, reply)
    } catch (error) {
      log?.(`discord: message handling failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    name: 'discord',
    start(): void {
      if (!token) {
        log?.('discord: bot token missing, adapter not started')
        return
      }
      stopped = false
      connect()
    },
    stop(): void {
      stopped = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      clearHeartbeat()
      const current = socket
      socket = null
      if (current) {
        try {
          current.close(1000, 'shutdown')
        } catch {
          // Already closed.
        }
      }
    },
  }
}
