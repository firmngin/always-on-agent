import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { brotliCompressSync, gzipSync, gunzipSync } from 'node:zlib'
import worker from '../../worker-cf/src/index.ts'
import { BootError, loadConfig } from '../src/env.ts'
import type { AnalyticsOverview } from '../src/analytics.ts'
import type { OpenRouterCredits } from '../src/credits.ts'
import { createServer, type WorkerLike } from '../src/server.ts'
import { createUi, type UiOptions } from '../src/ui.ts'
import { shimWorker, tempDataDir } from './support/harness.ts'

const UI_WORKER_TOKEN = 'fng_aow_ui_worker_token_0123456789abcdef'
const VERIFIER = randomBytes(48).toString('base64url')
const STATE = randomBytes(24).toString('base64url')
const INDEX_MARKER = '<!doctype html><title>UI INDEX</title><div id="app"></div>'

function stubOverview(range: string): AnalyticsOverview {
  return {
    version: '2.8.0',
    build: 'abc123',
    generated_at: '2026-01-01T00:00:00.000Z',
    range: {
      key: range as AnalyticsOverview['range']['key'],
      from: 0,
      to: 1,
      system_bucket_ms: 60_000,
      token_bucket_ms: 300_000,
    },
    system: {
      latest: null,
      series: [],
      stats: { cpu_avg: 0, cpu_max: 0, rss_avg: 0, rss_max: 0, disk_used_bytes: 0, disk_total_bytes: 0 },
    },
    tokens: {
      totals: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, requests: 0, agents: 0, models: 0 },
      series: [],
      series_by_agent: [],
      agents: [],
    },
  }
}

function stubCredits(overrides: Partial<OpenRouterCredits> = {}): OpenRouterCredits {
  return {
    provider: 'openrouter',
    applicable: true,
    configured: true,
    available: true,
    currency: 'USD',
    total_credits: 20,
    total_usage: 5.5,
    remaining_credits: 14.5,
    fetched_at: '2026-01-02T03:04:05.000Z',
    ...overrides,
  }
}

const fakeWorker: WorkerLike = {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    return Response.json({ ok: true, worker: true, path: url.pathname, method: request.method })
  },
}

function writeUiFile(root: string, name: string, content: string | Buffer): void {
  const target = join(root, ...name.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function makeUiDir(t: TestContext, files: Record<string, string | Buffer> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeUiFile(dir, 'index.html', INDEX_MARKER)
  for (const [name, content] of Object.entries(files)) writeUiFile(dir, name, content)
  return dir
}

interface RawResult {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

function rawRequest(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<RawResult> {
  const base = new URL(baseUrl)
  const headers: Record<string, string> = { ...(options.headers ?? {}) }
  const hasContentLength = Object.keys(headers).some((name) => name.toLowerCase() === 'content-length')
  if (options.body !== undefined && !hasContentLength) {
    headers['content-length'] = String(Buffer.byteLength(options.body))
  }
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: base.hostname,
      port: Number(base.port),
      path,
      method: options.method ?? 'GET',
      headers,
      agent: false,
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }))
      response.on('error', reject)
    })
    request.on('error', reject)
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}

async function postJson(
  baseUrl: string,
  path: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<RawResult & { json: any }> {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const result = await rawRequest(baseUrl, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })
  let json: any = null
  try {
    json = JSON.parse(result.body.toString('utf8'))
  } catch {
    json = null
  }
  return { ...result, json }
}

interface CapturedRequest {
  method: string
  rawUrl: string
  path: string
  search: string
  headers: IncomingHttpHeaders
  body: Buffer
}

interface FakeBackend {
  url: string
  requests: CapturedRequest[]
}

async function startBackend(
  t: TestContext,
  handler: (request: IncomingMessage, response: ServerResponse, body: Buffer, url: URL) => void,
): Promise<FakeBackend> {
  const requests: CapturedRequest[] = []
  const server = createHttpServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const url = new URL(request.url || '/', 'http://fake-backend')
      requests.push({
        method: request.method || 'GET',
        rawUrl: request.url || '/',
        path: url.pathname,
        search: url.search,
        headers: request.headers,
        body,
      })
      handler(request, response, body, url)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${address.port}`, requests }
}

async function startUi(
  t: TestContext,
  input: {
    dir: string
    servicesUrl?: string
    ui?: Partial<UiOptions>
    worker?: WorkerLike
    env?: unknown
  },
): Promise<{ url: string }> {
  const ui = createUi({
    enabled: true,
    dir: input.dir,
    dashboardUrl: 'https://firmngin.dev',
    regionCode: null,
    servicesUrl: input.servicesUrl ?? 'http://127.0.0.1:1',
    workerToken: UI_WORKER_TOKEN,
    log: () => {},
    ...input.ui,
  })
  const server = createServer({
    worker: input.worker ?? fakeWorker,
    env: input.env ?? {},
    ui: ui ?? undefined,
  })
  const port = await server.listen(0, '127.0.0.1')
  t.after(() => server.shutdown(2_000))
  return { url: `http://127.0.0.1:${port}` }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(() => reject(new Error(message)), ms).unref()
    }),
  ])
}

