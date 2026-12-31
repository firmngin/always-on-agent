/**
 * The bundled Always-On chat UI, mounted at `/chats` in front of the Worker on
 * the same node:http listener. `/` is left to the Worker (landing page or
 * health JSON); the chat shell, its login relays and the same-origin `/api/v1/*`
 * proxy live under `/chats` and `/ui`.
 *
 * The image ships the dashboard's own Vue build as static files. This handler
 * serves that SPA, brokers the "Sign in with Firmngin" PKCE exchange with the
 * worker token over the server side only, and reverse-proxies same-origin
 * `/api/v1/*` calls to `URL_SERVICES`. It works on node req/res directly
 * (streams, no `Request`/`Response` bridge) so event streams flush per chunk;
 * everything it does not own falls through to the Worker unchanged.
 */

import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, realpathSync, statSync, type Stats } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import {
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { extname, join, relative, resolve, sep } from 'node:path'
import { Transform, type Readable, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { ANALYTICS_RANGE_KEYS, DEFAULT_ANALYTICS_RANGE, isAnalyticsRange, type AnalyticsOverview } from './analytics.ts'
import { ANALYTICS_PAGE_HTML } from './analytics-page.ts'
import type { OpenRouterCredits } from './credits.ts'

/** Returns true when the request was answered; false falls through to the Worker. */
export type UiHandler = (request: IncomingMessage, response: ServerResponse) => Promise<boolean>

export interface UiOptions {
  enabled: boolean
  dir: string
  dashboardUrl: string
  regionCode: string | null
  servicesUrl: string
  workerToken: string
  log?: (line: string) => void
  version?: string
  build?: string
  analytics?: { overview(range: string): AnalyticsOverview } | null
  credits?: { get(): Promise<OpenRouterCredits> } | null
  localChatEnabled?: boolean
  /** Answer /api/v1/always-on/* from local SQLite ahead of the cloud proxy. */
  localFirst?: boolean
  /** The local-first dashboard handler; answers a request when it returns true. */
  localDashboard?: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>
  /** The local MCP endpoint is enabled (MCP_TOKEN set); the connect page names it. */
  mcpEnabled?: boolean
}

const LOGIN_BODY_LIMIT = 8 * 1024
const PROXY_BODY_LIMIT = 25 * 1024 * 1024
const LOGIN_RATE_LIMIT = 20
const LOGIN_RATE_WINDOW_MS = 60_000
const LOGIN_UPSTREAM_TIMEOUT_MS = 15_000
const MAX_PATH_DECODE_DEPTHS = 8
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/
const STATE_RE = /^[A-Za-z0-9_-]{16,256}$/
const UI_LOGIN_PATH = '/api/v1/agent-runtime/worker/ui-login'
const UI_LOGIN_TOKEN_PATH = `${UI_LOGIN_PATH}/token`
const CHAT_PATH = '/chats'
const CHAT_PATH_PREFIX = `${CHAT_PATH}/`
const LOGIN_SPA_PATHS = new Set(['/login', '/login/callback'])
/** The SPA's route name for connecting external (MCP) clients, served locally. */
const CONNECT_PAGE_PATH = `${CHAT_PATH}/dashboard/always-on/connect`

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
}

const DROP_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'cookie',
  'origin',
  'referer',
])

const DROP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'set-cookie',
  'set-cookie2',
])

interface JsonBodySuccess {
  ok: true
  value: unknown
}

interface JsonBodyFailure {
  ok: false
  status: number
  error: string
  message: string
  aborted?: boolean
}

type JsonBodyResult = JsonBodySuccess | JsonBodyFailure

type BackendResult =
  | { ok: true; status: number; text: string }
  | { ok: false; status: number; error: string; message: string }

