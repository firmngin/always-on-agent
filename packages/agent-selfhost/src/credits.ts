/**
 * OpenRouter credit balance for the self-hosted analytics dashboard: reads
 * `GET https://openrouter.ai/api/v1/credits` server-side with the deployment's
 * provider key. The key never leaves this process; the admin UI only ever sees
 * the summarized numbers (or a safe error code).
 */

const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits'
const DEFAULT_CACHE_MS = 60_000
const DEFAULT_TIMEOUT_MS = 10_000

export interface OpenRouterCredits {
  provider: string
  applicable: boolean
  configured: boolean
  available: boolean
  currency: 'USD'
  total_credits?: number
  total_usage?: number
  remaining_credits?: number
  fetched_at?: string
  error?: string
}

export interface CreditsSource {
  get(): Promise<OpenRouterCredits>
}

export interface OpenRouterCreditsOptions {
  provider: string
  apiKey: string
  fetch?: typeof globalThis.fetch
  now?: () => number
  cacheMs?: number
  timeoutMs?: number
  log?: (line: string) => void
}

interface CreditsTotals {
  total_credits: number
  total_usage: number
}

export function createCreditsSource(options: OpenRouterCreditsOptions): CreditsSource {
  const provider = String(options.provider ?? '').trim().toLowerCase()
  const apiKey = String(options.apiKey ?? '').trim()
  const fetchImpl = options.fetch ?? globalThis.fetch
  const now = options.now ?? (() => Date.now())
  const cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const log = options.log ?? (() => {})

  let cached: { at: number; result: OpenRouterCredits } | null = null
  let inFlight: Promise<OpenRouterCredits> | null = null

  function copy(result: OpenRouterCredits): OpenRouterCredits {
    return { ...result }
  }

  function failure(error: string): OpenRouterCredits {
    log(`openrouter credits unavailable: ${error}`)
    return { provider: 'openrouter', applicable: true, configured: true, available: false, currency: 'USD', error }
  }

  async function fetchOnce(): Promise<OpenRouterCredits> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      let response: Response
      try {
        response = await fetchImpl(OPENROUTER_CREDITS_URL, {
          method: 'GET',
          headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        })
      } catch {
        return failure(controller.signal.aborted ? 'timeout' : 'network_error')
      }
      if (!response.ok) {
        // Drain the body without reading it: raw upstream text never enters a log or a result.
        await response.body?.cancel().catch(() => {})
        return failure(`http_${response.status}`)
      }
      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        return failure(controller.signal.aborted ? 'timeout' : 'invalid_response')
      }
      const totals = parseTotals(payload)
      if (!totals) return failure('invalid_response')
      return {
        provider: 'openrouter',
        applicable: true,
        configured: true,
        available: true,
        currency: 'USD',
        total_credits: totals.total_credits,
        total_usage: totals.total_usage,
        remaining_credits: roundTo(totals.total_credits - totals.total_usage, 6),
        fetched_at: new Date(now()).toISOString(),
      }
    } catch {
      return failure(controller.signal.aborted ? 'timeout' : 'network_error')
    } finally {
      clearTimeout(timer)
    }
  }

  async function get(): Promise<OpenRouterCredits> {
    if (provider !== 'openrouter') {
      return { provider, applicable: false, configured: false, available: false, currency: 'USD' }
    }
    if (!apiKey) {
      return { provider, applicable: true, configured: false, available: false, currency: 'USD', error: 'not_configured' }
    }
    const current = now()
    if (cacheMs > 0 && cached && current - cached.at < cacheMs) return copy(cached.result)
    if (inFlight) return copy(await inFlight)
    const pending = fetchOnce()
      .then((result) => {
        cached = { at: now(), result }
        return result
      })
      .finally(() => {
        inFlight = null
      })
    inFlight = pending
    return copy(await pending)
  }

  return { get }
}

function parseTotals(payload: unknown): CreditsTotals | null {
  if (!isRecord(payload)) return null
  const data = payload.data
  if (!isRecord(data)) return null
  const totalCredits = data.total_credits
  const totalUsage = data.total_usage
  if (typeof totalCredits !== 'number' || !Number.isFinite(totalCredits)) return null
  if (typeof totalUsage !== 'number' || !Number.isFinite(totalUsage)) return null
  return { total_credits: totalCredits, total_usage: totalUsage }
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
