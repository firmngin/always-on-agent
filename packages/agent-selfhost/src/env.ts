/**
 * Process environment -> the Worker's `env` binding.
 *
 * The Worker reads its configuration from bindings (src/index.ts `interface Env`);
 * here they come from `process.env`, so `applyEnv()` sees the same shape it sees
 * on Cloudflare. Only the vars a self-hosted operator is expected to set are
 * forwarded; every other Worker knob (`ENVIRONMENT`, `AGENT_ENGINE`, the
 * compaction and lane limits, …) keeps its built-in default.
 *
 * Roughly the required set is "whatever `isBaseConfigured()` + `isWakeConfigured()`
 * need": the workspace token, a model provider key and a public
 * wake URL. Those three are checked at boot so a misconfigured process refuses to
 * start with one line naming everything that is missing, instead of serving and
 * failing every run later.
 */

import { resolve } from 'node:path'
import { UNLIMITED_SUBREQUEST_BUDGET } from '../../worker-cf/src/runtime/subrequest-budget.ts'
import { resolveWakeCallbackUrl } from '../../worker-cf/src/runtime/wake-route.ts'
import { DEFAULT_BUSY_TIMEOUT_MS } from './sqlite.ts'

export const DEFAULT_DATA_DIR = './data'
export const DEFAULT_PORT = 8787

export type EnvSource = Record<string, string | undefined>

	export interface SelfHostConfig {
  /** Absolute data directory: the SQLite file, the files tree and the lock live here. */
  dataDir: string
  port: number
  /**
   * How long SQLite waits for the single writer before answering SQLITE_BUSY.
   * SQLite allows one writer per file, so two objects writing at the same moment
   * queue here rather than failing; raise it on a busy host, and see the
   * escalation trigger in docs/self-host.md before reaching for one DB per agent.
   */
  sqliteBusyTimeoutMs: number
  /** Binding-shaped env for the Worker, without the three storage bindings. */
  env: Record<string, string>
  /**
   * Outbound transport (`src/connector.ts`). Set when no inbound wake URL was
   * configured: the process dials the backend instead of being called by it, so
   * `WORKER_BASE_URL`, a public host, a tunnel and a published port all become
   * unnecessary. Null in inbound mode, which keeps working unchanged.
   */
  connector: { apiUrl: string } | null
}

export class BootError extends Error {
  readonly code = 'EBOOT'
}

/** The Worker's own wake URL rules: a bare https origin, or the legacy full callback. */
function validatedWakeEnv(source: EnvSource): Record<string, string> {
  const baseUrl = string(source, 'WORKER_BASE_URL')
  const callbackUrl = string(source, 'WAKE_CALLBACK_URL')
  if (!baseUrl && !callbackUrl) return {}
  const resolved = resolveWakeCallbackUrl({ baseUrl, callbackUrl })
  if (!resolved.url) {
    throw new BootError(
      'WORKER_BASE_URL must be this service\'s public https origin (or WAKE_CALLBACK_URL must be https://<host>/v1/wake)',
    )
  }
  return { ...(baseUrl ? { WORKER_BASE_URL: baseUrl } : {}), ...(callbackUrl ? { WAKE_CALLBACK_URL: callbackUrl } : {}) }
}

function string(source: EnvSource, name: string): string {
  return String(source[name] ?? '').trim()
}

function optional(source: EnvSource, name: string): Record<string, string> {
  const value = string(source, name)
  return value ? { [name]: value } : {}
}