export function createUi(options: UiOptions): UiHandler | null {
  const log = options.log ?? (() => {})
  if (!options.enabled) return null

  let realRoot: string
  let chatIndexBody: Buffer
  let chatIndexEtag: string
  try {
    realRoot = realpathSync(options.dir)
    const realIndex = realpathSync(join(realRoot, 'index.html'))
    if (!isInside(realRoot, realIndex)) throw new Error('index.html resolves outside UI_DIR')
    if (!statSync(realIndex).isFile()) throw new Error('index.html is not a file')
    chatIndexBody = Buffer.from(rewriteIndexHtml(readFileSync(realIndex, 'utf8'), CHAT_PATH), 'utf8')
    const indexStat = statSync(realIndex)
    chatIndexEtag = `"${chatIndexBody.length.toString(16)}-${Math.trunc(indexStat.mtimeMs).toString(16)}"`
  } catch {
    log('Chat UI disabled: index.html not found in UI_DIR. Run "fngin update" to install it.')
    return null
  }

  const services = new URL(options.servicesUrl)
  const servicesBasePath = services.pathname.replace(/\/+$/, '')
  const loginStarts: number[] = []
  const loginCompletes: number[] = []

  function backendUrl(path: string): URL {
    const url = new URL(services.origin)
    url.pathname = `${servicesBasePath}${path}`
    return url
  }

  async function callBackend(path: string, body: unknown): Promise<BackendResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), LOGIN_UPSTREAM_TIMEOUT_MS)
    timer.unref?.()
    try {
      const upstream = await fetch(backendUrl(path), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.workerToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: controller.signal,
      })
      const text = await upstream.text()
      if (!upstream.ok) {
        const relayed = relayBackendError(upstream.status, text)
        return { ok: false, status: relayed.status, error: relayed.error, message: relayed.message }
      }
      return { ok: true, status: upstream.status, text }
    } catch {
      if (controller.signal.aborted) {
        return { ok: false, status: 504, error: 'UPSTREAM_TIMEOUT', message: 'The Firmngin service timed out' }
      }
      return { ok: false, status: 502, error: 'UPSTREAM_UNAVAILABLE', message: 'The Firmngin service is unavailable' }
    } finally {
      clearTimeout(timer)
    }
  }

  async function handleLoginStart(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if ((request.method || '').toUpperCase() !== 'POST') {
      sendError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' })
      return
    }
    const origin = requestOrigin(request)
    if (!origin) {
      sendError(response, 403, 'FORBIDDEN', 'Origin must match Host')
      return
    }
    if (!isJsonContentType(request)) {
      sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
      return
    }
    if (!allowRate(loginStarts)) {
      sendError(response, 429, 'RATE_LIMITED', 'Too many login attempts; try again later', { 'retry-after': '60' })
      return
    }
    const body = await readJsonBody(request, LOGIN_BODY_LIMIT)
    if (!body.ok) {
      if (body.aborted) {
        response.destroy()
        return
      }
      sendError(response, body.status, body.error, body.message, body.status === 413 ? { connection: 'close' } : {})
      return
    }
    if (!isRecord(body.value)) {
      sendError(response, 400, 'INVALID_REQUEST', 'Body must be a JSON object')
      return
    }
    const { code_verifier: codeVerifier, state, redirect_uri: redirectUri } = body.value
    if (typeof codeVerifier !== 'string' || !VERIFIER_RE.test(codeVerifier)) {
      sendError(response, 400, 'INVALID_CODE_VERIFIER', 'code_verifier must be 43-128 characters of [A-Za-z0-9._~-]')
      return
    }
    if (typeof state !== 'string' || !STATE_RE.test(state)) {
      sendError(response, 400, 'INVALID_STATE', 'state must be 16-256 characters of [A-Za-z0-9_-]')
      return
    }
    if (typeof redirectUri !== 'string') {
      sendError(response, 400, 'INVALID_REDIRECT_URI', 'redirect_uri must be a URL')
      return
    }
    let redirect: URL
    try {
      redirect = new URL(redirectUri)
    } catch {
      sendError(response, 400, 'INVALID_REDIRECT_URI', 'redirect_uri must be a URL')
      return
    }
    if (
      (redirect.protocol !== 'http:' && redirect.protocol !== 'https:')
      || redirect.origin.toLowerCase() !== origin.origin.toLowerCase()
    ) {
      sendError(response, 400, 'INVALID_REDIRECT_URI', 'redirect_uri origin must match Origin')
      return
    }

    const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url')
    const result = await callBackend(UI_LOGIN_PATH, {
      code_challenge: codeChallenge,
      state,
      redirect_uri: redirectUri,
    })
    if (!result.ok) {
      sendError(response, result.status, result.error, result.message)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(result.text)
    } catch {
      parsed = null
    }
    const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
    if (
      !data
      || typeof data.authorize_url !== 'string'
      || typeof data.workspace_id !== 'string'
      || data.expires_at === undefined
    ) {
      sendError(response, 502, 'UPSTREAM_ERROR', 'The Firmngin service returned an invalid login response')
      return
    }
    sendJson(response, 200, {
      authorize_url: data.authorize_url,
      workspace_id: data.workspace_id,
      expires_at: data.expires_at,
    })
  }

  async function handleLoginComplete(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if ((request.method || '').toUpperCase() !== 'POST') {
      sendError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' })
      return
    }
    const origin = requestOrigin(request)
    if (!origin) {
      sendError(response, 403, 'FORBIDDEN', 'Origin must match Host')
      return
    }
    if (!isJsonContentType(request)) {
      sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
      return
    }
    if (!allowRate(loginCompletes)) {
      sendError(response, 429, 'RATE_LIMITED', 'Too many login attempts; try again later', { 'retry-after': '60' })
      return
    }
    const body = await readJsonBody(request, LOGIN_BODY_LIMIT)
    if (!body.ok) {
      if (body.aborted) {
        response.destroy()
        return
      }
      sendError(response, body.status, body.error, body.message, body.status === 413 ? { connection: 'close' } : {})
      return
    }
    if (!isRecord(body.value)) {
      sendError(response, 400, 'INVALID_REQUEST', 'Body must be a JSON object')
      return
    }
    const { code, code_verifier: codeVerifier } = body.value
    if (typeof code !== 'string' || code.length === 0 || code.length > 2048 || /[\u0000-\u001f\u007f]/.test(code)) {
      sendError(response, 400, 'INVALID_CODE', 'code must be a non-empty authorization code')
      return
    }
    if (typeof codeVerifier !== 'string' || !VERIFIER_RE.test(codeVerifier)) {
      sendError(response, 400, 'INVALID_CODE_VERIFIER', 'code_verifier must be 43-128 characters of [A-Za-z0-9._~-]')
      return
    }

    const result = await callBackend(UI_LOGIN_TOKEN_PATH, { code, code_verifier: codeVerifier })
    if (!result.ok) {
      sendError(response, result.status, result.error, result.message)
      return
    }
    if (response.headersSent || response.destroyed) {
      if (!response.writableEnded) response.destroy()
      return
    }
    const headers: OutgoingHttpHeaders = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(result.text),
    }
    response.writeHead(result.status, headers)
    response.end(result.text)
  }

  async function handleStatic(
    request: IncomingMessage,
    response: ServerResponse,
    rawPath: string,
    method: string,
  ): Promise<boolean> {
    const acceptHtml = acceptsHtml(request.headers.accept)
    let decoded: string
    try {
      decoded = decodeURIComponent(rawPath)
    } catch {
      sendError(response, 400, 'INVALID_PATH', 'Invalid path')
      return true
    }
    if (decoded === '/') return false
    if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..')) {
      sendError(response, 400, 'INVALID_PATH', 'Invalid path')
      return true
    }
    if (decoded === '/index.html' || decoded === '/200.html') {
      response.writeHead(302, { location: CHAT_PATH, 'cache-control': 'no-store' })
      response.end()
      return true
    }
    const isNuxt = decoded === '/_nuxt' || decoded.startsWith('/_nuxt/')
    if (hasDotSegment(decoded)) {
      sendError(response, 404, 'NOT_FOUND', 'Not found')
      return true
    }
    const resolved = resolve(realRoot, `.${decoded}`)
    if (!isInside(realRoot, resolved)) {
      sendError(response, 400, 'INVALID_PATH', 'Invalid path')
      return true
    }
    let target: string | null = null
    let info: Stats | null = null
    try {
      const realTarget = await realpath(resolved)
      const realRelative = relative(realRoot, realTarget).split(sep).join('/')
      if (isInside(realRoot, realTarget) && !hasDotSegment(realRelative)) {
        const fileStat = await stat(realTarget)
        if (fileStat.isFile()) {
          target = realTarget
          info = fileStat
        }
      }
    } catch {
      // Missing file: SPA fallback (or 404) below.
    }
    if (target && info) {
      await sendStaticFile(request, response, decoded, target, info, isNuxt)
      return true
    }
    if (isNuxt) {
      sendError(response, 404, 'NOT_FOUND', 'Not found')
      return true
    }
    if (decoded === '/api' || decoded.startsWith('/api/')) {
      sendError(response, 404, 'NOT_FOUND', 'Not found')
      return true
    }
    // A missing file path is a 404, never the SPA shell: only extensionless
    // routes (with or without a query, already stripped from rawPath) fall back.
    const lastSegment = decoded.split('/').filter(Boolean).at(-1) ?? ''
    if (lastSegment && extname(lastSegment) !== '') {
      sendError(response, 404, 'NOT_FOUND', 'Not found')
      return true
    }
    if ((method === 'GET' || method === 'HEAD') && acceptHtml && isChatSpaRoute(decoded)) {
      await serveIndex(request, response)
      return true
    }
    sendError(response, 404, 'NOT_FOUND', 'Not found')
    return true
  }

  async function serveIndex(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const headers: OutgoingHttpHeaders = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      etag: chatIndexEtag,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
    }
    if (etagMatches(request.headers['if-none-match'], chatIndexEtag)) {
      response.writeHead(304, headers)
      response.end()
      return
    }
    headers['content-length'] = String(chatIndexBody.length)
    response.writeHead(200, headers)
    if ((request.method || '').toUpperCase() === 'HEAD') {
      response.end()
      return
    }
    response.end(chatIndexBody)
  }

  async function sendStaticFile(
    request: IncomingMessage,
    response: ServerResponse,
    decodedPath: string,
    filePath: string,
    fileStat: Stats,
    immutable: boolean,
  ): Promise<void> {
    let servedPath = filePath
    let servedStat = fileStat
    let encoding: string | null = null
    const acceptEncoding = request.headers['accept-encoding']
    const candidates: Array<[string, string]> = []
    if (acceptsEncoding(acceptEncoding, 'br')) candidates.push(['.br', 'br'])
    if (acceptsEncoding(acceptEncoding, 'gzip')) candidates.push(['.gz', 'gzip'])
    for (const [suffix, name] of candidates) {
      const sibling = `${filePath}${suffix}`
      try {
        const realSibling = await realpath(sibling)
        const realRelative = relative(realRoot, realSibling).split(sep).join('/')
        if (!isInside(realRoot, realSibling) || hasDotSegment(realRelative)) continue
        const siblingStat = await stat(realSibling)
        if (!siblingStat.isFile()) continue
        servedPath = realSibling
        servedStat = siblingStat
        encoding = name
        break
      } catch {
        // No precompressed sibling.
      }
    }

    const contentType = contentTypeFor(decodedPath)
    const etag = `"${servedStat.size.toString(16)}-${Math.trunc(servedStat.mtimeMs).toString(16)}"`
    const headers: OutgoingHttpHeaders = {
      'content-type': contentType,
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      etag,
      vary: 'Accept-Encoding',
    }
    if (contentType.startsWith('text/html')) {
      headers['x-content-type-options'] = 'nosniff'
      headers['referrer-policy'] = 'no-referrer'
      headers['x-frame-options'] = 'DENY'
      headers['content-security-policy'] = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'"
    }
    if (encoding) headers['content-encoding'] = encoding

    if (etagMatches(request.headers['if-none-match'], etag)) {
      response.writeHead(304, headers)
      response.end()
      return
    }
    headers['content-length'] = String(servedStat.size)
    response.writeHead(200, headers)
    if ((request.method || '').toUpperCase() === 'HEAD') {
      response.end()
      return
    }
    try {
      await pipeline(createReadStream(servedPath), response)
    } catch {
      if (!response.writableEnded) response.destroy()
    }
  }

  function proxyApi(
    request: IncomingMessage,
    response: ServerResponse,
    rawPath: string,
    rawSearch: string,
  ): void {
    const chain = decodePathForms(rawPath)
    const verdict = classifyPathForms(chain.forms)
    if (verdict === 'forbidden') {
      sendError(response, 404, 'NOT_FOUND', 'Not found')
      return
    }
    if (verdict === 'invalid' || chain.malformed) {
      sendError(response, 400, 'INVALID_PATH', 'Invalid path')
      return
    }
    const method = (request.method || 'GET').toUpperCase()
    // Forward the original (still percent-encoded) path; only validate the
    // decoded forms. The setter preserves valid escapes like %2F and %25, and
    // the assertion below keeps the target path inside the API prefix.
    const target = new URL(services.origin)
    target.pathname = `${servicesBasePath}${rawPath}`
    target.search = rawSearch
    const apiRoot = `${servicesBasePath}/api/v1`
    const apiPrefix = `${apiRoot}/`
    if (target.origin !== services.origin || (target.pathname !== apiRoot && !target.pathname.startsWith(apiPrefix))) {
      sendError(response, 400, 'INVALID_PATH', 'Invalid path')
      return
    }

    const contentLength = request.headers['content-length']
    const declaredLength = contentLength !== undefined ? Number(contentLength) : Number.NaN
    if (Number.isFinite(declaredLength) && declaredLength > PROXY_BODY_LIMIT) {
      sendError(response, 413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 25 MB', { connection: 'close' })
      if (!request.complete) request.resume()
      return
    }

    const outHeaders: OutgoingHttpHeaders = {}
    const connectionTokens = new Set(tokenizeConnection(request.headers.connection))
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined) continue
      const lower = name.toLowerCase()
      if (DROP_REQUEST_HEADERS.has(lower) || connectionTokens.has(lower)) continue
      outHeaders[lower] = value
    }

    response.socket?.setNoDelay(true)
    let upstreamAborted = false
    const upstreamReq = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, {
      method,
      headers: outHeaders,
    })
    const abortUpstream = () => {
      upstreamAborted = true
      upstreamReq.destroy()
    }
    const onClose = () => {
      if (!response.writableEnded) abortUpstream()
    }
    response.on('close', onClose)

    upstreamReq.on('response', (upstreamRes) => {
      if (upstreamAborted || response.destroyed) {
        upstreamRes.resume()
        return
      }
      const status = upstreamRes.statusCode ?? 502
      const encoding = String(upstreamRes.headers['content-encoding'] || '').trim().toLowerCase()
      const decoder = decoderFor(encoding)
      const passthroughEncoding = encoding !== '' && encoding !== 'identity' && !decoder
      const headers: OutgoingHttpHeaders = {}
      const connectionTokens = new Set(tokenizeConnection(upstreamRes.headers.connection))
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue
        const lower = name.toLowerCase()
        if (DROP_RESPONSE_HEADERS.has(lower) || connectionTokens.has(lower) || lower.startsWith('access-control-')) continue
        if (!passthroughEncoding && (lower === 'content-encoding' || lower === 'content-length')) continue
        headers[lower] = value
      }
      if (upstreamRes.statusMessage) response.writeHead(status, upstreamRes.statusMessage, headers)
      else response.writeHead(status, headers)
      response.flushHeaders()

      if (status === 204 || status === 304 || method === 'HEAD') {
        upstreamRes.resume()
        response.end()
        return
      }

      let source: Readable = upstreamRes
      if (decoder) {
        upstreamRes.pipe(decoder)
        source = decoder
      }
      const onStreamError = () => {
        upstreamRes.destroy()
        decoder?.destroy()
        if (!response.writableEnded) response.destroy()
      }
      upstreamRes.on('error', onStreamError)
      decoder?.on('error', onStreamError)
      response.on('close', () => {
        upstreamRes.destroy()
        decoder?.destroy()
      })
      source.pipe(response)
    })

    upstreamReq.on('error', () => {
      if (upstreamAborted || response.destroyed) return
      if (!response.headersSent) {
        sendError(response, 502, 'UPSTREAM_UNAVAILABLE', 'The Firmngin service is unavailable', { connection: 'close' })
      } else if (!response.writableEnded) {
        response.destroy()
      }
    })

    if (method === 'GET' || method === 'HEAD') {
      upstreamReq.end()
      return
    }

    let total = 0
    let handled = false
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
        total += chunk.length
        if (total > PROXY_BODY_LIMIT) {
          callback(Object.assign(new Error('request body too large'), { code: 'ETOOBIG' }))
          return
        }
        callback(null, chunk)
      },
    })
    const failTooLarge = () => {
      if (handled) return
      handled = true
      upstreamAborted = true
      upstreamReq.destroy()
      limiter.destroy()
      request.unpipe(limiter)
      if (!response.headersSent) {
        sendError(response, 413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 25 MB', { connection: 'close' })
      } else if (!response.writableEnded) {
        response.destroy()
      }
      if (!request.complete) request.resume()
    }
    limiter.on('error', failTooLarge)
    request.on('error', () => {
      handled = true
      upstreamAborted = true
      upstreamReq.destroy()
      limiter.destroy()
    })
    request.on('aborted', () => {
      handled = true
      upstreamAborted = true
      upstreamReq.destroy()
      limiter.destroy()
      if (!response.writableEnded) response.destroy()
    })
    request.pipe(limiter)
    limiter.pipe(upstreamReq)
  }

  return async function handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const rawUrl = request.url || '/'
    const queryIndex = rawUrl.indexOf('?')
    const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex)
    const rawSearch = queryIndex === -1 ? '' : rawUrl.slice(queryIndex)
    const method = (request.method || 'GET').toUpperCase()

    // Signed Worker routes stay untouched.
    if (rawPath === '/v1' || rawPath.startsWith('/v1/')) return false
    const chain = decodePathForms(rawPath)
    if (chain.forms.some((form) => form === '/v1' || form.startsWith('/v1/'))) return false

    // Validate every decoding depth without rewriting the path. The
    // worker-token surface stays 404; dot segments, backslashes, NULs and
    // paths that never settle are invalid.
    const verdict = classifyPathForms(chain.forms)
    if (verdict === 'forbidden') {
      sendError(response, 404, 'NOT_FOUND', 'Not found')
      return true
    }
    if (verdict === 'invalid' || chain.malformed) {
      sendError(response, 400, 'INVALID_PATH', 'Invalid path')
      return true
    }

    if (isApiV1(rawPath) || chain.forms.some(isApiV1)) {
      if (options.localFirst && options.localDashboard && routeHitsLocalAlwaysOn(chain)) {
        // A browser state-changing call on the local-first surface must be same
        // origin: an Origin that names another host is refused before auth.
        if (method !== 'GET' && method !== 'HEAD') {
          const rawOrigin = firstHeader(request.headers.origin)
          if (rawOrigin !== undefined && !requestOrigin(request)) {
            sendError(response, 403, 'FORBIDDEN', 'Origin must match Host')
            return true
          }
        }
        const handled = await options.localDashboard(request, response).catch((error) => {
          log(`local dashboard failed: ${error instanceof Error ? error.message : String(error)}`)
          if (!response.headersSent) {
            sendError(response, 500, 'INTERNAL_ERROR', 'Failed to process data agent request')
          } else if (!response.writableEnded) {
            response.destroy()
          }
          return true
        })
        if (handled) return true
        // LOCAL_FIRST=1 is on: a local-first path never reaches the cloud, even
        // when the local handler declined it.
        sendError(response, 501, 'LOCAL_NOT_SUPPORTED', 'This action is not available in local-first mode')
        return true
      }
      proxyApi(request, response, rawPath, rawSearch)
      return true
    }

    const routePath = chain.firstDecoded ?? rawPath
    if (routePath.startsWith('/local/')) return false
    if (routePath === '/ui/config') {
      if (method !== 'GET') {
        sendError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' })
        return true
      }
      const config: Record<string, unknown> = {
        dashboard_url: options.dashboardUrl,
        services_url: options.servicesUrl,
        region_code: options.regionCode,
      }
      if (options.version !== undefined) config.version = options.version
      if (options.build) config.build = options.build
      if (options.localChatEnabled) config.local_chat_enabled = true
      if (options.analytics) config.analytics_url = '/ui/analytics'
      sendJson(response, 200, config)
      return true
    }
    if (routePath === CONNECT_PAGE_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, HEAD' })
        return true
      }
      sendConnectPage(request, response, options.mcpEnabled === true, method === 'HEAD')
      return true
    }
    if (routePath === '/ui/login/start') {
      await handleLoginStart(request, response)
      return true
    }
    if (routePath === '/ui/login/complete') {
      await handleLoginComplete(request, response)
      return true
    }
    if (routePath === '/ui/analytics') {
      if (!options.analytics) {
        sendError(response, 404, 'NOT_FOUND', 'Not found')
        return true
      }
      if (method !== 'GET' && method !== 'HEAD') {
        sendError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, HEAD' })
        return true
      }
      sendAnalyticsPage(response, method === 'HEAD')
      return true
    }
    if (routePath === '/ui/analytics/api/overview') {
      if (!options.analytics) {
        sendError(response, 404, 'NOT_FOUND', 'Not found')
        return true
      }
      if (method !== 'GET') {
        sendError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' })
        return true
      }
      const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch)
      const requested = params.get('range')
      const range = requested === null || requested === '' ? DEFAULT_ANALYTICS_RANGE : requested
      if (!isAnalyticsRange(range)) {
        sendError(response, 400, 'INVALID_RANGE', `range must be one of ${ANALYTICS_RANGE_KEYS.join(', ')}`)
        return true
      }
      try {
        sendJson(response, 200, options.analytics.overview(range))
      } catch (error) {
        log(`analytics overview failed: ${error instanceof Error ? error.message : String(error)}`)
        sendError(response, 500, 'ANALYTICS_ERROR', 'Could not read analytics')
      }
      return true
    }
    if (routePath === '/ui/analytics/api/credits') {
      if (!options.analytics) {
        sendError(response, 404, 'NOT_FOUND', 'Not found')
        return true
      }
      if (method !== 'GET') {
        sendError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' })
        return true
      }
      if (!options.credits) {
        sendError(response, 404, 'NOT_FOUND', 'Not found')
        return true
      }
      try {
        sendJson(response, 200, await options.credits.get())
      } catch (error) {
        log(`analytics credits failed: ${error instanceof Error ? error.message : String(error)}`)
        sendError(response, 500, 'CREDITS_ERROR', 'Could not read OpenRouter credits')
      }
      return true
    }
    if (routePath === '/analytics' && options.analytics && (method === 'GET' || method === 'HEAD')) {
      response.writeHead(302, { location: '/ui/analytics', 'cache-control': 'no-store' })
      response.end()
      return true
    }
    if (routePath === '/ui' || routePath.startsWith('/ui/')) {
      sendError(response, 404, 'NOT_FOUND', 'Not found')
      return true
    }

    if (method !== 'GET' && method !== 'HEAD') return false
    return await handleStatic(request, response, rawPath, method)
  }
}