test('static files carry the right type, cache policy, security headers and ETag variants', async (t) => {
  const appJs = "console.log('always-on')\n"
  const dir = makeUiDir(t, {
    '_nuxt/app.js': appJs,
    '_nuxt/app.js.gz': gzipSync(appJs),
    '_nuxt/app.js.br': brotliCompressSync(appJs),
    'hello.txt': 'hello',
  })
  const bridge = await startUi(t, { dir })

  const index = await rawRequest(bridge.url, '/chats', { headers: { accept: 'text/html' } })
  assert.equal(index.status, 200)
  assert.match(String(index.headers['content-type']), /^text\/html/)
  assert.equal(index.headers['cache-control'], 'no-cache')
  assert.equal(index.headers['x-content-type-options'], 'nosniff')
  assert.equal(index.headers['referrer-policy'], 'no-referrer')
  assert.equal(index.headers['x-frame-options'], 'DENY')
  assert.equal(index.headers['content-security-policy'], "frame-ancestors 'none'; object-src 'none'; base-uri 'self'")
  assert.equal(index.body.toString('utf8'), INDEX_MARKER)
  const etag = String(index.headers.etag || '')
  assert.match(etag, /^".+-"$|^"[0-9a-f]+-[0-9a-f]+"$/)

  const cached = await rawRequest(bridge.url, '/chats', {
    headers: { accept: 'text/html', 'if-none-match': etag },
  })
  assert.equal(cached.status, 304)
  assert.equal(cached.body.length, 0)

  const head = await rawRequest(bridge.url, '/chats', { method: 'HEAD', headers: { accept: 'text/html' } })
  assert.equal(head.status, 200)
  assert.equal(head.body.length, 0)
  assert.equal(Number(head.headers['content-length']), Buffer.byteLength(INDEX_MARKER))

  // _nuxt assets are immutable; precompressed siblings are chosen by Accept-Encoding.
  const plain = await rawRequest(bridge.url, '/_nuxt/app.js')
  assert.equal(plain.status, 200)
  assert.equal(plain.headers['cache-control'], 'public, max-age=31536000, immutable')
  assert.equal(plain.headers['content-encoding'], undefined)
  assert.match(String(plain.headers['content-type']), /^text\/javascript/)
  assert.equal(plain.body.toString('utf8'), appJs)
  assert.equal(plain.headers.vary, 'Accept-Encoding')

  const gzipped = await rawRequest(bridge.url, '/_nuxt/app.js', { headers: { 'accept-encoding': 'gzip' } })
  assert.equal(gzipped.status, 200)
  assert.equal(gzipped.headers['content-encoding'], 'gzip')
  assert.equal(gzipped.headers.vary, 'Accept-Encoding')
  assert.equal(gunzipSync(gzipped.body).toString('utf8'), appJs)

  const brotli = await rawRequest(bridge.url, '/_nuxt/app.js', { headers: { 'accept-encoding': 'br, gzip' } })
  assert.equal(brotli.status, 200)
  assert.equal(brotli.headers['content-encoding'], 'br')
  assert.ok(brotli.body.length > 0)

  const text = await rawRequest(bridge.url, '/hello.txt')
  assert.equal(text.status, 200)
  assert.match(String(text.headers['content-type']), /^text\/plain/)
  assert.equal(text.headers['cache-control'], 'no-cache')
})

test('static path traversal, encoded traversal, dotfiles and symlink escapes are rejected', async (t) => {
  const dir = makeUiDir(t, { '.env': 'UI_SECRET', 'nested/file.txt': 'ok' })
  const outside = mkdtempSync(join(tmpdir(), 'agent-ui-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  const secret = join(outside, 'secret.txt')
  writeFileSync(secret, 'OUTSIDE_SECRET')
  symlinkSync(secret, join(dir, 'escape.txt'))
  const bridge = await startUi(t, { dir })

  for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/nested/%2e%2e/%2e%2e/secret.txt']) {
    const response = await rawRequest(bridge.url, path)
    assert.equal(response.status, 400, `${path} should be rejected`)
    const parsed = JSON.parse(response.body.toString('utf8'))
    assert.equal(parsed.error, 'INVALID_PATH')
    assert.equal(typeof parsed.message, 'string')
    assert.equal(response.body.toString('utf8').includes('OUTSIDE_SECRET'), false)
  }

  const backslash = await rawRequest(bridge.url, '/nested%5cfile.txt')
  assert.equal(backslash.status, 400)
  const badEncoding = await rawRequest(bridge.url, '/%zz')
  assert.equal(badEncoding.status, 400)

  const dotfile = await rawRequest(bridge.url, '/.env')
  assert.equal(dotfile.status, 404)
  assert.equal(dotfile.body.toString('utf8').includes('UI_SECRET'), false)

  const symlink = await rawRequest(bridge.url, '/escape.txt')
  assert.equal(symlink.status, 404)
  assert.equal(symlink.body.toString('utf8').includes('OUTSIDE_SECRET'), false)

  const ok = await rawRequest(bridge.url, '/nested/file.txt')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.toString('utf8'), 'ok')
})

test('SPA fallback serves index.html for chat routes but never for missing _nuxt assets', async (t) => {
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir })

  for (const path of ['/chats/', '/chats/dashboard/always-on', '/chats/dashboard/always-on/self-host?manage=1', '/login', '/login/callback?code=x']) {
    const route = await rawRequest(bridge.url, path, { headers: { accept: 'text/html' } })
    assert.equal(route.status, 200, `${path} should serve the chat shell`)
    assert.equal(route.body.toString('utf8'), INDEX_MARKER)
    assert.equal(route.headers['x-frame-options'], 'DENY')
    assert.equal(route.headers['cache-control'], 'no-cache')
  }

  for (const path of ['/images/nope.png', '/favicon.ico?cache=1', '/_nuxt/missing.js', '/_nuxt/old-hash.js']) {
    const missing = await rawRequest(bridge.url, path, { headers: { accept: 'text/html' } })
    assert.equal(missing.status, 404, `${path} must not fall back to index.html`)
    assert.equal(missing.body.toString('utf8').includes('UI INDEX'), false)
    assert.equal(JSON.parse(missing.body.toString('utf8')).error, 'NOT_FOUND')
  }

  const rootRoute = await rawRequest(bridge.url, '/dashboard/always-on', { headers: { accept: 'text/html' } })
  assert.equal(rootRoute.status, 404)
  assert.equal(rootRoute.body.toString('utf8').includes('UI INDEX'), false)

  const missingNoHtml = await rawRequest(bridge.url, '/chats/missing-route')
  assert.equal(missingNoHtml.status, 404)

  const apiOutsideV1 = await rawRequest(bridge.url, '/api/other', {
    headers: { accept: 'text/html' },
  })
  assert.equal(apiOutsideV1.status, 404)
  assert.equal(apiOutsideV1.body.toString('utf8').includes('UI INDEX'), false)

  const legacyIndex = await rawRequest(bridge.url, '/index.html', { headers: { accept: 'text/html' } })
  assert.equal(legacyIndex.status, 302)
  assert.equal(legacyIndex.headers.location, '/chats')
})