export function loadConfig(source: EnvSource = process.env): SelfHostConfig {
  const missing: string[] = []
  const workerToken = string(source, 'WORKER_TOKEN')
  if (!workerToken) missing.push('WORKER_TOKEN')
  // PROVIDER_MODEL_API_KEY is the deployment's name for it; MODEL_API_KEY is the
  // legacy fallback the Worker itself still resolves (src/pi/stream-fn.ts).
  const modelApiKey = string(source, 'PROVIDER_MODEL_API_KEY') || string(source, 'MODEL_API_KEY')
  if (!modelApiKey) missing.push('PROVIDER_MODEL_API_KEY (or MODEL_API_KEY)')
  // The user-facing name is URL_SERVICES; the Worker's own binding keeps its
  // historical key (env.URL_BACKEND below) because that is the Cloudflare
  // deploy contract.
  const defaultUrlServices = 'https://api.firmngin.dev'
  const urlServices = string(source, 'URL_SERVICES') || defaultUrlServices
  // Each region must point at its own backend; the Indonesia default is kept
  // only for compatibility, so say so loudly at boot.
  if (urlServices.replace(/\/+$/, '') === defaultUrlServices) {
    console.warn(
      `URL_SERVICES (Worker binding: URL_BACKEND) is still the default ${defaultUrlServices}; ` +
      'each region must set its own URL_SERVICES',
    )
  }
  // No public URL is required: without one the process opens the outbound
  // socket instead of serving /v1/* to the internet. Configure both to keep the
  // inbound route as well (a self-hosted server that also has a tunnel).
  if (missing.length) throw new BootError(`missing required environment: ${missing.join(', ')}`)
  const wakeEnv = validatedWakeEnv(source)
  const outbound = !wakeEnv.WORKER_BASE_URL && !wakeEnv.WAKE_CALLBACK_URL

  try {
    const parsed = new URL(urlServices)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('not http(s)')
  } catch {
    throw new BootError(`URL_SERVICES must be an HTTP or HTTPS URL`)
  }

  const rawPort = string(source, 'PORT')
  const port = rawPort ? Number(rawPort) : DEFAULT_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BootError(`PORT must be a TCP port between 1 and 65535, got ${JSON.stringify(rawPort)}`)
  }

	  const rawBusyTimeout = string(source, 'SQLITE_BUSY_TIMEOUT_MS')
  const sqliteBusyTimeoutMs = rawBusyTimeout ? Number(rawBusyTimeout) : DEFAULT_BUSY_TIMEOUT_MS
  if (!Number.isInteger(sqliteBusyTimeoutMs) || sqliteBusyTimeoutMs < 0 || sqliteBusyTimeoutMs > 60_000) {
    throw new BootError(`SQLITE_BUSY_TIMEOUT_MS must be between 0 and 60000, got ${JSON.stringify(rawBusyTimeout)}`)
  }

  return {
    dataDir: resolve(string(source, 'DATA_DIR') || DEFAULT_DATA_DIR),
    port,
    sqliteBusyTimeoutMs,
    // The socket is the transport when no inbound URL was given, so the Worker's
    // own wake gate must treat that as configured (see index.ts:isWakeConfigured).
    ...(outbound ? { connector: { apiUrl: urlServices } } : { connector: null }),
    env: {
      WORKER_TOKEN: workerToken,
      PROVIDER_MODEL_API_KEY: modelApiKey,
      URL_BACKEND: urlServices,
      ...(outbound ? { WAKE_OUTBOUND: '1' } : {}),
      ...wakeEnv,
      ...optional(source, 'MODEL_PROVIDER'),
      ...optional(source, 'MODEL_BASE_URL'),
      ...optional(source, 'MODEL_MAX_TOKENS'),
      ...optional(source, 'MAX_STEPS'),
      ...optional(source, 'LOG_LEVEL'),
      // Everything else the Worker reads from `env`, because a self-hosted
      // deployment must be able to set the same knobs a wrangler.toml sets:
      // the engine, the context ceiling, the lane capacities, the environment
      // switch and the subrequest budget.
      ...optional(source, 'AGENT_ENGINE'),
      ...optional(source, 'TOOL_CONCURRENCY'),
      ...optional(source, 'STEERING_MODE'),
      ...optional(source, 'FOLLOWUP_MODE'),
      ...optional(source, 'CONTEXT_MAX_TOKENS'),
      ...optional(source, 'ENVIRONMENT'),
      ...optional(source, 'MAX_INTERACTIVE_TURNS'),
      ...optional(source, 'MAX_BACKGROUND_TURNS'),
      // No platform subrequest cap exists here, so the runtime is uncapped by
      // default: inheriting the Worker's Free floor of 50 cut self-hosted turns
      // short. Set SUBREQUEST_BUDGET to a number to impose one.
      SUBREQUEST_BUDGET: string(source, 'SUBREQUEST_BUDGET') || UNLIMITED_SUBREQUEST_BUDGET,
      ...(string(source, 'ENVIRONMENT').toLowerCase() === 'development'
        ? optional(source, 'URL_BACKEND_DEV')
        : {}),
    },
  }
}