function sendAnalyticsPage(response: ServerResponse, headOnly: boolean): void {
  if (response.destroyed || response.headersSent) {
    if (!response.writableEnded) response.destroy()
    return
  }
  const body = Buffer.from(ANALYTICS_PAGE_HTML, 'utf8')
  const headers: OutgoingHttpHeaders = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
    'content-length': String(body.length),
  }
  response.writeHead(200, headers)
  if (headOnly) response.end()
  else response.end(body)
}

/**
 * The local "Connect external agents" page: the SPA's catch-all redirects this
 * route to the Firmngin dashboard, so the self-host runtime answers it itself
 * with this instance's own MCP endpoint. Static HTML, strict CSP, no token in
 * the page — the owner copies it from MCP_TOKEN.
 */
function sendConnectPage(
  request: IncomingMessage,
  response: ServerResponse,
  mcpEnabled: boolean,
  headOnly: boolean,
): void {
  const host = String(firstHeader(request.headers.host) || '').trim()
  const forwardedProto = String(firstHeader(request.headers['x-forwarded-proto']) || '').split(',')[0].trim()
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : 'http'
  const origin = host && !/[\s/@?#\\]/.test(host) ? `${proto}://${host}` : 'http://localhost:8787'
  const endpoint = `${origin}/mcp`
  const status = mcpEnabled
    ? 'The local MCP server is enabled. Set MCP_TOKEN to change the Bearer token.'
    : 'The local MCP server is off. Add MCP_TOKEN (32+ printable ASCII characters, no spaces) to .env and restart, then use the endpoint below with that token.'
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect external agents — Always-On Agent</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --surface:#fff; --border:#d5dae2; --text:#151922; --muted:#5c6678; --accent:#2563eb; --code:#eef2f7 }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1218; --surface:#171b24; --border:#2b3240; --text:#eef1f6; --muted:#98a2b3; --accent:#3b82f6; --code:#0b0e14 } }
  * { box-sizing: border-box }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 system-ui,-apple-system,sans-serif }
  main { max-width:44rem; margin:0 auto; padding:1.5rem 1.25rem 3rem }
  h1 { margin:0 0 .25rem; font-size:1.2rem; letter-spacing:-.01em }
  p { margin:.6rem 0 }
  .card { background:var(--surface); border:1px solid var(--border); border-radius:.6rem; padding:1rem 1.15rem; margin:1rem 0 }
  .state { display:inline-block; font-size:.78rem; padding:.15rem .55rem; border-radius:999px; border:1px solid currentColor }
  .state.on { color:#15803d } .state.off { color:#b45309 }
  ol { padding-left:1.25rem; margin:.5rem 0 0 } li { margin:.45rem 0 }
  code { background:var(--code); border:1px solid var(--border); border-radius:.35rem; padding:.1rem .35rem; font-size:.9em; word-break:break-all }
  pre { margin:.4rem 0; background:var(--code); border:1px solid var(--border); border-radius:.45rem; padding:.55rem .7rem; overflow-x:auto; font-size:.88rem }
  pre code { background:none; border:0; padding:0 }
  a { color:var(--accent) }
  nav { display:flex; gap:.85rem; margin-top:1.25rem; font-size:.88rem; flex-wrap:wrap }
</style>
</head><body><main>
<h1>Connect external agents</h1>
<p>Point an MCP client (Claude, ChatGPT, or any MCP-compatible client) at this runtime. Turns run here, on your own machine and provider.</p>
<div class="card">
  <span class="state ${mcpEnabled ? 'on' : 'off'}">${mcpEnabled ? 'MCP server is on' : 'MCP server is off'}</span>
  <p>${status}</p>
</div>
<div class="card">
  <ol>
    <li>Add a remote MCP server in your client.</li>
    <li>Server URL:
      <pre><code>${endpoint}</code></pre>
    </li>
    <li>Authorization header:
      <pre><code>Authorization: Bearer &lt;your MCP_TOKEN&gt;</code></pre>
    </li>
    <li>Call <code>run_agent</code> with <code>{"prompt": "..."}</code> — optional <code>thread</code> keeps a conversation, optional <code>id</code> makes a retry safe. <code>list_agents</code> lists the configured agent.</li>
  </ol>
</div>
<p>This endpoint is served by this instance only. Nothing is sent to a remote dashboard.</p>
<nav><a href="/chats">Back to chats</a><a href="/ui/analytics">Analytics</a></nav>
</main></body></html>`
  const body = Buffer.from(html, 'utf8')
  const headers: OutgoingHttpHeaders = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    'content-length': String(body.length),
  }
  if (response.destroyed || response.headersSent) {
    if (!response.writableEnded) response.destroy()
    return
  }
  response.writeHead(200, headers)
  if (headOnly) response.end()
  else response.end(body)
}

function allowRate(times: number[]): boolean {
  const now = Date.now()
  while (times.length && now - times[0] >= LOGIN_RATE_WINDOW_MS) times.shift()
  if (times.length >= LOGIN_RATE_LIMIT) return false
  times.push(now)
  return true
}

function readJsonBody(request: IncomingMessage, limit: number): Promise<JsonBodyResult> {
  const contentLength = request.headers['content-length']
  if (contentLength !== undefined) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > limit) {
      request.resume()
      return Promise.resolve({
        ok: false,
        status: 413,
        error: 'PAYLOAD_TOO_LARGE',
        message: `Body must be at most ${limit} bytes`,
      })
    }
  }
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let finished = false
    const finish = (result: JsonBodyResult) => {
      if (finished) return
      finished = true
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', onError)
      request.off('aborted', onAborted)
      resolvePromise(result)
    }
    const onData = (chunk: Buffer) => {
      total += chunk.length
      if (total > limit) {
        finish({
          ok: false,
          status: 413,
          error: 'PAYLOAD_TOO_LARGE',
          message: `Body must be at most ${limit} bytes`,
        })
        request.resume()
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        finish({ ok: false, status: 400, error: 'INVALID_JSON', message: 'Body must be valid JSON' })
        return
      }
      finish({ ok: true, value })
    }
    const onError = () => {
      finish({ ok: false, status: 400, error: 'INVALID_REQUEST', message: 'Could not read request body', aborted: true })
    }
    const onAborted = () => {
      finish({ ok: false, status: 400, error: 'INVALID_REQUEST', message: 'Request aborted', aborted: true })
    }
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', onError)
    request.on('aborted', onAborted)
  })
}

function requestOrigin(request: IncomingMessage): URL | null {
  const rawOrigin = firstHeader(request.headers.origin)
  if (!rawOrigin) return null
  let origin: URL
  try {
    origin = new URL(rawOrigin)
  } catch {
    return null
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return null
  if (origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) return null
  const rawHost = firstHeader(request.headers.host)
  if (!rawHost || /[\s/@?#\\]/.test(rawHost)) return null
  let hostUrl: URL
  try {
    hostUrl = new URL(`${origin.protocol}//${rawHost}`)
  } catch {
    return null
  }
  if (hostUrl.host.toLowerCase() !== origin.host.toLowerCase()) return null
  return origin
}