test('the chat shell mounts Nuxt at /chats and keeps build assets at the root', async (t) => {
  const nuxtIndex = '<!DOCTYPE html><html><head></head><body><script>window.__NUXT__={};'
    + 'window.__NUXT__.config={public:{agentUi:true},app:{baseURL:"/",buildId:"b1",buildAssetsDir:"/_nuxt/",cdnURL:""}}</script>'
    + '<!-- UI INDEX --></body></html>'
  const dir = makeUiDir(t, { '_nuxt/app.js': 'console.log(1)\n' })
  writeUiFile(dir, 'index.html', nuxtIndex)
  const bridge = await startUi(t, { dir })

  const shell = await rawRequest(bridge.url, '/chats', { headers: { accept: 'text/html' } })
  assert.equal(shell.status, 200)
  const html = shell.body.toString('utf8')
  assert.match(html, /app:\{baseURL:"\/chats",buildId:"b1",buildAssetsDir:"\/_nuxt\/",cdnURL:"\/"\}/)

  const login = await rawRequest(bridge.url, '/login/callback?code=x', { headers: { accept: 'text/html' } })
  assert.equal(login.status, 200)
  assert.equal(login.body.toString('utf8'), html)

  const asset = await rawRequest(bridge.url, '/_nuxt/app.js')
  assert.equal(asset.status, 200)
  assert.equal(asset.body.toString('utf8'), 'console.log(1)\n')
})

test('/ui/config returns the public UI settings with no-store', async (t) => {
  const dir = makeUiDir(t)
  const bridge = await startUi(t, {
    dir,
    servicesUrl: 'https://api.example.test/base/',
    ui: { dashboardUrl: 'https://dash.example.test', regionCode: 'id', version: '2.8.0', build: 'abc123' },
  })
  const response = await rawRequest(bridge.url, '/ui/config')
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(response.body.toString('utf8')), {
    dashboard_url: 'https://dash.example.test',
    services_url: 'https://api.example.test/base/',
    region_code: 'id',
    version: '2.8.0',
    build: 'abc123',
  })
  const wrongMethod = await rawRequest(bridge.url, '/ui/config', { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
})

test('/ui/config exposes enabled local chat without exposing a credential', async (t) => {
  const bridge = await startUi(t, { dir: makeUiDir(t), ui: { localChatEnabled: true } })
  const response = await rawRequest(bridge.url, '/ui/config')
  const config = JSON.parse(response.body.toString('utf8'))
  assert.equal(config.local_chat_enabled, true)
  assert.equal(config.local_api_token, undefined)
})

test('/ui/config advertises the analytics URL only when analytics is available', async (t) => {
  const dir = makeUiDir(t)
  const bridge = await startUi(t, {
    dir,
    servicesUrl: 'https://api.example.test',
    ui: { version: '2.8.0', analytics: { overview: () => stubOverview('7d') } },
  })
  const response = await rawRequest(bridge.url, '/ui/config')
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.body.toString('utf8')), {
    dashboard_url: 'https://firmngin.dev',
    services_url: 'https://api.example.test',
    region_code: null,
    version: '2.8.0',
    analytics_url: '/ui/analytics',
  })
})

