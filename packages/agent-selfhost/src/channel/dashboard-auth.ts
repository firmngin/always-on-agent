/**
 * Auth for the local-first dashboard API: `Authorization: Bearer LOCAL_API_TOKEN`
 * or a Firmngin access token checked against the cloud for ownership of the
 * runtime's workspace.
 *
 * Two workspace ids exist: the cloud workspace (the owner's real Firmngin
 * workspace UUID, which the UI sends as `X-Workspace-ID` and which the DTOs
 * report) and the local storage scope (`workspace_id` in
 * `channel-agents.json`, kept fixed). The cloud workspace is learned from the
 * connector's `ready` frame and stored by `workspace-identity.ts`; until it is
 * known a Firmngin-token request answers 503 `LOCAL_WORKSPACE_PENDING`.
 *
 * A Firmngin token is verified against the cloud's guarded always-on route
 * (GET /api/v1/always-on/worker) with the request's cloud workspace. Only the
 * SHA-256 of the token is kept in the bounded cache. A verified token stays
 * valid while the cloud is unreachable until its JWT `exp` (at most 24h). A
 * token that was never verified offline gets 503 `SERVICE_UNAVAILABLE` (not
 * 401, which would log the UI out); a cloud 404/429 on the verify route is
 * unavailable too. Only a real cloud 401 drops the entry and answers 401.
 */

import { createHash, timingSafeEqual } from 'node:crypto'

export interface DashboardAuthOptions {
  /** The local API token (LOCAL_API_TOKEN or data/local-api.token). */
  localToken: string
  /** The local storage scope (`channel-agents.json` workspace_id). */
  workspaceId: string
  /** The learned cloud workspace UUID, or null until a ready frame named one. */
  cloudWorkspaceId?: () => string | null | undefined
  /** Cloud origin (URL_SERVICES); absent in standalone mode. */
  servicesUrl: string
  log?: (line: string) => void
  /** Injectable clock for tests. */
  now?: () => number
  /** Injectable fetch for tests (defaults to global fetch). */
  fetch?: typeof fetch
  /** Re-verify a cached token after this many ms (default 5 minutes). */
  reverifyMs?: number
}

export type DashboardAuthResult =
  | { ok: true, kind: 'local' }
  | { ok: true, kind: 'firmngin' }
  | { ok: false, status: 400 | 401 | 403 | 503, error: string, message: string }

type VerifyOutcome =
  | { kind: 'ok' }
  | { kind: 'denied', status: 401 | 403, error: string, message: string }
  | { kind: 'unavailable', reason: string }

const MAX_CACHE_ENTRIES = 64
const DEFAULT_REVERIFY_MS = 5 * 60_000
const MAX_OFFLINE_MS = 24 * 60 * 60_000
const VERIFY_TIMEOUT_MS = 8_000
const WORKSPACE_HEADER = 'X-Workspace-ID'

const AUTH_REQUIRED: DashboardAuthResult = { ok: false, status: 401, error: 'INVALID_TOKEN', message: 'Authentication required' }
const WORKSPACE_DENIED: DashboardAuthResult = { ok: false, status: 403, error: 'FORBIDDEN', message: 'Workspace access denied' }
const WORKSPACE_PENDING: DashboardAuthResult = { ok: false, status: 503, error: 'LOCAL_WORKSPACE_PENDING', message: 'This runtime has not paired with Firmngin yet, so the workspace is not known.' }
const SERVICE_UNAVAILABLE: DashboardAuthResult = { ok: false, status: 503, error: 'SERVICE_UNAVAILABLE', message: 'The Firmngin service is unavailable' }

interface CacheEntry {
  verifiedAt: number
  expiresAt: number
}

export interface DashboardAuth {
  /** Checks the headers of a dashboard request. Does no work for the local token. */
  check(headers: { get(name: string): string | null }): Promise<DashboardAuthResult>
  /** Drops every verified token (a changed cloud workspace). */
  clearVerified(): void
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(sha256(a), 'hex')
  const right = Buffer.from(sha256(b), 'hex')
  return timingSafeEqual(left, right)
}

function bearerOf(headers: { get(name: string): string | null }): string {
  const raw = headers.get('authorization') || ''
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match ? match[1].trim() : ''
}

/** JWT exp in ms, or 0 when absent/unreadable; never trusts the signature. */
function jwtExpiry(token: string): number {
  const parts = token.split('.')
  if (parts.length !== 3) return 0
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown }
    const exp = Number(payload.exp)
    if (!Number.isFinite(exp) || exp <= 0) return 0
    return exp * 1000
  } catch {
    return 0
  }
}

function isJwt(token: string): boolean {
  const parts = token.split('.')
  return parts.length === 3 && parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))
}

