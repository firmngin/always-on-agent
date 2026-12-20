import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCreditsSource } from '../src/credits.ts'

type FetchImpl = typeof globalThis.fetch

const KEY = 'sk-or-v1-secret-token-123'
const FIXED_NOW = Date.UTC(2026, 0, 2, 3, 4, 5)

interface FetchCall {
  url: string
  init: RequestInit | undefined
}

function makeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): {
  calls: FetchCall[]
  fetch: FetchImpl
} {
  const calls: FetchCall[] = []
  const impl: FetchImpl = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, init })
    return handler(url, init)
  }
  return { calls, fetch: impl }
}

function creditsJson(totalCredits: unknown, totalUsage: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data: { total_credits: totalCredits, total_usage: totalUsage } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('a non-openrouter provider is not applicable and never calls OpenRouter', async () => {
  let called = 0
  const fetchImpl: FetchImpl = async () => {
    called += 1
    throw new Error('must not be called')
  }
  for (const provider of ['', 'openai-compatible', '  Anthropic  ']) {
    const source = createCreditsSource({ provider, apiKey: KEY, fetch: fetchImpl, now: () => FIXED_NOW, log: () => {} })
    const result = await source.get()
    assert.deepEqual(result, {
      provider: provider.trim().toLowerCase(),
      applicable: false,
      configured: false,
      available: false,
      currency: 'USD',
    })
  }
  assert.equal(called, 0)
})

test('an openrouter deployment maps total/usage/remaining from the credits endpoint', async () => {
  const { calls, fetch: fetchImpl } = makeFetch(async () => creditsJson(50, 12.3456789))
  const logs: string[] = []
  const source = createCreditsSource({
    provider: 'OpenRouter',
    apiKey: KEY,
    fetch: fetchImpl,
    now: () => FIXED_NOW,
    log: (line) => logs.push(line),
  })
  const result = await source.get()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/credits')
  assert.equal(calls[0].init?.method, 'GET')
  const headers = new Headers(calls[0].init?.headers)
  assert.equal(headers.get('authorization'), `Bearer ${KEY}`)
  assert.equal(headers.get('accept'), 'application/json')
  assert.equal(calls[0].init?.signal instanceof AbortSignal, true)
  assert.deepEqual(result, {
    provider: 'openrouter',
    applicable: true,
    configured: true,
    available: true,
    currency: 'USD',
    total_credits: 50,
    total_usage: 12.3456789,
    remaining_credits: 37.654321,
    fetched_at: new Date(FIXED_NOW).toISOString(),
  })
  assert.equal(JSON.stringify(result).includes(KEY), false)
  assert.equal(logs.length, 0)
})

test('credits are cached for cacheMs, returned as copies and refetched after expiry', async () => {
  let now = FIXED_NOW
  let request = 0
  const { calls, fetch: fetchImpl } = makeFetch(async () => {
    request += 1
    return creditsJson(100, request)
  })
  const source = createCreditsSource({
    provider: 'openrouter',
    apiKey: KEY,
    fetch: fetchImpl,
    now: () => now,
    cacheMs: 60_000,
    log: () => {},
  })
  const first = await source.get()
  first.total_credits = 999
  const second = await source.get()
  assert.equal(calls.length, 1)
  assert.equal(second.total_credits, 100)
  assert.equal(second.total_usage, 1)
  assert.notEqual(first, second)
  now += 59_999
  await source.get()
  assert.equal(calls.length, 1)
  now += 1
  const refreshed = await source.get()
  assert.equal(calls.length, 2)
  assert.equal(refreshed.total_usage, 2)
  assert.equal(refreshed.remaining_credits, 98)
})

test('concurrent reads share one in-flight fetch', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let calls = 0
  const fetchImpl: FetchImpl = async () => {
    calls += 1
    await gate
    return creditsJson(10, 2.5)
  }
  const source = createCreditsSource({
    provider: 'openrouter',
    apiKey: KEY,
    fetch: fetchImpl,
    now: () => FIXED_NOW,
    log: () => {},
  })
  const first = source.get()
  const second = source.get()
  const third = source.get()
  assert.equal(calls, 1)
  release()
  const results = await Promise.all([first, second, third])
  assert.equal(calls, 1)
  for (const result of results) {
    assert.equal(result.available, true)
    assert.equal(result.remaining_credits, 7.5)
  }
})