test('/ui/analytics serves the self-contained dashboard and its JSON API', async (t) => {
  const dir = makeUiDir(t)
  const calls: string[] = []
  const analytics = {
    overview: (range: string) => {
      calls.push(range)
      return stubOverview(range)
    },
  }
  const bridge = await startUi(t, { dir, ui: { version: '2.8.0', build: 'abc123', analytics } })

  const page = await rawRequest(bridge.url, '/ui/analytics')
  assert.equal(page.status, 200)
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.equal(page.headers['x-content-type-options'], 'nosniff')
  assert.equal(page.headers['referrer-policy'], 'no-referrer')
  assert.equal(page.headers['x-frame-options'], 'DENY')
  assert.equal(
    page.headers['content-security-policy'],
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
  )
  const html = page.body.toString('utf8')
  assert.match(html, /Always-On Analytics/)
  assert.match(html, /v2\.8\.0/)
  // Plus Jakarta Sans is embedded inline (same font as the dashboard), CSP-safe.
  assert.match(html, /@font-face \{ font-family: 'Plus Jakarta Sans'; font-style: normal; font-weight: 300 800; font-display: swap; src: url\(data:font\/woff2;base64,[A-Za-z0-9+/=]+\) format\('woff2'\); \}/)
  assert.match(html, /url\(data:font\/woff2;base64,/)
  assert.match(html, /body \{[^}]*font-family: 'Plus Jakarta Sans', system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif/)
  assert.match(html, /data-range="1h"/)
  assert.match(html, /data-range="24h"/)
  assert.match(html, /data-range="7d"/)
  assert.match(html, /data-range="30d"/)
  assert.match(html, /data-range="90d"/)
  assert.match(html, /\/ui\/analytics\/api\/overview/)
  assert.match(html, /\/ui\/analytics\/api\/overview\?range=/)
  assert.match(html, /\/ui\/analytics\/api\/credits/)
  assert.match(html, /OpenRouter Credit/)
  assert.match(html, /document\.visibilityState/)
  // The dashboard is split into Hardware and Tokens contexts with their own cards.
  assert.match(html, /id="context-hardware"/)
  assert.match(html, /id="context-tokens"/)
  assert.match(html, /<h2>Hardware<\/h2>/)
  assert.match(html, /<h2>Tokens<\/h2>/)
  assert.match(html, /id="cards-hardware"/)
  assert.match(html, /id="cards-tokens"/)
  // Chart text stays readable: container pixel coordinates + 12px axis labels.
  assert.match(html, /\.axis-label \{[^}]*font-size: 12px/)
  assert.doesNotMatch(html, /\.axis-label \{[^}]*font-size: 10px/)
  assert.match(html, /clientWidth/)
  assert.match(html, /ResizeObserver/)
  // Charts have hover tooltips and hover markers.
  assert.match(html, /\.chart \{[^}]*position: relative/)
  assert.match(html, /\.chart-tip \{[^}]*font-size: 12px/)
  assert.match(html, /\.chart-tip-title \{[^}]*font-size: 12px/)
  assert.match(html, /\.chart-hover-line \{[^}]*pointer-events: none/)
  assert.match(html, /\.chart-hover-dot \{[^}]*pointer-events: none/)
  assert.match(html, /\.chart-hover-col \{[^}]*pointer-events: none/)
  assert.match(html, /chart-hover-line/)
  assert.match(html, /chart-hover-dot/)
  assert.match(html, /chart-hover-col/)
  assert.match(html, /addEventListener\('pointermove'/) 
  assert.match(html, /addEventListener\('pointerleave'/)
  assert.match(html, /addEventListener\('pointercancel'/)
  // Firmngin ink/brand palette and rounded minimal surfaces.
  assert.match(html, /--bg: #fafafa/)
  assert.match(html, /--accent: #5F4CFE/)
  assert.match(html, /--surface-2: #f4f4f5/)
  assert.match(html, /\.card \{[^}]*border-radius: 14px/)
  assert.match(html, /\.panel \{[^}]*border-radius: 14px/)
  assert.match(html, /\.range-group, \.group-toggle \{[^}]*border-radius: 10px/)
  // Labels are normal case with no letter spacing.
  assert.match(html, /\.card-label \{[^}]*font-size: 12px[^}]*\}/)
  assert.doesNotMatch(html, /\.card-label \{[^}]*text-transform/)
  assert.match(html, /th \{[^}]*font-size: 12px[^}]*font-weight: 600[^}]*\}/)
  assert.doesNotMatch(html, /th \{[^}]*text-transform/)
  assert.doesNotMatch(html, /text-transform: uppercase/)
  assert.doesNotMatch(html, /<script[^>]+src=/i)
  assert.doesNotMatch(html, /<link[^>]+href=/i)
  assert.doesNotMatch(html, /<img[^>]+src=/i)

  const head = await rawRequest(bridge.url, '/ui/analytics', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.body.length, 0)
  assert.equal(head.headers['content-length'], page.headers['content-length'])
  assert.equal(head.headers['content-security-policy'], page.headers['content-security-policy'])
  const wrongPageMethod = await rawRequest(bridge.url, '/ui/analytics', { method: 'POST' })
  assert.equal(wrongPageMethod.status, 405)

  const overview = await rawRequest(bridge.url, '/ui/analytics/api/overview?range=24h')
  assert.equal(overview.status, 200)
  assert.equal(overview.headers['cache-control'], 'no-store')
  const overviewJson = JSON.parse(overview.body.toString('utf8'))
  assert.equal(overviewJson.range.key, '24h')
  assert.equal(overviewJson.version, '2.8.0')
  assert.equal(overviewJson.build, 'abc123')
  const defaultOverview = await rawRequest(bridge.url, '/ui/analytics/api/overview')
  assert.equal(defaultOverview.status, 200)
  assert.equal(JSON.parse(defaultOverview.body.toString('utf8')).range.key, '7d')
  const invalidRange = await rawRequest(bridge.url, '/ui/analytics/api/overview?range=1y')
  assert.equal(invalidRange.status, 400)
  assert.equal(JSON.parse(invalidRange.body.toString('utf8')).error, 'INVALID_RANGE')
  const wrongApiMethod = await rawRequest(bridge.url, '/ui/analytics/api/overview', { method: 'POST' })
  assert.equal(wrongApiMethod.status, 405)
  assert.equal(wrongApiMethod.headers.allow, 'GET')
  assert.deepEqual(calls, ['24h', '7d'], 'invalid ranges never reach the analytics store')

  const redirect = await rawRequest(bridge.url, '/analytics')
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.location, '/ui/analytics')
})

test('analytics routes are 404 when analytics is disabled', async (t) => {
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, ui: { analytics: null } })
  const page = await rawRequest(bridge.url, '/ui/analytics')
  assert.equal(page.status, 404)
  assert.equal(JSON.parse(page.body.toString('utf8')).error, 'NOT_FOUND')
  const overview = await rawRequest(bridge.url, '/ui/analytics/api/overview?range=7d')
  assert.equal(overview.status, 404)
  const post = await rawRequest(bridge.url, '/ui/analytics', { method: 'POST' })
  assert.equal(post.status, 404)
  // No redirect without analytics.
  const redirect = await rawRequest(bridge.url, '/analytics')
  assert.equal(redirect.status, 404)
  assert.equal(JSON.parse(redirect.body.toString('utf8')).error, 'NOT_FOUND')
})

test('/ui/analytics/api/credits returns the server-side credit summary with no-store', async (t) => {
  const dir = makeUiDir(t)
  const analytics = { overview: (range: string) => stubOverview(range) }
  let calls = 0
  const credits = {
    get: async (): Promise<OpenRouterCredits> => {
      calls += 1
      return stubCredits()
    },
  }
  const bridge = await startUi(t, { dir, ui: { analytics, credits } })

  const response = await rawRequest(bridge.url, '/ui/analytics/api/credits')
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(response.body.toString('utf8')), stubCredits())
  assert.equal(calls, 1)

  const withQuery = await rawRequest(bridge.url, '/ui/analytics/api/credits?refresh=1')
  assert.equal(withQuery.status, 200)
  assert.equal(calls, 2)

  const wrongMethod = await rawRequest(bridge.url, '/ui/analytics/api/credits', { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'GET')
  assert.equal(JSON.parse(wrongMethod.body.toString('utf8')).error, 'METHOD_NOT_ALLOWED')
  assert.equal(calls, 2, 'wrong methods never reach the credits source')

  const missingSource = await startUi(t, { dir, ui: { analytics } })
  const missing = await rawRequest(missingSource.url, '/ui/analytics/api/credits')
  assert.equal(missing.status, 404)
  assert.equal(JSON.parse(missing.body.toString('utf8')).error, 'NOT_FOUND')

  const disabled = await startUi(t, { dir, ui: { analytics: null, credits } })
  const disabledResponse = await rawRequest(disabled.url, '/ui/analytics/api/credits')
  assert.equal(disabledResponse.status, 404)
  assert.equal(JSON.parse(disabledResponse.body.toString('utf8')).error, 'NOT_FOUND')
  assert.equal(calls, 2, 'disabled analytics never reaches the credits source')

  const notApplicable = await startUi(t, {
    dir,
    ui: {
      analytics,
      credits: {
        get: async (): Promise<OpenRouterCredits> => ({
          provider: 'openrouter',
          applicable: false,
          configured: false,
          available: false,
          currency: 'USD',
        }),
      },
    },
  })
  const notApplicableResponse = await rawRequest(notApplicable.url, '/ui/analytics/api/credits')
  assert.equal(notApplicableResponse.status, 200)
  assert.deepEqual(JSON.parse(notApplicableResponse.body.toString('utf8')), {
    provider: 'openrouter',
    applicable: false,
    configured: false,
    available: false,
    currency: 'USD',
  })

  const logs: string[] = []
  const failing = await startUi(t, {
    dir,
    ui: {
      analytics,
      credits: { get: async (): Promise<OpenRouterCredits> => { throw new Error('kaboom') } },
      log: (line) => logs.push(line),
    },
  })
  const failed = await rawRequest(failing.url, '/ui/analytics/api/credits')
  assert.equal(failed.status, 500)
  assert.deepEqual(JSON.parse(failed.body.toString('utf8')), {
    error: 'CREDITS_ERROR',
    message: 'Could not read OpenRouter credits',
  })
  assert.equal(logs.some((line) => line.includes('analytics credits failed')), true)
})

