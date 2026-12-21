/**
 * Discord gateway adapter against a fake socket + fake fetch: no Discord, no
 * network. Covers HELLO/IDENTIFY, replies with message_reference, DM and
 * mention rules, 2000-char splitting, 429 retry, resume/reconnect and the
 * heartbeat ACK watchdog.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDiscordAdapter, GATEWAY_INTENTS, splitDiscordMessage, type WebSocketLike } from '../src/channel/discord.ts'
import type { ChannelInbound } from '../src/channel/intake.ts'

const TOKEN = 'discord-test-token'
const BOT_ID = '900000000000000001'
const BASE = 'https://discord.test/api/v10'
const GATEWAY = 'wss://gateway.test/?v=10&encoding=json'

class FakeSocket implements WebSocketLike {
  readonly sent: Array<Record<string, any>> = []
  closed = false
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.onclose?.({ code: 1000 })
  }

  /** A frame from Discord to the bot. */
  deliver(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  serverClose(): void {
    this.closed = true
    this.onclose?.({ code: 1006 })
  }
}

interface FakeCall {
  url: string
  method: string
  body: any
  headers: Record<string, string>
}

function fakeFetch() {
  const calls: FakeCall[] = []
  let responder: ((call: FakeCall) => Response | undefined) | undefined
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    const call: FakeCall = {
      url,
      method: String(init?.method || 'GET').toUpperCase(),
      body,
      headers: (init?.headers || {}) as Record<string, string>,
    }
    calls.push(call)
    const custom = responder?.(call)
    if (custom) return custom
    return new Response(JSON.stringify({ id: `sent-${calls.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return {
    calls,
    fetchImpl,
    setResponder(fn: (call: FakeCall) => Response | undefined) { responder = fn },
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail('timed out waiting for condition')
}

function settle(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function setup(options: {
  allowedChannelIds?: string[]
  onMessage?: (inbound: ChannelInbound) => Promise<{ text: string } | void>
} = {}) {
  const sockets: FakeSocket[] = []
  const fetchMock = fakeFetch()
  const received: ChannelInbound[] = []
  let replies = 0
  const adapter = createDiscordAdapter({
    token: TOKEN,
    apiBase: BASE,
    gatewayUrl: GATEWAY,
    allowedChannelIds: options.allowedChannelIds,
    createSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    fetchImpl: fetchMock.fetchImpl,
    onMessage: async (inbound) => {
      received.push(inbound)
      if (options.onMessage) return await options.onMessage(inbound)
      replies += 1
      return { text: `reply ${replies}` }
    },
  })
  return { adapter, sockets, fetchMock, received }
}

/** Standard handshake: HELLO then READY (with session id + resume gateway). */
function ready(socket: FakeSocket, options: { heartbeatInterval?: number, resumeUrl?: string } = {}): void {
  socket.deliver({ op: 10, d: { heartbeat_interval: options.heartbeatInterval ?? 45_000 } })
  socket.deliver({
    op: 0,
    s: 1,
    t: 'READY',
    d: {
      session_id: 'session-1',
      resume_gateway_url: options.resumeUrl ?? 'wss://resume.test',
      user: { id: BOT_ID, username: 'asisten-bot' },
    },
  })
}

function messageCreate(overrides: Record<string, any> = {}): Record<string, unknown> {
  return {
    op: 0,
    s: 2,
    t: 'MESSAGE_CREATE',
    d: {
      id: 'message-1',
      channel_id: 'channel-1',
      guild_id: 'guild-1',
      content: '<@900000000000000001> hello there',
      author: { id: 'user-1', username: 'alice', bot: false },
      mentions: [{ id: BOT_ID, username: 'asisten-bot' }],
      ...overrides,
    },
  }
}

function messagePosts(calls: FakeCall[]): FakeCall[] {
  return calls.filter((call) => call.url.endsWith('/messages'))
}

test('HELLO answers with IDENTIFY carrying the required intents', (t) => {
  const { adapter, sockets } = setup()
  t.after(() => adapter.stop())
  adapter.start()
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].url, GATEWAY)

  sockets[0].deliver({ op: 10, d: { heartbeat_interval: 45_000 } })
  const identify = sockets[0].sent.find((frame) => frame.op === 2)
  assert.ok(identify, 'IDENTIFY was sent after HELLO')
  assert.equal(identify.d.token, TOKEN)
  assert.equal(identify.d.intents, GATEWAY_INTENTS)
  assert.equal(GATEWAY_INTENTS, 37377)
})

test('a mentioned guild message replies to the right channel with message_reference', async (t) => {
  const { adapter, sockets, fetchMock, received } = setup({
    onMessage: async () => ({ text: 'Hi Alice!' }),
  })
  t.after(() => adapter.stop())
  adapter.start()
  ready(sockets[0])
  sockets[0].deliver(messageCreate())

  await waitFor(() => messagePosts(fetchMock.calls).length === 1)
  assert.deepEqual(received, [{
    app: 'discord',
    channelId: 'channel-1',
    messageId: 'message-1',
    userId: 'user-1',
    userName: 'alice',
    text: 'hello there',
  }])
  const post = messagePosts(fetchMock.calls)[0]
  assert.equal(post.url, `${BASE}/channels/channel-1/messages`)
  assert.equal(post.method, 'POST')
  assert.equal(post.headers.Authorization, `Bot ${TOKEN}`)
  assert.deepEqual(post.body, {
    content: 'Hi Alice!',
    message_reference: { message_id: 'message-1', fail_if_not_exists: false },
  })
})

test('a DM is answered without a mention', async (t) => {
  const { adapter, sockets, fetchMock, received } = setup({
    onMessage: async () => ({ text: 'DM reply' }),
  })
  t.after(() => adapter.stop())
  adapter.start()
  ready(sockets[0])
  sockets[0].deliver(messageCreate({
    guild_id: undefined,
    content: 'just a DM',
    mentions: [],
  }))

  await waitFor(() => messagePosts(fetchMock.calls).length === 1)
  assert.equal(received.length, 1)
  assert.equal(received[0].text, 'just a DM')
  assert.equal(messagePosts(fetchMock.calls)[0].body.content, 'DM reply')
})

test('bot-authored, own-id and unmentioned guild messages are ignored', async (t) => {
  const { adapter, sockets, fetchMock, received } = setup()
  t.after(() => adapter.stop())
  adapter.start()
  ready(sockets[0])

  // Another bot.
  sockets[0].deliver(messageCreate({
    id: 'from-other-bot',
    author: { id: 'other-bot', username: 'spam', bot: true },
  }))
  // Its own message id (even if a gateway payload forgot the bot flag).
  sockets[0].deliver(messageCreate({
    id: 'from-self',
    author: { id: BOT_ID, username: 'asisten-bot', bot: false },
    content: 'echo',
  }))
  // A guild message that never mentions the bot (channel not allowlisted).
  sockets[0].deliver(messageCreate({
    id: 'unmentioned',
    content: 'talking to a human',
    mentions: [],
  }))
  // A mention markup without the mentions array still counts, but this one is empty after stripping.
  sockets[0].deliver(messageCreate({
    id: 'empty-mention',
    content: `<@!${BOT_ID}>   `,
    mentions: [],
  }))

  await settle(60)
  assert.deepEqual(received, [], 'no ignored message reached onMessage')
  assert.equal(messagePosts(fetchMock.calls).length, 0, 'no reply was posted')
})

test('an allowlisted channel responds without a mention', async (t) => {
  const { adapter, sockets, fetchMock, received } = setup({ allowedChannelIds: ['allowed-chan'] })
  t.after(() => adapter.stop())
  adapter.start()
  ready(sockets[0])
  sockets[0].deliver(messageCreate({
    id: 'allow-1',
    channel_id: 'allowed-chan',
    content: 'no mention here',
    mentions: [],
  }))

  await waitFor(() => messagePosts(fetchMock.calls).length === 1)
  assert.equal(received.length, 1)
  assert.equal(received[0].channelId, 'allowed-chan')
  assert.equal(received[0].text, 'no mention here')
})

test('a reply longer than 2000 chars is split into <=2000-char chunks', async (t) => {
  const long = 'a'.repeat(4500)
  const { adapter, sockets, fetchMock } = setup({ onMessage: async () => ({ text: long }) })
  t.after(() => adapter.stop())
  adapter.start()
  ready(sockets[0])
  sockets[0].deliver(messageCreate())

  await waitFor(() => messagePosts(fetchMock.calls).length === 3)
  const posts = messagePosts(fetchMock.calls)
  assert.deepEqual(posts.map((post) => post.body.content.length), [2000, 2000, 500])
  assert.equal(posts.map((post) => post.body.content).join(''), long)
  for (const post of posts) {
    assert.equal(post.url, `${BASE}/channels/channel-1/messages`)
  }
  assert.deepEqual(splitDiscordMessage('short'), ['short'])
  assert.deepEqual(splitDiscordMessage('😀'.repeat(1001)).map((chunk) => chunk.length), [2000, 2])
})

test('a 429 answer waits retry_after and retries the chunk once', async (t) => {
  const { adapter, sockets, fetchMock } = setup({ onMessage: async () => ({ text: 'rate limited reply' }) })
  t.after(() => adapter.stop())
  let attempts = 0
  fetchMock.setResponder((call) => {
    if (!call.url.endsWith('/messages')) return undefined
    attempts += 1
    if (attempts === 1) {
      return new Response(JSON.stringify({ retry_after: 0.01 }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    }
    return undefined
  })
  adapter.start()
  ready(sockets[0])
  sockets[0].deliver(messageCreate())

  await waitFor(() => messagePosts(fetchMock.calls).length === 2)
  const posts = messagePosts(fetchMock.calls)
  assert.equal(posts[0].body.content, 'rate limited reply')
  assert.equal(posts[1].body.content, 'rate limited reply')
  assert.equal(attempts, 2)
})

test('a dropped socket reconnects with RESUME when a session exists, INVALID_SESSION falls back to IDENTIFY', async (t) => {
  const { adapter, sockets } = setup()
  t.after(() => adapter.stop())
  adapter.start()
  ready(sockets[0])

  sockets[0].serverClose()
  await waitFor(() => sockets.length === 2)
  assert.equal(sockets[1].url, 'wss://resume.test/?v=10&encoding=json', 'resume gateway url is used')
  sockets[1].deliver({ op: 10, d: { heartbeat_interval: 45_000 } })
  const resume = sockets[1].sent.find((frame) => frame.op === 6)
  assert.ok(resume, 'RESUME was sent')
  assert.deepEqual(resume.d, { token: TOKEN, session_id: 'session-1', seq: 1 })

  // Discord says the session is gone: the next connection must IDENTIFY again.
  sockets[1].deliver({ op: 0, s: 2, t: 'RESUMED', d: {} })
  sockets[1].deliver({ op: 9, d: false })
  await waitFor(() => sockets.length === 3)
  assert.equal(sockets[2].url, GATEWAY, 'back to the configured gateway url')
  sockets[2].deliver({ op: 10, d: { heartbeat_interval: 45_000 } })
  assert.ok(sockets[2].sent.some((frame) => frame.op === 2), 'IDENTIFY, not a stale RESUME')
  assert.ok(!sockets[2].sent.some((frame) => frame.op === 6))
})

test('a missed heartbeat ACK closes the socket and reconnects', async (t) => {
  const { adapter, sockets } = setup()
  t.after(() => adapter.stop())
  adapter.start()
  // A tiny interval makes the ACK watchdog fire quickly: first beat after
  // jitter, then the next tick finds it unacknowledged.
  ready(sockets[0], { heartbeatInterval: 10 })

  await waitFor(() => sockets[0].sent.some((frame) => frame.op === 1), 1000)
  await waitFor(() => sockets.length >= 2, 3000)
  assert.equal(sockets[0].closed, true, 'the unacknowledged socket was closed')
  assert.equal(sockets[1].url, 'wss://resume.test/?v=10&encoding=json')
})