test('openrouter without an api key is not configured and makes no request', async () => {
  let called = 0
  const fetchImpl: FetchImpl = async () => {
    called += 1
    throw new Error('must not be called')
  }
  for (const apiKey of ['', '   ']) {
    const source = createCreditsSource({ provider: 'openrouter', apiKey, fetch: fetchImpl, now: () => FIXED_NOW, log: () => {} })
    assert.deepEqual(await source.get(), {
      provider: 'openrouter',
      applicable: true,
      configured: false,
      available: false,
      currency: 'USD',
      error: 'not_configured',
    })
  }
  assert.equal(called, 0)
})

test('an upstream HTTP error becomes a safe code with no key or body leak, and is cached', async () => {
  let now = FIXED_NOW
  const logs: string[] = []
  const { calls, fetch: fetchImpl } = makeFetch(async () => new Response(
    JSON.stringify({ error: `invalid api key ${KEY}`, detail: 'RAW_UPSTREAM_BODY' }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  ))
  const source = createCreditsSource({
    provider: 'openrouter',
    apiKey: KEY,
    fetch: fetchImpl,
    now: () => now,
    cacheMs: 60_000,
    log: (line) => logs.push(line),
  })
  const result = await source.get()
  assert.deepEqual(result, {
    provider: 'openrouter',
    applicable: true,
    configured: true,
    available: false,
    currency: 'USD',
    error: 'http_401',
  })
  const resultText = JSON.stringify(result)
  assert.equal(resultText.includes(KEY), false)
  assert.equal(resultText.includes('RAW_UPSTREAM_BODY'), false)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].includes(KEY), false)
  assert.equal(logs[0].includes('RAW_UPSTREAM_BODY'), false)
  assert.match(logs[0], /http_401/)

  const cached = await source.get()
  assert.equal(cached.error, 'http_401')
  assert.equal(calls.length, 1, 'failures are cached too')
  now += 60_000
  await source.get()
  assert.equal(calls.length, 2)
})

test('invalid JSON and missing numeric fields report invalid_response', async () => {
  const cases: Array<{ label: string; response: Response }> = [
    { label: 'not json', response: new Response('<html>nope</html>', { status: 200 }) },
    { label: 'no data', response: new Response(JSON.stringify({}), { status: 200 }) },
    { label: 'missing usage', response: new Response(JSON.stringify({ data: { total_credits: 10 } }), { status: 200 }) },
    { label: 'string total', response: new Response(JSON.stringify({ data: { total_credits: '10', total_usage: 1 } }), { status: 200 }) },
    { label: 'null usage', response: new Response('{"data":{"total_credits":10,"total_usage":null}}', { status: 200 }) },
  ]
  for (const { label, response } of cases) {
    const logs: string[] = []
    const source = createCreditsSource({
      provider: 'openrouter',
      apiKey: KEY,
      fetch: async () => response,
      now: () => FIXED_NOW,
      log: (line) => logs.push(line),
    })
    const result = await source.get()
    assert.deepEqual(result, {
      provider: 'openrouter',
      applicable: true,
      configured: true,
      available: false,
      currency: 'USD',
      error: 'invalid_response',
    }, label)
    assert.equal(logs.length, 1, label)
    assert.equal(logs[0].includes(KEY), false, label)
  }
})

test('network failures and timeouts return safe codes without throwing', async () => {
  const logs: string[] = []
  const networkSource = createCreditsSource({
    provider: 'openrouter',
    apiKey: KEY,
    fetch: async () => { throw new Error(`connect ECONNREFUSED ${KEY}`) },
    now: () => FIXED_NOW,
    log: (line) => logs.push(line),
  })
  assert.deepEqual(await networkSource.get(), {
    provider: 'openrouter',
    applicable: true,
    configured: true,
    available: false,
    currency: 'USD',
    error: 'network_error',
  })
  assert.equal(logs.length, 1)
  assert.equal(logs[0].includes(KEY), false)

  const timeoutLogs: string[] = []
  const timeoutSource = createCreditsSource({
    provider: 'openrouter',
    apiKey: KEY,
    timeoutMs: 10,
    fetch: (_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      assert.ok(signal, 'timeout requests carry an AbortSignal')
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }),
    now: () => FIXED_NOW,
    log: (line) => timeoutLogs.push(line),
  })
  // The request timer is unref'd so shutdown never waits on it; keep this test
  // process alive until the abort lands.
  const keepAlive = setTimeout(() => {}, 30_000)
  try {
    assert.deepEqual(await timeoutSource.get(), {
      provider: 'openrouter',
      applicable: true,
      configured: true,
      available: false,
      currency: 'USD',
      error: 'timeout',
    })
  } finally {
    clearTimeout(keepAlive)
  }
  assert.equal(timeoutLogs.length, 1)
  assert.equal(timeoutLogs[0].includes(KEY), false)
})