test('GET / keeps the Worker landing and health JSON; the chat UI lives at /chats', async (t) => {
  const dataDir = tempDataDir(t)
  const shim = shimWorker(dataDir)
  t.after(() => shim.db.close())
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, worker, env: shim.env })

  const health = await rawRequest(bridge.url, '/')
  assert.equal(health.status, 200)
  assert.match(String(health.headers['content-type']), /^application\/json/)
  const healthJson = JSON.parse(health.body.toString('utf8'))
  assert.equal(healthJson.ok, true)
  assert.equal(healthJson.version.startsWith('firmngin-data-agent-worker/'), true)

  const landing = await rawRequest(bridge.url, '/', { headers: { accept: 'text/html' } })
  assert.equal(landing.status, 200)
  assert.match(String(landing.headers['content-type']), /^text\/html/)
  assert.equal(landing.body.toString('utf8').includes('UI INDEX'), false)
  assert.match(landing.body.toString('utf8'), /Always-On Agent/)

  const chatHtml = await rawRequest(bridge.url, '/chats', { headers: { accept: 'text/html' } })
  assert.equal(chatHtml.status, 200)
  assert.equal(chatHtml.body.toString('utf8'), INDEX_MARKER)

  const disabled = await startUi(t, { dir, worker, env: shim.env, ui: { enabled: false } })
  const disabledLanding = await rawRequest(disabled.url, '/', { headers: { accept: 'text/html' } })
  assert.equal(disabledLanding.status, 200)
  assert.equal(disabledLanding.body.toString('utf8'), landing.body.toString('utf8'))
  const disabledChat = await rawRequest(disabled.url, '/chats', { headers: { accept: 'text/html' } })
  assert.equal(disabledChat.status, 404)
  const disabledHealth = await rawRequest(disabled.url, '/')
  assert.equal(JSON.parse(disabledHealth.body.toString('utf8')).ok, true)
})

test('a missing UI directory disables the UI with one log line', (t) => {
  const dir = makeUiDir(t)
  const logs: string[] = []
  const handler = createUi({
    enabled: true,
    dir: join(dir, 'does-not-exist'),
    dashboardUrl: 'https://firmngin.dev',
    regionCode: null,
    servicesUrl: 'https://api.example.test',
    workerToken: UI_WORKER_TOKEN,
    log: (line) => logs.push(line),
  })
  assert.equal(handler, null)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /disabled/)
})

test('UI config is parsed in env.ts and never forwarded into the Worker env', (t) => {
  const dir = makeUiDir(t)
  const base = {
    WORKER_TOKEN: 'fng_aow_env_ui',
    PROVIDER_MODEL_API_KEY: 'sk-test',
    URL_SERVICES: 'https://api.example.test/base/',
    WORKER_BASE_URL: 'https://worker.example.test',
  }
  const config = loadConfig({
    ...base,
    UI_ENABLED: 'false',
    UI_DIR: dir,
    DASHBOARD_URL: 'https://dash.example.test/',
    REGION_CODE: 'id',
  })
  assert.equal(config.ui.enabled, false)
  assert.equal(config.ui.dir, dir)
  assert.equal(config.ui.dashboardUrl, 'https://dash.example.test')
  assert.equal(config.ui.regionCode, 'id')
  assert.equal(config.ui.servicesUrl, 'https://api.example.test/base')
  for (const name of ['UI_ENABLED', 'UI_DIR', 'DASHBOARD_URL', 'REGION_CODE']) {
    assert.equal(config.env[name], undefined, `${name} leaked into Worker env`)
  }
  assert.equal(loadConfig(base).ui.enabled, true)
  assert.equal(loadConfig(base).ui.dashboardUrl, 'https://firmngin.dev')
  assert.equal(loadConfig(base).ui.regionCode, null)
  assert.throws(() => loadConfig({ ...base, DASHBOARD_URL: 'https://dash.example.test/path' }), BootError)
  assert.throws(() => loadConfig({ ...base, DASHBOARD_URL: 'ftp://dash.example.test' }), BootError)
})

test('/v1 routes are passed through to the Worker untouched', async (t) => {
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir })
  const response = await rawRequest(bridge.url, '/v1/wake', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"event_id":"e1"}',
  })
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.body.toString('utf8')), {
    ok: true,
    worker: true,
    path: '/v1/wake',
    method: 'POST',
  })
})