function isJsonContentType(request: IncomingMessage): boolean {
  const raw = firstHeader(request.headers['content-type'])
  if (!raw) return false
  return raw.split(';')[0].trim().toLowerCase() === 'application/json'
}

function relayBackendError(status: number, text: string): { status: number; error: string; message: string } {
  let error = 'BACKEND_ERROR'
  let message = 'The Firmngin service rejected the request'
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed)) {
      const rawError = parsed.error
      if (typeof rawError === 'string' && rawError.trim()) {
        error = rawError.trim()
      } else if (isRecord(rawError)) {
        const code = rawError.code ?? rawError.error
        if (typeof code === 'string' && code.trim()) error = code.trim()
        if (typeof rawError.message === 'string' && rawError.message.trim()) message = rawError.message.trim()
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message.trim()
    }
  } catch {
    // Non-JSON error body: keep the generic message, never relay raw upstream text.
  }
  return { status, error: normalizeErrorCode(error), message }
}

function normalizeErrorCode(value: string): string {
  const normalized = value.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase()
  return normalized || 'BACKEND_ERROR'
}

function sendError(
  response: ServerResponse,
  status: number,
  error: string,
  message: string,
  extraHeaders: OutgoingHttpHeaders = {},
): void {
  sendJson(response, status, { error, message }, extraHeaders)
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: OutgoingHttpHeaders = {},
): void {
  if (response.destroyed || response.headersSent) {
    if (!response.writableEnded) response.destroy()
    return
  }
  const text = JSON.stringify(payload)
  const headers: OutgoingHttpHeaders = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  }
  response.writeHead(status, headers)
  if (response.req?.method === 'HEAD') response.end()
  else response.end(text)
}