export function createDashboardAuth(options: DashboardAuthOptions): DashboardAuth {
  const log = options.log ?? (() => {})
  const now = options.now ?? (() => Date.now())
  const doFetch = options.fetch ?? fetch
  const reverifyMs = options.reverifyMs ?? DEFAULT_REVERIFY_MS
  const cache = new Map<string, CacheEntry>()
  const inFlight = new Map<string, Promise<DashboardAuthResult>>()

  function remember(digest: string, entry: CacheEntry): void {
    cache.delete(digest)
    cache.set(digest, entry)
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  function clearVerified(): void {
    cache.clear()
    inFlight.clear()
  }

  function cloudWorkspace(): string | null {
    const value = options.cloudWorkspaceId?.()
    return value && value.trim() ? value.trim() : null
  }

  async function verifyAgainstCloud(token: string, workspaceId: string): Promise<VerifyOutcome> {
    if (!options.servicesUrl) return { kind: 'unavailable', reason: 'no cloud services URL in standalone mode' }
    const base = options.servicesUrl.replace(/\/+$/, '')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS)
    timer.unref?.()
    try {
      const response = await doFetch(`${base}/api/v1/always-on/worker`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          [WORKSPACE_HEADER]: workspaceId,
          accept: 'application/json',
        },
        redirect: 'manual',
        signal: controller.signal,
      })
      // Drain the body so the socket is released; the content is not needed.
      await response.body?.cancel().catch(() => {})
      if (response.status === 200) return { kind: 'ok' }
      if (response.status === 401) return { kind: 'denied', status: 401, error: 'INVALID_TOKEN', message: 'Authentication required' }
      if (response.status === 403) return { kind: 'denied', status: 403, error: 'FORBIDDEN', message: 'Workspace access denied' }
      // 404/429 (or anything else) is not a denial: the verify route was not
      // answered, so treat it as unavailable.
      return { kind: 'unavailable', reason: `cloud answered HTTP ${response.status}` }
    } catch {
      return { kind: 'unavailable', reason: 'cloud unreachable' }
    } finally {
      clearTimeout(timer)
    }
  }

  async function verifyCached(token: string, digest: string, entry: CacheEntry, workspaceId: string): Promise<DashboardAuthResult> {
    const t = now()
    const outcome = await verifyAgainstCloud(token, workspaceId)
    if (outcome.kind === 'ok') {
      const exp = jwtExpiry(token)
      const cap = t + MAX_OFFLINE_MS
      remember(digest, { verifiedAt: t, expiresAt: exp > 0 ? Math.min(exp, cap) : cap })
      return { ok: true, kind: 'firmngin' }
    }
    if (outcome.kind === 'denied') {
      cache.delete(digest)
      return { ok: false, status: outcome.status, error: outcome.error, message: outcome.message }
    }
    // Offline after a previous verification: keep honouring it until the
    // token's own expiry, capped at 24h from the verification.
    if (t < entry.expiresAt && t - entry.verifiedAt < MAX_OFFLINE_MS) return { ok: true, kind: 'firmngin' }
    return SERVICE_UNAVAILABLE
  }

  async function verify(token: string, workspaceId: string): Promise<DashboardAuthResult> {
    // Keyed by workspace too: a check still in flight when the paired workspace
    // changes must not vouch for the new one.
    const digest = sha256(`${workspaceId.toLowerCase()}\n${token}`)
    const t = now()
    // The token's own exp bounds every answer, even inside the re-verify window.
    const exp = jwtExpiry(token)
    if (exp > 0 && t >= exp) {
      cache.delete(digest)
      return AUTH_REQUIRED
    }
    const existing = cache.get(digest)
    if (existing && t - existing.verifiedAt < reverifyMs && t < existing.expiresAt) return { ok: true, kind: 'firmngin' }

    // A single cloud round-trip per token even when several UI requests race.
    const pending = inFlight.get(digest)
    if (pending) return pending
    const job = (async (): Promise<DashboardAuthResult> => {
      if (!isJwt(token)) return AUTH_REQUIRED
      if (existing) return await verifyCached(token, digest, existing, workspaceId)
      const outcome = await verifyAgainstCloud(token, workspaceId)
      if (outcome.kind === 'ok') {
        const cap = t + MAX_OFFLINE_MS
        remember(digest, { verifiedAt: t, expiresAt: exp > 0 ? Math.min(exp, cap) : cap })
        return { ok: true, kind: 'firmngin' }
      }
      if (outcome.kind === 'denied') return { ok: false, status: outcome.status, error: outcome.error, message: outcome.message }
      // Never-verified offline: 503, not 401 — a 401 would log the UI out.
      return SERVICE_UNAVAILABLE
    })().finally(() => {
      if (inFlight.get(digest) === job) inFlight.delete(digest)
    })
    inFlight.set(digest, job)
    return job
  }

  return {
    clearVerified,
    async check(headers) {
      const token = bearerOf(headers)
      if (!token) return AUTH_REQUIRED
      const headerWorkspace = (headers.get(WORKSPACE_HEADER) || '').trim()
      if (constantTimeEquals(token, options.localToken)) {
        // The local token represents this host: an explicit header naming a
        // different cloud workspace is refused.
        if (headerWorkspace) {
          const known = cloudWorkspace()
          if (!known || headerWorkspace.toLowerCase() !== known.toLowerCase()) return WORKSPACE_DENIED
        }
        return { ok: true, kind: 'local' }
      }
      if (!headerWorkspace) {
        return { ok: false, status: 400, error: 'INVALID_INPUT', message: 'X-Workspace-ID header required' }
      }
      const known = cloudWorkspace()
      // Before pairing no cloud workspace is known: the token cannot be checked
      // against one, so wait rather than answer 403 or a false 401.
      if (!known) return WORKSPACE_PENDING
      if (headerWorkspace.toLowerCase() !== known.toLowerCase()) return WORKSPACE_DENIED
      const result = await verify(token, known)
      if (!result.ok) log(`dashboard auth refused: ${result.status} ${result.error}`)
      return result
    },
  }
}