test('the /api/v1 proxy forwards method, body and headers without secrets or hop-by-hop headers', async (t) => {
  const backend = await startBackend(t, (request, response, _body, url) => {
    if (url.pathname.endsWith('/compressed')) {
      const compressed = gzipSync(JSON.stringify({ compressed: true }))
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(compressed.length),
      })
      response.end(compressed)
      return
    }
    if (url.pathname.endsWith('/redirect')) {
      response.writeHead(302, { location: '/elsewhere' })
      response.end()
      return
    }
    response.writeHead(201, {
      'content-type': 'application/json',
      'set-cookie': ['a=1', 'b=2'],
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'x-secret',
      'x-backend': 'kept',
    })
    response.end(JSON.stringify({ ok: true, method: request.method, path: url.pathname, search: url.search }))
  })
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, servicesUrl: `${backend.url}/base` })

  const response = await rawRequest(bridge.url, '/api/v1/things?q=1', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer user-token',
      cookie: 'session=secret',
      origin: 'http://localhost:8787',
      referer: 'http://localhost:8787/dashboard',
      te: 'trailers',
      'keep-alive': 'timeout=5',
      'x-keep': 'yes',
    },
    body: '{"hello":"world"}',
  })
  assert.equal(response.status, 201)
  assert.equal(response.headers['x-backend'], 'kept')
  assert.equal(response.headers['set-cookie'], undefined)
  assert.equal(response.headers['access-control-allow-origin'], undefined)
  assert.equal(response.headers['access-control-expose-headers'], undefined)
  assert.deepEqual(JSON.parse(response.body.toString('utf8')), {
    ok: true,
    method: 'POST',
    path: '/base/api/v1/things',
    search: '?q=1',
  })

  const forwarded = backend.requests.at(-1)!
  assert.equal(forwarded.method, 'POST')
  assert.equal(forwarded.path, '/base/api/v1/things')
  assert.equal(forwarded.search, '?q=1')
  assert.equal(forwarded.body.toString('utf8'), '{"hello":"world"}')
  assert.equal(forwarded.headers.authorization, 'Bearer user-token')
  assert.equal(forwarded.headers['x-keep'], 'yes')
  assert.equal(forwarded.headers['content-type'], 'application/json')
  assert.equal(forwarded.headers.cookie, undefined)
  assert.equal(forwarded.headers.origin, undefined)
  assert.equal(forwarded.headers.referer, undefined)
  assert.equal(forwarded.headers.te, undefined)
  assert.equal(forwarded.headers['keep-alive'], undefined)
  assert.equal(forwarded.headers.host, new URL(backend.url).host)
  assert.equal(JSON.stringify(forwarded.headers).includes(UI_WORKER_TOKEN), false)

  // fetch-style upstream compression is decoded and the mismatched framing headers are dropped.
  const compressed = await rawRequest(bridge.url, '/api/v1/compressed')
  assert.equal(compressed.status, 200)
  assert.deepEqual(JSON.parse(compressed.body.toString('utf8')), { compressed: true })
  assert.equal(compressed.headers['content-encoding'], undefined)
  assert.equal(compressed.headers['content-length'], undefined)

  const redirect = await rawRequest(bridge.url, '/api/v1/redirect')
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.location, '/elsewhere')
  assert.equal(backend.requests.some((request) => request.path.endsWith('/elsewhere')), false)
})

test('double and triple encoded dot segments never reach the upstream', async (t) => {
  const backend = await startBackend(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ok":true}')
  })
  const bridge = await startUi(t, { dir: makeUiDir(t), servicesUrl: backend.url })
  for (const path of [
    '/api/v1/%252e%252e/%252e%252e/metrics',
    '/api/v1/%25252e%25252e/%25252e%25252e/metrics',
  ]) {
    const response = await rawRequest(bridge.url, path)
    assert.equal(response.status, 400, `${path} must be rejected`)
    assert.equal(JSON.parse(response.body.toString('utf8')).error, 'INVALID_PATH')
  }
  assert.equal(backend.requests.length, 0)
})

test('the proxy forwards the original raw encoded path and query string byte for byte', async (t) => {
  const backend = await startBackend(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ok":true}')
  })
  const bridge = await startUi(t, { dir: makeUiDir(t), servicesUrl: backend.url })
  const path = '/api/v1/things/a%2Fb%25c?q=a%2Fb%25c&raw=%2e%2e&plus=a+b&trailing='
  const response = await rawRequest(bridge.url, path)
  assert.equal(response.status, 200)
  assert.equal(backend.requests.length, 1)
  assert.equal(backend.requests[0].rawUrl, path)
  assert.equal(backend.requests[0].path, '/api/v1/things/a%2Fb%25c')
  assert.equal(backend.requests[0].search, '?q=a%2Fb%25c&raw=%2e%2e&plus=a+b&trailing=')
})

test('an unreachable upstream answers 502 UPSTREAM_UNAVAILABLE', async (t) => {
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, servicesUrl: 'http://127.0.0.1:1' })
  const response = await rawRequest(bridge.url, '/api/v1/ping')
  assert.equal(response.status, 502)
  const parsed = JSON.parse(response.body.toString('utf8'))
  assert.equal(parsed.error, 'UPSTREAM_UNAVAILABLE')
  assert.equal(typeof parsed.message, 'string')
})

test('the proxy refuses /api/v1/agent-runtime, including encoded variants', async (t) => {
  const backend = await startBackend(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ok":true}')
  })
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, servicesUrl: backend.url })

  const paths = [
    '/api/v1/agent-runtime/worker/ui-login',
    '/api/v1/%61gent-runtime/worker/ui-login',
    '/api/v1/%2561gent-runtime/worker/ui-login',
    '/api/v1/foo/../agent-runtime/x',
    '//api/v1/agent-runtime/x',
  ]
  for (const path of paths) {
    const response = await rawRequest(bridge.url, path)
    assert.equal(response.status, 404, `${path} must be refused`)
    assert.equal(JSON.parse(response.body.toString('utf8')).error, 'NOT_FOUND')
  }
  assert.equal(backend.requests.length, 0)
})

test('proxy SSE chunks arrive before the upstream stream ends and client abort cancels upstream', async (t) => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let abortResolve!: () => void
  const upstreamAborted = new Promise<void>((resolve) => { abortResolve = resolve })
  const backend = await startBackend(t, (request, response) => {
    if (request.url?.includes('/slow')) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: first\n\n')
      response.on('close', () => {
        if (!response.writableEnded) abortResolve()
      })
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    response.write('data: first\n\n')
    void gate.then(() => {
      response.write('data: second\n\n')
      response.end()
    })
  })
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, servicesUrl: backend.url })
  const target = new URL(`${bridge.url}/api/v1/events`)

  const streamed = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: Number(target.port),
      path: target.pathname,
      agent: false,
    }, resolve)
    request.on('error', reject)
    request.end()
  })
  assert.equal(streamed.statusCode, 200)
  const reader = streamed[Symbol.asyncIterator]()
  const first = await withTimeout(reader.next(), 3_000, 'the first SSE chunk never arrived')
  assert.equal(first.done, false)
  assert.equal(String(first.value), 'data: first\n\n')

  release()
  const rest: Buffer[] = []
  while (true) {
    const next = await withTimeout(reader.next(), 3_000, 'the SSE stream never ended')
    if (next.done) break
    rest.push(Buffer.from(next.value))
  }
  assert.equal(Buffer.concat(rest).toString('utf8'), 'data: second\n\n')

  const slowTarget = new URL(`${bridge.url}/api/v1/slow`)
  const clientRequest = httpRequest({
    hostname: slowTarget.hostname,
    port: Number(slowTarget.port),
    path: slowTarget.pathname,
    agent: false,
  }, (response) => {
    response.once('data', () => clientRequest.destroy())
    response.on('error', () => {})
  })
  clientRequest.on('error', () => {})
  clientRequest.end()
  await withTimeout(upstreamAborted, 3_000, 'the client abort never reached the upstream')
})