interface DecodedPathChain {
  forms: string[]
  firstDecoded: string | null
  malformed: boolean
}

function decodePathForms(rawPath: string): DecodedPathChain {
  const forms = [rawPath]
  let current = rawPath
  let firstDecoded: string | null = null
  for (let depth = 1; depth <= MAX_PATH_DECODE_DEPTHS; depth += 1) {
    let next: string
    try {
      next = decodeURIComponent(current)
    } catch {
      // A later decode failing is expected for a legitimate encoded '%' (an id
      // containing %25 decodes to '%', which is not itself an escape).
      return { forms, firstDecoded, malformed: depth === 1 }
    }
    if (depth === 1) firstDecoded = next
    if (next === current) return { forms, firstDecoded, malformed: false }
    forms.push(next)
    current = next
  }
  // Still changing after the bound: refuse rather than risk a hidden segment.
  return { forms, firstDecoded, malformed: true }
}

function normalizeForDetection(form: string): string {
  const segments: string[] = []
  for (const part of form.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      segments.pop()
      continue
    }
    segments.push(part)
  }
  return `/${segments.join('/')}`
}

function classifyPathForms(forms: string[]): 'forbidden' | 'invalid' | null {
  for (const form of forms) {
    if (isAgentRuntimePath(form) || isAgentRuntimePath(normalizeForDetection(form))) return 'forbidden'
  }
  for (const form of forms) {
    if (form.includes('\0') || form.includes('\\')) return 'invalid'
    if (form.split('/').some((segment) => segment === '.' || segment === '..')) return 'invalid'
  }
  return null
}