test('login start computes the S256 challenge and complete relays the login payload', async (t) => {
  const logs: string[] = []
  const backend = await startBackend(t, (_request, response, body, url) => {
    if (url.pathname.endsWith('/api/v1/agent-runtime/worker/ui-login')) {
      response.writeHead(201, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        data: {
          request_id: 'req-1',
          workspace_id: 'ws-1',
          authorize_url: 'https://firmngin.dev/dashboard/always-on/ui-login?request=req-1',
          expires_at: '2026-01-01T00:00:00Z',
        },
      }))
      return
    }
    if (url.pathname.endsWith('/api/v1/agent-runtime/worker/ui-login/token')) {
      const parsed = JSON.parse(body.toString('utf8'))
      if (parsed.code === 'bad-code') {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'INVALID_GRANT', message: 'The code is invalid', extra: 'hidden' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        user: { email: 'owner@example.test' },
        workspace_id: 'ws-1',
      }))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'NOT_FOUND', message: 'no such route' }))
  })
  const dir = makeUiDir(t)
  const bridge = await startUi(t, {
    dir,
    servicesUrl: `${backend.url}/base`,
    ui: { log: (line) => logs.push(line), workerToken: UI_WORKER_TOKEN },
  })
  const origin = bridge.url
  const redirectUri = `${bridge.url}/login/callback`

  const started = await postJson(
    bridge.url,
    '/ui/login/start',
    { code_verifier: VERIFIER, state: STATE, redirect_uri: redirectUri },
    { origin },
  )
  assert.equal(started.status, 200)
  assert.deepEqual(started.json, {
    authorize_url: 'https://firmngin.dev/dashboard/always-on/ui-login?request=req-1',
    workspace_id: 'ws-1',
    expires_at: '2026-01-01T00:00:00Z',
  })

  const startCall = backend.requests[0]
  assert.equal(startCall.path, '/base/api/v1/agent-runtime/worker/ui-login')
  assert.equal(startCall.headers.authorization, `Bearer ${UI_WORKER_TOKEN}`)
  const startBody = JSON.parse(startCall.body.toString('utf8'))
  const expectedChallenge = createHash('sha256').update(VERIFIER, 'utf8').digest('base64url')
  assert.equal(startBody.code_challenge, expectedChallenge)
  assert.equal(startBody.code_challenge.includes('='), false)
  assert.equal(startBody.state, STATE)
  assert.equal(startBody.redirect_uri, redirectUri)

  const completed = await postJson(
    bridge.url,
    '/ui/login/complete',
    { code: 'auth-code-1', code_verifier: VERIFIER },
    { origin },
  )
  assert.equal(completed.status, 200)
  assert.deepEqual(completed.json, {
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    user: { email: 'owner@example.test' },
    workspace_id: 'ws-1',
  })
  const tokenCall = backend.requests[1]
  assert.equal(tokenCall.path, '/base/api/v1/agent-runtime/worker/ui-login/token')
  assert.equal(tokenCall.headers.authorization, `Bearer ${UI_WORKER_TOKEN}`)
  assert.deepEqual(JSON.parse(tokenCall.body.toString('utf8')), {
    code: 'auth-code-1',
    code_verifier: VERIFIER,
  })

  // Backend errors relay status and only {error, message}.
  const failed = await postJson(
    bridge.url,
    '/ui/login/complete',
    { code: 'bad-code', code_verifier: VERIFIER },
    { origin },
  )
  assert.equal(failed.status, 400)
  assert.deepEqual(failed.json, { error: 'INVALID_GRANT', message: 'The code is invalid' })

  const allLogs = logs.join('\n')
  for (const secret of [UI_WORKER_TOKEN, VERIFIER, 'auth-code-1', 'bad-code']) {
    assert.equal(allLogs.includes(secret), false, `logs leaked ${secret}`)
  }
})

test('login endpoints validate Origin, content type, fields and body size', async (t) => {
  const backend = await startBackend(t, (_request, response) => {
    response.writeHead(201, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      data: {
        request_id: 'r',
        workspace_id: 'w',
        authorize_url: 'https://firmngin.dev/ui-login?request=r',
        expires_at: '2026-01-01T00:00:00Z',
      },
    }))
  })
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, servicesUrl: backend.url })
  const origin = bridge.url
  const valid = { code_verifier: VERIFIER, state: STATE, redirect_uri: `${bridge.url}/login/callback` }

  const badOrigin = await postJson(bridge.url, '/ui/login/start', valid, { origin: 'https://evil.example' })
  assert.equal(badOrigin.status, 403)
  assert.equal(badOrigin.json.error, 'FORBIDDEN')

  const missingOrigin = await postJson(bridge.url, '/ui/login/start', valid)
  assert.equal(missingOrigin.status, 403)

  const wrongRedirect = await postJson(
    bridge.url,
    '/ui/login/start',
    { ...valid, redirect_uri: 'https://other.example/login/callback' },
    { origin },
  )
  assert.equal(wrongRedirect.status, 400)
  assert.equal(wrongRedirect.json.error, 'INVALID_REDIRECT_URI')

  const wrongType = await rawRequest(bridge.url, '/ui/login/start', {
    method: 'POST',
    headers: { origin, 'content-type': 'text/plain' },
    body: JSON.stringify(valid),
  })
  assert.equal(wrongType.status, 415)

  const badVerifier = await postJson(
    bridge.url,
    '/ui/login/start',
    { ...valid, code_verifier: 'too-short' },
    { origin },
  )
  assert.equal(badVerifier.status, 400)
  assert.equal(badVerifier.json.error, 'INVALID_CODE_VERIFIER')

  const badState = await postJson(
    bridge.url,
    '/ui/login/start',
    { ...valid, state: 'short' },
    { origin },
  )
  assert.equal(badState.status, 400)
  assert.equal(badState.json.error, 'INVALID_STATE')

  const badJson = await postJson(bridge.url, '/ui/login/start', 'not-json', { origin })
  assert.equal(badJson.status, 400)
  assert.equal(badJson.json.error, 'INVALID_JSON')

  const oversize = await postJson(
    bridge.url,
    '/ui/login/start',
    { ...valid, padding: 'x'.repeat(9_000) },
    { origin },
  )
  assert.equal(oversize.status, 413)
  assert.equal(oversize.json.error, 'PAYLOAD_TOO_LARGE')

  const badComplete = await postJson(
    bridge.url,
    '/ui/login/complete',
    { code: '', code_verifier: VERIFIER },
    { origin },
  )
  assert.equal(badComplete.status, 400)
  assert.equal(badComplete.json.error, 'INVALID_CODE')

  assert.equal(backend.requests.length, 0)
})

test('login starts and completes are rate limited to 20 per minute', async (t) => {
  const backend = await startBackend(t, (_request, response, body, url) => {
    response.writeHead(url.pathname.endsWith('/token') ? 200 : 201, { 'content-type': 'application/json' })
    if (url.pathname.endsWith('/token')) {
      response.end(JSON.stringify({ access_token: 'a', refresh_token: 'r', user: {}, workspace_id: 'w' }))
    } else {
      response.end(JSON.stringify({
        data: {
          request_id: 'r',
          workspace_id: 'w',
          authorize_url: 'https://firmngin.dev/ui-login?request=r',
          expires_at: '2026-01-01T00:00:00Z',
        },
      }))
    }
    void body
  })
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, servicesUrl: backend.url })
  const origin = bridge.url
  const startBody = { code_verifier: VERIFIER, state: STATE, redirect_uri: `${bridge.url}/login/callback` }
  const completeBody = { code: 'code-1', code_verifier: VERIFIER }

  for (let index = 0; index < 20; index += 1) {
    const response = await postJson(bridge.url, '/ui/login/start', startBody, { origin })
    assert.equal(response.status, 200, `start ${index + 1} failed`)
  }
  const limitedStart = await postJson(bridge.url, '/ui/login/start', startBody, { origin })
  assert.equal(limitedStart.status, 429)
  assert.equal(limitedStart.json.error, 'RATE_LIMITED')

  for (let index = 0; index < 20; index += 1) {
    const response = await postJson(bridge.url, '/ui/login/complete', completeBody, { origin })
    assert.equal(response.status, 200, `complete ${index + 1} failed`)
  }
  const limitedComplete = await postJson(bridge.url, '/ui/login/complete', completeBody, { origin })
  assert.equal(limitedComplete.status, 429)
  assert.equal(limitedComplete.json.error, 'RATE_LIMITED')

  assert.equal(backend.requests.filter((request) => request.path.endsWith('/ui-login')).length, 20)
  assert.equal(backend.requests.filter((request) => request.path.endsWith('/token')).length, 20)
})

test('the proxy caps request bodies at 25 MB', async (t) => {
  const backend = await startBackend(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ok":true}')
  })
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, servicesUrl: backend.url })
  const declaredTooLarge = String(25 * 1024 * 1024 + 1)
  const response = await withTimeout(
    rawRequest(bridge.url, '/api/v1/big', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': declaredTooLarge },
    }),
    3_000,
    'the oversized request was not refused',
  )
  assert.equal(response.status, 413)
  assert.equal(JSON.parse(response.body.toString('utf8')).error, 'PAYLOAD_TOO_LARGE')
  assert.equal(backend.requests.length, 0)
})

test('the connect page stays local and shows this runtime MCP endpoint, never the token', async (t) => {
  const dir = makeUiDir(t)
  const bridge = await startUi(t, { dir, ui: { mcpEnabled: true } })
  const page = await rawRequest(bridge.url, '/chats/dashboard/always-on/connect', {
    headers: { accept: 'text/html', host: `127.0.0.1:${new URL(bridge.url).port}` },
  })
  assert.equal(page.status, 200)
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.equal(page.headers['x-frame-options'], 'DENY')
  const html = page.body.toString('utf8')
  assert.match(html, /\/mcp/)
  assert.match(html, /MCP_TOKEN/)
  assert.equal(html.includes('firmngin.dev'), false, 'the local page never sends the owner to firmngin.dev')
  // The SPA's own link uses client-side routing, which the bundle answers with
  // the catch-all that redirects to firmngin.dev. The served shell must
  // intercept that click and let the local page load (full navigation).
  const dir2 = makeUiDir(t, {
    'index.html': '<!doctype html><html><head></head><body><script>window.__NUXT__={}</script></body></html>',
  })
  const nuxtBridge = await startUi(t, { dir: dir2 })
  const shell = await rawRequest(nuxtBridge.url, '/chats', { headers: { accept: 'text/html' } })
  const shellHtml = shell.body.toString('utf8')
  assert.ok(shellHtml.includes('/dashboard/always-on/connect'), 'shell guards the connect link')
  assert.ok(shellHtml.includes('location.assign') || shellHtml.includes('location.href'), 'the guard navigates')
  // A disabled MCP still explains how to turn it on instead of redirecting away.
  const off = await startUi(t, { dir })
  const offPage = await rawRequest(off.url, '/chats/dashboard/always-on/connect', { headers: { accept: 'text/html' } })
  assert.equal(offPage.status, 200)
  assert.match(offPage.body.toString('utf8'), /MCP_TOKEN/)
})

test('workspace static assets never intercept local chat or its authenticated API', async t => {
  const bridge = await startUi(t, { dir: makeUiDir(t), ui: { localChatEnabled: true } })
  for (const path of ['/local/chats', '/local/chat.js', '/local/v1/agents']) {
    const response = await rawRequest(bridge.url, path)
    assert.equal(JSON.parse(response.body.toString('utf8')).path, path)
  }
})