function isApiV1(path: string): boolean {
  return path === '/api/v1' || path.startsWith('/api/v1/')
}

/** True when a decoded path form addresses the local-first always-on surface. */
function routeHitsLocalAlwaysOn(chain: DecodedPathChain): boolean {
  return chain.forms.some((form) => {
    const normalized = normalizeForDetection(form)
    return normalized === '/api/v1/always-on' || normalized.startsWith('/api/v1/always-on/')
  })
}

function isChatSpaRoute(path: string): boolean {
  return path === CHAT_PATH || path.startsWith(CHAT_PATH_PREFIX) || LOGIN_SPA_PATHS.has(path)
}

function rewriteIndexHtml(html: string, chatPath: string): string {
  const rewritten = html
    .replace(/(app\s*:\s*\{\s*["']?baseURL["']?\s*:\s*)["'][^"']*["']/, (_match, prefix: string) => `${prefix}"${chatPath}"`)
    .replace(/(["']?cdnURL["']?\s*:\s*)["'][^"']*["']/, (_match, prefix: string) => `${prefix}"/"`)
  // Only a real Nuxt shell needs the guard; tests and stub indexes stay verbatim.
  if (!rewritten.includes('__NUXT__')) return rewritten
  const guard = `<script>${CONNECT_LINK_GUARD}</script>`
  return rewritten.includes('</head>') ? rewritten.replace('</head>', `${guard}</head>`) : rewritten + guard
}

/**
 * The bundled SPA links to /dashboard/always-on/connect with client-side
 * routing, and its catch-all sends any unmatched route to the Firmngin
 * dashboard (window.location.replace). This page is served by this runtime, so
 * the click is turned into a full navigation instead — the router never sees it.
 */
const CONNECT_LINK_GUARD = `document.addEventListener('click', function (event) {
  var target = event.target;
  if (!target || !target.closest) return;
  var link = target.closest('a[href]');
  if (!link) return;
  var url;
  try { url = new URL(link.getAttribute('href'), window.location.origin); } catch (e) { return; }
  if (url.origin !== window.location.origin) return;
  var path = url.pathname;
  if (path.indexOf('/dashboard/always-on/connect') === -1) return;
  event.preventDefault();
  event.stopPropagation();
  var base = window.location.pathname.indexOf('/chats') === 0 ? '/chats' : '';
  if (path.indexOf(base + '/dashboard/always-on/connect') !== 0) path = base + '/dashboard/always-on/connect';
  window.location.assign(path + url.search + url.hash);
}, true);`

function isAgentRuntimePath(path: string): boolean {
  const segments = path.split('/').filter(Boolean)
  return segments.length >= 3
    && segments[0].toLowerCase() === 'api'
    && segments[1].toLowerCase() === 'v1'
    && segments[2].toLowerCase() === 'agent-runtime'
}

function isInside(root: string, target: string): boolean {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

function hasDotSegment(path: string): boolean {
  return path.split('/').some((segment) => segment.length > 0 && segment.startsWith('.') && segment !== '.' && segment !== '..')
}

function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

function tokenizeConnection(header: string | string[] | undefined): string[] {
  const value = Array.isArray(header) ? header.join(',') : header
  if (!value) return []
  return value.split(',').map((token) => token.trim().toLowerCase()).filter(Boolean)
}

function acceptsHtml(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header.join(',') : header
  if (!value) return false
  return value.split(',').some((part) => part.trim().toLowerCase().split(';')[0].trim() === 'text/html')
}

function acceptsEncoding(header: string | string[] | undefined, encoding: string): boolean {
  const value = Array.isArray(header) ? header.join(',') : header
  if (!value) return false
  let wildcard: number | null = null
  for (const part of value.split(',')) {
    const [rawName, ...params] = part.trim().split(';')
    const name = rawName.trim().toLowerCase()
    if (!name) continue
    let quality = 1
    for (const param of params) {
      const [key, rawQuality] = param.trim().split('=')
      if (key?.trim().toLowerCase() === 'q') {
        const parsed = Number(rawQuality)
        if (Number.isFinite(parsed)) quality = parsed
      }
    }
    if (name === encoding) return quality > 0
    if (name === '*') wildcard = quality
  }
  return wildcard !== null && wildcard > 0
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(',') : header
  if (!value) return false
  if (value.trim() === '*') return true
  return value.split(',').some((part) => part.trim().replace(/^W\//, '') === etag)
}

function decoderFor(encoding: string): Transform | null {
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip()
  if (encoding === 'deflate') return createInflate()
  if (encoding === 'br') return createBrotliDecompress()
  return null
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
